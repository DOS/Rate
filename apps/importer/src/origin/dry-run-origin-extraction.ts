/**
 * Deterministic, read-only dry-run CLI and multi-category Vietnamese retail
 * benchmark runner for `@repo/crawlers` product origin, GS1 GTIN/EAN/UPC, and
 * VN regulatory certification extraction (Phase 2.5, DOS/Rate#4367).
 *
 * Safety, privacy, and determinism invariants:
 * - Strictly read-only: zero database writes, zero network calls, zero env mutations.
 * - Deterministic output: no timestamps or random UUIDs in reports; all map keys
 *   are sorted lexicographically so repeated runs emit byte-identical JSON.
 * - Zero-PII verification: maps extracted identifiers and certifications in memory
 *   through `mapExtractedIdentifierToDbRow` and `mapExtractedCertificationToDbRow`,
 *   then audits the serialized JSON output and in-memory DB rows to guarantee zero
 *   raw IMEI, IMEISV, serial, phone/hotline, or 12-digit MST/CCCD leakage.
 * - Safe on import: CLI execution runs ONLY when this file is invoked directly.
 *
 * Usage:
 *   pnpm --filter @repo/crawlers origin:dry-run
 *   pnpm --filter @repo/crawlers origin:dry-run -- --input path/to/listings.json
 *   pnpm --filter @repo/crawlers origin:dry-run -- --include-listings --include-db-rows
 *   pnpm --filter @repo/crawlers origin:dry-run -- --compact
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DB_CERTIFICATION_VERIFICATION_STATUS,
  DB_EXTRACTED_PROVENANCE,
  EXTRACTED_CERTIFICATION_TYPES,
  EXTRACTED_IDENTIFIER_TYPES,
  EXTRACTOR_SOURCE,
  EXTRACTOR_VERIFICATION_STATUS,
  GTIN_FORMAT_TYPES,
  extractProductOrigin,
  mapExtractedCertificationToDbRow,
  mapExtractedIdentifierToDbRow,
  resolveMasterOriginConsensus,
  validateAndNormalizeGtin,
  type DbProductCertificationType,
  type ExtractedCertificationType,
  type ExtractedIdentifierType,
  type GtinFormatType,
  type MasterOriginSignal,
  type OriginRejectionReason,
  type ProductCertificationDbInsertRow,
  type ProductIdentifierDbInsertRow,
  type ProductOriginExtractionInput,
  type RejectedOriginCandidate,
} from './product-origin-extractor.js';

export const ZERO_PII_REJECTION_REASONS = [
  'imei_rejected',
  'serial_rejected',
  'phone_rejected',
  'pii_mst_cccd_rejected',
] as const;

export type ZeroPiiRejectionReason = (typeof ZERO_PII_REJECTION_REASONS)[number];

export const ALL_ORIGIN_REJECTION_REASONS: readonly OriginRejectionReason[] = [
  'empty',
  'too_long',
  'imei_rejected',
  'serial_rejected',
  'phone_rejected',
  'pii_mst_cccd_rejected',
  'non_gtin_format',
  'invalid_length',
  'all_zero_rejected',
  'invalid_checksum',
  'ambiguous_origin',
  'sentinel_origin',
  'brand_mismatch_origin',
  'invalid_mpn',
] as const;

export const ALL_DB_CERTIFICATION_TYPES: readonly DbProductCertificationType[] = [
  'vn_attp_dksp',
  'vn_attp_self_decl',
  'vn_cbmp',
  'vn_cr_ict',
  'vn_import_permit',
  'gmp_haccp_iso',
  'other',
] as const;

export interface OriginDryRunListingRecord extends ProductOriginExtractionInput {
  /** Stable identifier for this listing/fixture in dry-run outputs. */
  readonly id?: string;
  /** Optional retail category bucket for per-category coverage reporting. */
  readonly category?: string;
  /** Optional catalog UUID for in-memory DB-row mapping (synthetic deterministic UUID used if omitted). */
  readonly master_product_id?: string | null;
  /** Optional `rate.products.cluster_id` alias for `master_product_id`. */
  readonly cluster_id?: string | null;
  /** Optional `rate.master_products.name` alias for `title`. */
  readonly name?: string | null;
  /** Optional `rate.master_products.brand` alias for `expectedBrand`. */
  readonly brand?: string | null;
  /** Optional item UUID for in-memory DB-row mapping. */
  readonly item_id?: string | null;
  /** Optional source URL attached to mapped `rate.product_identifiers` rows. */
  readonly source_url?: string | null;
  /** Optional upstream extraction confidence in `[0, 1]` used for master consensus tie-breaking. */
  readonly confidence?: number | null;
  /** Optional source precedence tier (higher wins during master origin consensus). */
  readonly source_priority?: number | null;
  /**
   * Optional raw sensitive values present in this fixture that MUST NEVER appear
   * in serialized dry-run output. Probes themselves are never echoed into reports.
   */
  readonly forbidden_pii_probes?: readonly string[];
}

export interface OriginDryRunOptions {
  /** Label describing the source of the fixture records (e.g. 'builtin_fixtures'). */
  readonly fixtureSource?: string;
  /** Include per-listing outcome summaries in the returned report (default false). */
  readonly includeListings?: boolean;
  /** Include in-memory mapped DB insert rows in the returned report (default false). */
  readonly includeDbRows?: boolean;
  /** Additional raw PII strings to verify absent from serialized output. */
  readonly forbiddenPiiProbes?: readonly string[];
  /** Throw an Error if Zero-PII audit detects any violation (default false in runner, true in CLI). */
  readonly strictZeroPii?: boolean;
}

export interface OriginDryRunCategorySummary {
  readonly listings: number;
  readonly with_identifier: number;
  readonly with_country_of_origin: number;
  readonly with_certification: number;
  readonly zero_pii_rejections: number;
}

export interface OriginDryRunDbMappingSummary {
  readonly identifier_rows_count: number;
  readonly certification_rows_count: number;
  readonly certification_rows_by_db_type: Readonly<Record<DbProductCertificationType, number>>;
  readonly all_identifier_provenance_valid: boolean;
  readonly all_certification_status_valid: boolean;
  readonly all_certification_provenance_valid: boolean;
}

export interface OriginDryRunZeroPiiAudit {
  readonly passed: boolean;
  readonly checked_probe_count: number;
  readonly violation_count: number;
  readonly violation_categories: readonly string[];
}

export interface OriginDryRunListingOutcome {
  readonly id: string;
  readonly category: string;
  readonly identifier_count: number;
  readonly identifier_types: readonly ExtractedIdentifierType[];
  readonly country_of_origin: string | null;
  readonly gs1_prefix_country: string | null;
  readonly market_code: string | null;
  readonly certification_count: number;
  readonly certification_types: readonly ExtractedCertificationType[];
  readonly db_identifier_row_count: number;
  readonly db_certification_row_count: number;
  readonly rejected: readonly RejectedOriginCandidate[];
}

export interface OriginDryRunReport {
  readonly mode: 'dry_run_read_only';
  readonly db_writes: 0;
  readonly network_calls: 0;
  readonly fixture_source: string;
  readonly total_listings: number;
  readonly coverage: {
    readonly listings_with_any_identifier: number;
    readonly listings_with_any_identifier_pct: number;
    readonly listings_with_gtin: number;
    readonly listings_with_gtin_pct: number;
    readonly listings_with_country_of_origin: number;
    readonly listings_with_country_of_origin_pct: number;
    readonly listings_with_gs1_prefix_country: number;
    readonly listings_with_market_code: number;
    readonly listings_with_any_certification: number;
    readonly listings_with_any_certification_pct: number;
  };
  readonly identifiers: {
    readonly total: number;
    readonly by_type: Readonly<Record<ExtractedIdentifierType, number>>;
  };
  readonly country_of_origin: {
    readonly resolved_count: number;
    readonly missing_count: number;
    readonly by_country: Readonly<Record<string, number>>;
    readonly gs1_prefix_by_country: Readonly<Record<string, number>>;
  };
  readonly master_origin_consensus: {
    readonly masters_evaluated: number;
    readonly masters_resolved: number;
    readonly masters_conflicted: number;
    readonly masters_missing: number;
    readonly by_country: Readonly<Record<string, number>>;
  };
  readonly certifications: {
    readonly total: number;
    readonly by_type: Readonly<Record<ExtractedCertificationType, number>>;
    readonly all_unverified_crawler_extracted: boolean;
  };
  readonly rejections: {
    readonly total: number;
    readonly zero_pii_total: number;
    readonly zero_pii_by_reason: Readonly<Record<ZeroPiiRejectionReason, number>>;
    readonly by_reason: Readonly<Record<OriginRejectionReason, number>>;
  };
  readonly db_row_mapping: OriginDryRunDbMappingSummary;
  readonly by_category: Readonly<Record<string, OriginDryRunCategorySummary>>;
  readonly zero_pii_audit: OriginDryRunZeroPiiAudit;
  readonly listings?: readonly OriginDryRunListingOutcome[];
  readonly db_rows?: {
    readonly identifiers: readonly ProductIdentifierDbInsertRow[];
    readonly certifications: readonly ProductCertificationDbInsertRow[];
  };
}

export type DryRunCliArgsResult =
  | {
      readonly ok: true;
      readonly help: boolean;
      readonly inputPath: string | null;
      readonly includeListings: boolean;
      readonly includeDbRows: boolean;
      readonly compact: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface DryRunCliDependencies {
  readonly readFileSync?: (filePath: string, encoding: BufferEncoding) => string;
  readonly statSync?: (filePath: string) => { isFile(): boolean; size: number };
  readonly writeStdout?: (chunk: string) => void;
  readonly writeStderr?: (chunk: string) => void;
  readonly assertZeroPii?: typeof assertZeroPiiSerializedReport;
}

// ---------------------------------------------------------------------------
// Security bounds & sanitization helpers
// ---------------------------------------------------------------------------

const MAX_DRY_RUN_RECORDS = 100_000;
const MAX_INPUT_FILE_BYTES = 20 * 1024 * 1024;
const MAX_CLI_ARGS = 64;
const MAX_PATH_LENGTH = 4096;
const MAX_LABEL_LENGTH = 128;
const MAX_PROBES_TOTAL = 20_000;
const MIN_PROBE_LENGTH = 6;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const COMBINING_MARKS_RE = /\p{M}+/gu;
const GTIN_TYPE_SET: ReadonlySet<string> = new Set<GtinFormatType>(GTIN_FORMAT_TYPES);
const ZERO_PII_REASON_SET: ReadonlySet<string> = new Set<ZeroPiiRejectionReason>(
  ZERO_PII_REJECTION_REASONS
);

// Sensitive attribute name classifiers used to auto-harvest PII probes from inputs.
const SENSITIVE_ATTR_PROBE_RE =
  /(?<![a-z0-9])(?:imeisv|imei\s{0,2}[12]?|meid|esn|eid|iccid|serial(?:\s{1,2}(?:no|num|number))?|s\/n|so\s{1,2}se-?ri|ma\s{1,2}se-?ri|service\s{1,2}tag|udid|hotline|sdt|so\s{1,2}dien\s{1,2}thoai|dien\s{1,2}thoai|tong\s{1,2}dai|cskh|zalo|tel|telephone|phone|mobile|fax|e-?mail|mail|mst|ma\s{1,2}so\s{1,2}thue|so\s{1,2}thue|tax\s{1,2}(?:id|code|no|number)|cccd|cmnd|can\s{1,2}cuoc|so\s{1,2}dinh\s{1,2}danh|dinh\s{1,2}danh\s{1,2}ca\s{1,2}nhan|citizen\s{1,2}id|personal\s{1,2}id|gpkd|dkkd|msdn|ho\s{1,2}kinh\s{1,2}doanh|hkd)(?![a-z0-9])/i;
const SENSITIVE_DESC_PROBE_PATTERNS: readonly RegExp[] = [
  /(?<![\p{L}\d])(?:imeisv|imei[ \t]{0,2}[12]?|meid)[ \t]{0,2}[:#=-][ \t]{0,2}([0-9]{8,20}(?:[ -][0-9]{1,20}){0,5})(?![0-9])/giu,
  /(?<![\p{L}\d])(?:mst|m[aã][ \t]{1,2}s[oố][ \t]{1,2}thu[eế]|cccd|cmnd|c[aă]n[ \t]{1,2}c[uư][oớ]c(?:[ \t]{1,2}c[oô]ng[ \t]{1,2}d[aâ]n)?|s[oố][ \t]{1,2}[đd][iị]nh[ \t]{1,2}danh)(?:[ \t]{1,2}(?:c[aá][ \t]{1,2}nh[aâ]n|h[oộ][ \t]{1,2}kinh[ \t]{1,2}doanh|ch[uủ][ \t]{1,2}h[oộ]|doanh[ \t]{1,2}nghi[eệ]p))?[ \t]{0,2}[:#=-][ \t]{0,2}([0-9]{8,16}(?:[ -][0-9]{1,16}){0,4})(?![0-9])/giu,
  /(?<![\p{L}\d])(?:serial(?:[ \t]{1,2}(?:no\.?|number))?|s\/n|s[oố][ \t]{1,2}s[eê]-?ri)[ \t]{0,2}[:#=-][ \t]{0,2}([A-Za-z0-9-]{6,32})(?![A-Za-z0-9-])/giu,
  /(?<![\p{L}\d])(?:hotline(?:\s{1,2}cskh|\s{1,2}h[oỗ]\s{1,2}tr[oợ])?|zalo|tel|s[đd]t)[ \t]{0,2}[:#=-][ \t]{0,2}(\+?[0-9][0-9\s.-]{6,18}[0-9])(?![0-9])/giu,
  /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24})(?![A-Za-z0-9.-])/g,
];
const KEY_EMBEDDED_SENSITIVE_DIGITS_RE = /\d(?:[\s.-]?\d){7,15}/g;
const RAW_EMAIL_VALUE_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}$/;

// Structural Zero-PII leak detectors on serialized JSON outputs.
const RAW_IMEI_LEAK_RE = /(?<![A-Za-z0-9])\d{15,16}(?![A-Za-z0-9])/;
const RAW_BRANCH_MST_LEAK_RE = /(?<![A-Za-z0-9])\d{10}-\d{3}(?![A-Za-z0-9])/;
const RAW_VN_HOTLINE_LEAK_RE = /(?<![A-Za-z0-9])1[89]00\d{4}(?![A-Za-z0-9])/;
const RAW_VN_PHONE_LEAK_RE =
  /(?<![A-Za-z0-9])(?:0(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9[0-9])\d{7}|02\d{8,9}|\+84[\s.-]?(?:2(?:[\s.-]?\d){8,9}|[35789](?:[\s.-]?\d){8}))(?![A-Za-z0-9])/;
const RAW_DOT_PHONE_LEAK_RE = /(?<![A-Za-z0-9])0\d{2,3}\.\d{3,4}\.\d{3,4}(?![A-Za-z0-9])/;
const RAW_EMAIL_LEAK_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}(?![A-Za-z0-9.-])/;
const UNREDACTED_HINT_DIGITS_RE = /\d{8,}/;
const SOURCE_URL_JSON_FIELD_RE = /"source_url"\s*:\s*"https?:\/\/[^"\\]*"/g;
const PROBE_REGEX_CHUNK_SIZE = 500;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isSafeString(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLen &&
    !CONTROL_CHAR_RE.test(value) &&
    !hasLoneSurrogate(value)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenOwnKey(value: object): boolean {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'string' && FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

function foldDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function sanitizeLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || hasLoneSurrogate(trimmed)) {
    return fallback;
  }
  return trimmed.length > MAX_LABEL_LENGTH ? trimmed.slice(0, MAX_LABEL_LENGTH) : trimmed;
}

function roundPct(count: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((count / total) * 10_000) / 100;
}

function syntheticMasterProductId(index: number): string {
  const seq = String(index + 1).padStart(12, '0');
  return `00000000-0000-4000-8000-${seq}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildZeroRecord<K extends string>(keys: readonly K[]): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of keys) {
    out[key] = 0;
  }
  return out;
}

function sortNumericRecord(map: ReadonlyMap<string, number>): Readonly<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const key of [...map.keys()].sort()) {
    out[key] = map.get(key) ?? 0;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Zero-PII probe harvesting & serialized output audit
// ---------------------------------------------------------------------------

function addProbe(probes: Set<string>, raw: unknown): void {
  if (probes.size >= MAX_PROBES_TOTAL) return;
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (trimmed.length < MIN_PROBE_LENGTH || trimmed.length > 128) return;
  probes.add(trimmed);
}

function harvestRecordSensitiveProbes(
  record: OriginDryRunListingRecord,
  probes: Set<string>
): void {
  if (Array.isArray(record.forbidden_pii_probes)) {
    for (const probe of record.forbidden_pii_probes) {
      addProbe(probes, probe);
    }
  }

  for (const rawField of [record.gtin, record.barcode, record.ean, record.upc, record.mpn]) {
    if (typeof rawField !== 'string' || !rawField.trim()) continue;
    const trimmedField = rawField.trim();
    if (RAW_EMAIL_VALUE_RE.test(trimmedField)) {
      addProbe(probes, trimmedField);
      continue;
    }
    const parsed = validateAndNormalizeGtin(trimmedField);
    if (!parsed.ok && ZERO_PII_REASON_SET.has(parsed.reason)) {
      addProbe(probes, trimmedField);
    }
  }

  const scanAttr = (rawName: unknown, rawValue: unknown): void => {
    if (typeof rawName !== 'string') return;
    const valueStr =
      typeof rawValue === 'string'
        ? rawValue
        : typeof rawValue === 'number' && Number.isFinite(rawValue)
          ? String(rawValue)
          : null;
    if (valueStr === null) return;
    if (RAW_EMAIL_VALUE_RE.test(valueStr.trim())) {
      addProbe(probes, valueStr);
    }
    if (SENSITIVE_ATTR_PROBE_RE.test(foldDiacritics(rawName))) {
      addProbe(probes, valueStr);
      KEY_EMBEDDED_SENSITIVE_DIGITS_RE.lastIndex = 0;
      let keyMatch: RegExpExecArray | null;
      while ((keyMatch = KEY_EMBEDDED_SENSITIVE_DIGITS_RE.exec(rawName)) !== null) {
        addProbe(probes, keyMatch[0]);
      }
    }
  };

  const nestedSpecContainerKeys = new Set(['custom_fields', 'customfields', 'specs']);
  const scanRecordAttrs = (obj: Record<string, unknown>): void => {
    for (const [k, v] of Object.entries(obj)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (nestedSpecContainerKeys.has(k.trim().toLowerCase()) && isPlainRecord(v)) {
        for (const [nestedKey, nestedVal] of Object.entries(v)) {
          if (FORBIDDEN_KEYS.has(nestedKey)) continue;
          scanAttr(nestedKey, nestedVal);
        }
        continue;
      }
      scanAttr(k, v);
    }
  };

  if (Array.isArray(record.attributes)) {
    for (const entry of record.attributes) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as unknown as Record<string, unknown>;
      scanAttr(rec.name, rec.value);
    }
  } else if (isPlainRecord(record.attributes)) {
    scanRecordAttrs(record.attributes);
  }

  if (isPlainRecord(record.specifications)) {
    scanRecordAttrs(record.specifications);
  }

  if (typeof record.description === 'string' && record.description.trim()) {
    const descBounded =
      record.description.length > 32_768 ? record.description.slice(0, 32_768) : record.description;
    for (const pattern of SENSITIVE_DESC_PROBE_PATTERNS) {
      pattern.lastIndex = 0;
      let matchCount = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(descBounded)) !== null) {
        matchCount += 1;
        if (matchCount > 64) break;
        if (match[1]) addProbe(probes, match[1]);
      }
    }
  }
}

/**
 * Deterministically collects sensitive raw PII probes (IMEI, serial, phone/hotline,
 * 12-digit personal MST/CCCD, 10+3 branch MST, and email) from a batch of listing
 * records plus any caller-supplied forbidden probes. Never echoes probes into logs.
 */
export function collectSensitivePiiProbes(
  records: readonly OriginDryRunListingRecord[],
  extraProbes: readonly string[] = []
): readonly string[] {
  const probes = new Set<string>();
  if (Array.isArray(extraProbes)) {
    for (const probe of extraProbes) {
      addProbe(probes, probe);
    }
  }
  if (Array.isArray(records)) {
    for (const record of records) {
      if (isPlainRecord(record) && !hasForbiddenOwnKey(record)) {
        harvestRecordSensitiveProbes(record as OriginDryRunListingRecord, probes);
      }
    }
  }
  return [...probes].sort();
}

/**
 * Audits a serialized JSON string (and optional list of known raw PII probes)
 * to guarantee zero raw IMEI, IMEISV, personal serial, Vietnamese phone/hotline,
 * 10+3 branch MST, or 12-digit personal MST/CCCD strings leaked into output.
 *
 * Violation diagnostics report only redacted category names, never raw values.
 */
export function auditSerializedOutputForPii(
  serializedJson: string,
  forbiddenProbes: readonly string[] = []
): OriginDryRunZeroPiiAudit {
  const violationCategories = new Set<string>();
  let violationCount = 0;

  const rawProbeList: string[] = [];
  const digitProbeSet = new Set<string>();
  const checkedProbes = new Set<string>();

  for (const rawProbe of forbiddenProbes) {
    if (typeof rawProbe !== 'string') continue;
    const trimmed = rawProbe.trim();
    if (trimmed.length < MIN_PROBE_LENGTH) continue;
    if (checkedProbes.has(trimmed)) continue;
    checkedProbes.add(trimmed);
    rawProbeList.push(trimmed);

    const digitsOnly = trimmed.replace(/[\s.-]+/g, '');
    if (digitsOnly.length >= 8 && /^[0-9]+$/.test(digitsOnly) && digitsOnly !== trimmed) {
      digitProbeSet.add(digitsOnly);
    }
  }

  // Batch probes into chunked alternation regexes so large crawl dry-runs stay fast.
  for (let i = 0; i < rawProbeList.length; i += PROBE_REGEX_CHUNK_SIZE) {
    const chunk = rawProbeList.slice(i, i + PROBE_REGEX_CHUNK_SIZE);
    const chunkRe = new RegExp(chunk.map(escapeRegExp).join('|'), 'i');
    if (chunkRe.test(serializedJson)) {
      violationCount += 1;
      violationCategories.add('forbidden_probe_matched');
    }
  }

  const digitProbeList = [...digitProbeSet];
  for (let i = 0; i < digitProbeList.length; i += PROBE_REGEX_CHUNK_SIZE) {
    const chunk = digitProbeList.slice(i, i + PROBE_REGEX_CHUNK_SIZE);
    const chunkRe = new RegExp(`(?<![0-9])(?:${chunk.map(escapeRegExp).join('|')})(?![0-9])`);
    if (chunkRe.test(serializedJson)) {
      violationCount += 1;
      violationCategories.add('forbidden_probe_digits_matched');
    }
  }

  // Mask `source_url` fields for structural digit-pattern checks only so legitimate
  // marketplace numeric item IDs (e.g. Shopee `-i.<shopid>.<itemid>`) do not trigger
  // false positives, while keeping raw email checks running against the unmasked JSON.
  if (RAW_EMAIL_LEAK_RE.test(serializedJson)) {
    violationCount += 1;
    violationCategories.add('raw_email_pattern');
  }

  const structuralTarget = serializedJson.replace(SOURCE_URL_JSON_FIELD_RE, '"source_url":"<url>"');

  const structuralChecks: ReadonlyArray<readonly [RegExp, string]> = [
    [RAW_IMEI_LEAK_RE, 'raw_imei_pattern'],
    [RAW_BRANCH_MST_LEAK_RE, 'raw_branch_mst_pattern'],
    [RAW_VN_HOTLINE_LEAK_RE, 'raw_vn_hotline_pattern'],
    [RAW_VN_PHONE_LEAK_RE, 'raw_vn_phone_pattern'],
    [RAW_DOT_PHONE_LEAK_RE, 'raw_dot_phone_pattern'],
  ];

  for (const [pattern, category] of structuralChecks) {
    if (pattern.test(structuralTarget)) {
      violationCount += 1;
      violationCategories.add(category);
    }
  }

  return {
    passed: violationCount === 0,
    checked_probe_count: checkedProbes.size,
    violation_count: violationCount,
    violation_categories: [...violationCategories].sort(),
  };
}

/**
 * Throws a redacted Error if `auditSerializedOutputForPii` detects any raw PII
 * leak in the serialized report payload.
 */
export function assertZeroPiiSerializedReport(
  serializedJson: string,
  forbiddenProbes: readonly string[] = []
): OriginDryRunZeroPiiAudit {
  const audit = auditSerializedOutputForPii(serializedJson, forbiddenProbes);
  if (!audit.passed) {
    throw new Error(
      `Zero-PII audit failed (${audit.violation_count} violation(s): ${audit.violation_categories.join(', ')})`
    );
  }
  return audit;
}

// ---------------------------------------------------------------------------
// Built-in multi-category Vietnamese retail benchmark fixtures
// ---------------------------------------------------------------------------

/**
 * Realistic multi-category Vietnamese retail benchmark fixtures plus
 * adversarial IMEI, serial, hotline/phone, 12-digit CCCD/MST, and origin
 * conflict records for deterministic dry-run evaluation.
 */
export const BUILTIN_ORIGIN_DRY_RUN_FIXTURES: readonly OriginDryRunListingRecord[] = Object.freeze([
  {
    id: 'vn-phone-iphone-16-pro-max',
    category: 'phones',
    master_product_id: '00000000-0000-4000-8000-000000000001',
    source_url: 'https://rate.vn/fixtures/iphone-16-pro-max-256gb-vna',
    title: 'Điện thoại iPhone 16 Pro Max 256GB Titan Sa Mạc Chính hãng VN/A',
    attributes: [
      { name: 'Mã sản phẩm', value: 'MYW33VN/A' },
      { name: 'Mã vạch', value: '036000291452' },
      { name: 'Xuất xứ thương hiệu', value: 'Mỹ' },
      { name: 'Xuất xứ', value: 'Trung Quốc' },
      { name: 'IMEI mẫu', value: '490154203237518' },
    ],
    description: [
      'Hàng chính hãng phân phối tại Việt Nam (mã VN/A, không phải bản LL/A).',
      'Chứng nhận hợp quy ICT: A012345678924A04A2',
      'Tiêu chuẩn áp dụng: QCVN 117:2023/BTTTT và QCVN 54:2020/BTTTT.',
      'Hotline hỗ trợ: 1800 1068.',
    ].join('\n'),
    forbidden_pii_probes: ['490154203237518', '1800 1068', '18001068'],
  },
  {
    id: 'vn-laptop-macbook-air-m4',
    category: 'laptops',
    master_product_id: '00000000-0000-4000-8000-000000000002',
    source_url: 'https://rate.vn/fixtures/macbook-air-m4-13-vna',
    title: 'Laptop Apple MacBook Air M4 13 inch 16GB/256GB Chính hãng VN/A',
    ean: '4901777284302',
    attributes: [
      { name: 'Model', value: 'MW123VN/A' },
      { name: 'Nơi sản xuất', value: 'Việt Nam' },
      { name: 'Serial Number', value: 'C02ZN123MD6R' },
    ],
    description: [
      'Phân phối chính hãng VN/A.',
      'Chứng nhận hợp quy ICT: QCVN 117:2023/BTTTT.',
      'S/N: C02ZN123MD6R',
    ].join('\n'),
    forbidden_pii_probes: ['C02ZN123MD6R'],
  },
  {
    id: 'vn-cosmetic-la-roche-posay',
    category: 'cosmetics',
    master_product_id: '00000000-0000-4000-8000-000000000003',
    source_url: 'https://rate.vn/fixtures/la-roche-posay-effaclar-400ml',
    title: 'Gel rửa mặt La Roche-Posay Effaclar Purifying Foaming Gel 400ml',
    attributes: [
      { name: 'EAN-13', value: '3337875597388' },
      { name: 'Xuất xứ', value: 'Pháp' },
      { name: 'Số công bố mỹ phẩm', value: '189456/22/CBMP-QLD' },
    ],
    description: [
      'Made in France.',
      'Số phiếu công bố sản phẩm mỹ phẩm: 189456/22/CBMP-QLD (Cục Quản lý Dược).',
      'Nhà máy đạt chuẩn ISO 22716 và bao bì giấy FSC-C012345.',
    ].join('\n'),
  },
  {
    id: 'vn-cosmetic-anessa-sunscreen',
    category: 'cosmetics',
    master_product_id: '00000000-0000-4000-8000-000000000004',
    source_url: 'https://rate.vn/fixtures/anessa-perfect-uv-milk-60ml',
    title: 'Sữa chống nắng Anessa Perfect UV Sunscreen Skincare Milk 60ml',
    attributes: [
      { name: 'Barcode', value: '4901777284302' },
      { name: 'Xuất xứ thương hiệu', value: 'Nhật Bản' },
      { name: 'Nơi sản xuất', value: 'Nhật Bản' },
      { name: 'Số CBMP', value: '210987/23/CBMP-QLD' },
    ],
    description: 'Sản xuất tại Nhật Bản. Phiếu công bố mỹ phẩm số 210987/23/CBMP-QLD.',
  },
  {
    id: 'vn-food-supplement-d3k2-dairy',
    category: 'food_supplements',
    master_product_id: '00000000-0000-4000-8000-000000000005',
    source_url: 'https://rate.vn/fixtures/vitamin-d3k2-vinamilk-bundle',
    title: 'Thực phẩm bảo vệ sức khỏe Vitamin D3+K2 & Sữa tươi Vinamilk',
    attributes: [{ name: 'EAN-8', value: '89345887' }],
    description: [
      'Mã vạch: 8934588012112',
      'Xuất xứ: Việt Nam',
      'Số tiếp nhận đăng ký bản công bố sản phẩm: 5432/2021/ĐKSP',
      'Số TCB: 01/VINAMILK/2023',
      'Tiêu chuẩn cơ sở: TCCS 01:2023/VNM',
      'Hệ thống quản lý an toàn thực phẩm ISO 22000:2018.',
    ].join('\n'),
  },
  {
    id: 'vn-appliance-panasonic-ac',
    category: 'appliances',
    master_product_id: '00000000-0000-4000-8000-000000000006',
    source_url: 'https://rate.vn/fixtures/panasonic-inverter-cu-xu9zkh-8',
    title: 'Máy lạnh Panasonic Inverter 1 HP CU-XU9ZKH-8',
    attributes: {
      Model: 'CU-XU9ZKH-8',
      'Nơi sản xuất': 'Malaysia',
      'GTIN-14': '18934588012119',
    },
    description: [
      'Chứng nhận hợp quy CR: QCVN 4:2009/BKHCN',
      'Chứng nhận hợp quy CR số 01234-23/QUATEST3',
      'Giấy phép nhập khẩu số 1234/BYT-TB-CT',
      'Nhà máy đạt chuẩn ISO 9001:2015 và ISO 14001:2015.',
    ].join('\n'),
  },
  {
    id: 'vn-camera-sony-a7iv-negative-iso',
    category: 'cameras',
    master_product_id: '00000000-0000-4000-8000-000000000007',
    source_url: 'https://rate.vn/fixtures/sony-alpha-a7-iv-body',
    title: 'Máy ảnh Sony Alpha A7 IV Body Chính hãng',
    attributes: [
      { name: 'Mã model', value: 'ILCE-7M4' },
      { name: 'Xuất xứ', value: 'Tùy lô hàng' },
      { name: 'Dải ISO', value: 'ISO 100 - ISO 51200' },
    ],
    description:
      'Dải ISO 100-51200, mở rộng ISO 50 đến ISO 204800. Chụp thiếu sáng mượt ở ISO 6400 và ISO 12800.',
  },
  {
    id: 'adversarial-zero-pii-bundle',
    category: 'adversarial_pii',
    master_product_id: '00000000-0000-4000-8000-000000000008',
    source_url: 'https://rate.vn/fixtures/adversarial-zero-pii',
    title: 'Thiết bị kiểm thử bảo mật Zero-PII (IMEI / Serial / Phone / CCCD-MST)',
    barcode: '0301234567-001',
    mpn: 'S/N: F2LZN0123456',
    attributes: [
      { name: 'IMEI', value: '356789012345678' },
      { name: 'IMEISV', value: '3567890123456789' },
      { name: 'Số seri', value: 'F2LZN0123456' },
      { name: 'Hotline 1800 1068', value: '18001068' },
      { name: 'Số điện thoại', value: '0909123456' },
      { name: 'Mã số thuế', value: '079092001233' },
      { name: 'CCCD chủ hộ', value: '001095012343' },
      { name: 'Số tự công bố', value: '079092001233' },
      { name: 'Chứng nhận hợp quy ICT', value: 'A079092001233' },
    ],
    description: [
      'IMEI 1: 490154203237518',
      'Serial No: F2LZN0123456',
      'MST hộ kinh doanh: 079092001233',
      'CCCD chủ hộ: 001095012343',
      'Hotline CSKH: 1800 1068 | Zalo: 0909.123.456 | Tel: +84 28 3812 3456',
      'Chứng nhận hợp quy: CBMP-079092001233',
    ].join('\n'),
    forbidden_pii_probes: [
      '356789012345678',
      '3567890123456789',
      '490154203237518',
      'F2LZN0123456',
      '18001068',
      '0909123456',
      '0909.123.456',
      '+84 28 3812 3456',
      '079092001233',
      '001095012343',
      '0301234567-001',
    ],
  },
  {
    id: 'adversarial-origin-conflict-place-names',
    category: 'adversarial_origin',
    master_product_id: '00000000-0000-4000-8000-000000000009',
    source_url: 'https://rate.vn/fixtures/adversarial-origin-conflict',
    title: 'Sản phẩm kiểm thử xung đột xuất xứ và địa danh nội địa',
    attributes: {
      'Xuất xứ': 'Việt Nam / Trung Quốc',
      'Nơi sản xuất': 'Sản xuất tại Đức Hòa',
      EAN: 8934588012112,
    },
    description: 'Kho giao hàng tại Thủ Đức và Mỹ Tho. Xuất xứ: cập nhật sau.',
  },
]);

// ---------------------------------------------------------------------------
// Core pure deterministic dry-run runner
// ---------------------------------------------------------------------------

/**
 * Runs a pure, deterministic, read-only dry-run of `extractProductOrigin` across
 * an array of product listing records, maps all extracted identifiers and
 * certifications in memory through `mapExtractedIdentifierToDbRow` and
 * `mapExtractedCertificationToDbRow`, and performs an explicit Zero-PII audit
 * against serialized output.
 */
export function runOriginExtractionDryRun(
  records: readonly OriginDryRunListingRecord[],
  options: OriginDryRunOptions = {}
): OriginDryRunReport {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array of OriginDryRunListingRecord');
  }
  if (records.length > MAX_DRY_RUN_RECORDS) {
    throw new RangeError(`records length exceeds maximum allowed (${MAX_DRY_RUN_RECORDS})`);
  }

  const fixtureSource = sanitizeLabel(options.fixtureSource, 'in_memory');
  const includeListings = options.includeListings === true;
  const includeDbRows = options.includeDbRows === true;
  const strictZeroPii = options.strictZeroPii === true;

  const identifierByType = buildZeroRecord(EXTRACTED_IDENTIFIER_TYPES);
  const certByType = buildZeroRecord(EXTRACTED_CERTIFICATION_TYPES);
  const zeroPiiByReason = buildZeroRecord(ZERO_PII_REJECTION_REASONS);
  const rejectionByReason = buildZeroRecord(ALL_ORIGIN_REJECTION_REASONS);
  const dbCertRowsByType = buildZeroRecord(ALL_DB_CERTIFICATION_TYPES);

  const countryMap = new Map<string, number>();
  const gs1CountryMap = new Map<string, number>();
  const categoryStats = new Map<
    string,
    {
      listings: number;
      with_identifier: number;
      with_country_of_origin: number;
      with_certification: number;
      zero_pii_rejections: number;
    }
  >();

  let listingsWithAnyIdentifier = 0;
  let listingsWithGtin = 0;
  let listingsWithCountryOfOrigin = 0;
  let listingsWithGs1PrefixCountry = 0;
  let listingsWithMarketCode = 0;
  let listingsWithAnyCertification = 0;

  let totalIdentifiers = 0;
  let totalCertifications = 0;
  let totalRejections = 0;
  let totalZeroPiiRejections = 0;

  let allUnverifiedCrawlerExtracted = true;
  let allIdentifierProvenanceValid = true;
  let allCertificationStatusValid = true;
  let allCertificationProvenanceValid = true;
  let unredactedRejectionDetected = false;

  const allDbIdentifierRows: ProductIdentifierDbInsertRow[] = [];
  const pendingDbIdentifierEntries: Array<{
    readonly masterProductId: string;
    readonly sourcePriority: number;
    readonly confidence: number;
    readonly row: ProductIdentifierDbInsertRow;
  }> = [];
  const masterOriginSignals = new Map<string, MasterOriginSignal[]>();
  const evaluatedMasterIds = new Set<string>();
  const allDbCertificationRows: ProductCertificationDbInsertRow[] = [];
  const allListingOutcomes: OriginDryRunListingOutcome[] = [];
  const allProbes = new Set<string>();

  if (Array.isArray(options.forbiddenPiiProbes)) {
    for (const probe of options.forbiddenPiiProbes) {
      addProbe(allProbes, probe);
    }
  }

  const masterBrandCandidates = new Map<
    string,
    { priority: number; brands: Set<string>; representative: string }
  >();
  for (let i = 0; i < records.length; i += 1) {
    const rawRec = records[i];
    if (!isPlainRecord(rawRec) || hasForbiddenOwnKey(rawRec)) {
      throw new TypeError(`Invalid listing record at index ${i}: expected a plain object`);
    }
    const listingRecord = rawRec as OriginDryRunListingRecord;
    const rawMasterId = listingRecord.master_product_id ?? listingRecord.cluster_id;
    const trimmedMasterId = typeof rawMasterId === 'string' ? rawMasterId.trim() : '';
    if (!trimmedMasterId) continue;
    const masterId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      trimmedMasterId
    )
      ? trimmedMasterId.toLowerCase()
      : trimmedMasterId;
    const rawBrand = listingRecord.expectedBrand ?? listingRecord.brand;
    if (typeof rawBrand !== 'string' || !rawBrand.trim()) continue;
    const trimmedBrand = rawBrand.trim();
    const normKey = foldDiacritics(trimmedBrand).replace(/[^a-z0-9]+/g, '');
    if (!normKey) continue;
    const priority =
      typeof listingRecord.source_priority === 'number' &&
      Number.isFinite(listingRecord.source_priority)
        ? Math.trunc(listingRecord.source_priority)
        : 0;
    const existing = masterBrandCandidates.get(masterId);
    if (!existing || priority > existing.priority) {
      masterBrandCandidates.set(masterId, {
        priority,
        brands: new Set([normKey]),
        representative: trimmedBrand,
      });
    } else if (priority === existing.priority) {
      existing.brands.add(normKey);
    }
  }
  const masterBrandById = new Map<string, string>();
  for (const [masterId, entry] of masterBrandCandidates) {
    if (entry.brands.size === 1) {
      masterBrandById.set(masterId, entry.representative);
    }
  }

  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!isPlainRecord(record) || hasForbiddenOwnKey(record)) {
      throw new TypeError(`Invalid listing record at index ${i}: expected a plain object`);
    }

    const listingRecord = record as OriginDryRunListingRecord;
    harvestRecordSensitiveProbes(listingRecord, allProbes);

    const id = sanitizeLabel(listingRecord.id, `listing-${i + 1}`);
    const category = sanitizeLabel(listingRecord.category, 'uncategorized');
    const rawMasterId = listingRecord.master_product_id ?? listingRecord.cluster_id;
    const trimmedMasterId = typeof rawMasterId === 'string' ? rawMasterId.trim() : '';
    const masterProductId = trimmedMasterId
      ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmedMasterId)
        ? trimmedMasterId.toLowerCase()
        : trimmedMasterId
      : syntheticMasterProductId(i);
    evaluatedMasterIds.add(masterProductId);
    const itemId =
      typeof listingRecord.item_id === 'string' && listingRecord.item_id.trim()
        ? listingRecord.item_id.trim()
        : null;
    const sourceUrl =
      typeof listingRecord.source_url === 'string' && listingRecord.source_url.trim()
        ? listingRecord.source_url.trim()
        : null;
    const sourcePriority =
      typeof listingRecord.source_priority === 'number' &&
      Number.isFinite(listingRecord.source_priority)
        ? Math.trunc(listingRecord.source_priority)
        : 0;
    const confidence =
      typeof listingRecord.confidence === 'number' && Number.isFinite(listingRecord.confidence)
        ? Math.max(0, Math.min(1, listingRecord.confidence))
        : 0;

    const fallbackBrand =
      typeof listingRecord.expectedBrand === 'string' && listingRecord.expectedBrand.trim()
        ? listingRecord.expectedBrand.trim()
        : typeof listingRecord.brand === 'string' && listingRecord.brand.trim()
          ? listingRecord.brand.trim()
          : null;

    const extracted = extractProductOrigin({
      ...listingRecord,
      title: listingRecord.title ?? listingRecord.name ?? null,
      expectedBrand: masterBrandById.get(masterProductId) ?? fallbackBrand,
    });

    if (extracted.country_of_origin !== null) {
      let signals = masterOriginSignals.get(masterProductId);
      if (!signals) {
        signals = [];
        masterOriginSignals.set(masterProductId, signals);
      }
      signals.push({
        countryOfOrigin: extracted.country_of_origin,
        sourcePriority,
        confidence,
      });
    }

    let catEntry = categoryStats.get(category);
    if (!catEntry) {
      catEntry = {
        listings: 0,
        with_identifier: 0,
        with_country_of_origin: 0,
        with_certification: 0,
        zero_pii_rejections: 0,
      };
      categoryStats.set(category, catEntry);
    }
    catEntry.listings += 1;

    if (extracted.identifiers.length > 0) {
      listingsWithAnyIdentifier += 1;
      catEntry.with_identifier += 1;
    }

    let hasGtin = false;
    const listingIdentifierRows: ProductIdentifierDbInsertRow[] = [];
    for (const identifier of extracted.identifiers) {
      totalIdentifiers += 1;
      identifierByType[identifier.identifier_type] += 1;
      if (GTIN_TYPE_SET.has(identifier.identifier_type)) {
        hasGtin = true;
      }

      const dbRow = mapExtractedIdentifierToDbRow(identifier, {
        master_product_id: masterProductId,
        item_id: itemId,
        country_of_origin: extracted.country_of_origin,
        source_url: sourceUrl,
      });
      if (dbRow.provenance !== DB_EXTRACTED_PROVENANCE) {
        allIdentifierProvenanceValid = false;
      }
      listingIdentifierRows.push(dbRow);
      pendingDbIdentifierEntries.push({
        masterProductId,
        sourcePriority,
        confidence,
        row: dbRow,
      });
    }
    if (hasGtin) {
      listingsWithGtin += 1;
    }

    if (extracted.country_of_origin) {
      listingsWithCountryOfOrigin += 1;
      catEntry.with_country_of_origin += 1;
      countryMap.set(
        extracted.country_of_origin,
        (countryMap.get(extracted.country_of_origin) ?? 0) + 1
      );
    }

    if (extracted.gs1_prefix_country) {
      listingsWithGs1PrefixCountry += 1;
      gs1CountryMap.set(
        extracted.gs1_prefix_country,
        (gs1CountryMap.get(extracted.gs1_prefix_country) ?? 0) + 1
      );
    }

    if (extracted.market_code) {
      listingsWithMarketCode += 1;
    }

    const listingCertificationRows: ProductCertificationDbInsertRow[] = [];
    if (extracted.certifications.length > 0) {
      listingsWithAnyCertification += 1;
      catEntry.with_certification += 1;
    }

    for (const cert of extracted.certifications) {
      totalCertifications += 1;
      certByType[cert.cert_type] += 1;
      if (
        cert.verification_status !== EXTRACTOR_VERIFICATION_STATUS ||
        cert.source !== EXTRACTOR_SOURCE
      ) {
        allUnverifiedCrawlerExtracted = false;
      }

      const dbCertRow = mapExtractedCertificationToDbRow(cert, {
        master_product_id: masterProductId,
        item_id: itemId,
      });
      dbCertRowsByType[dbCertRow.cert_type] += 1;
      if (dbCertRow.verification_status !== DB_CERTIFICATION_VERIFICATION_STATUS) {
        allCertificationStatusValid = false;
      }
      if (dbCertRow.provenance !== DB_EXTRACTED_PROVENANCE) {
        allCertificationProvenanceValid = false;
      }
      listingCertificationRows.push(dbCertRow);
      allDbCertificationRows.push(dbCertRow);
    }

    for (const rej of extracted.rejected) {
      totalRejections += 1;
      rejectionByReason[rej.reason] += 1;
      if (ZERO_PII_REASON_SET.has(rej.reason)) {
        totalZeroPiiRejections += 1;
        zeroPiiByReason[rej.reason as ZeroPiiRejectionReason] += 1;
        catEntry.zero_pii_rejections += 1;
      }
      if (
        UNREDACTED_HINT_DIGITS_RE.test(rej.redacted_hint) ||
        (ZERO_PII_REASON_SET.has(rej.reason) && UNREDACTED_HINT_DIGITS_RE.test(rej.field))
      ) {
        unredactedRejectionDetected = true;
      }
    }

    allListingOutcomes.push({
      id,
      category,
      identifier_count: extracted.identifiers.length,
      identifier_types: extracted.identifiers.map(item => item.identifier_type),
      country_of_origin: extracted.country_of_origin,
      gs1_prefix_country: extracted.gs1_prefix_country,
      market_code: extracted.market_code,
      certification_count: extracted.certifications.length,
      certification_types: extracted.certifications.map(item => item.cert_type),
      db_identifier_row_count: listingIdentifierRows.length,
      db_certification_row_count: listingCertificationRows.length,
      rejected: extracted.rejected,
    });
  }

  const masterConsensusById = new Map<string, ReturnType<typeof resolveMasterOriginConsensus>>();
  const masterCountryMap = new Map<string, number>();
  let mastersResolved = 0;
  let mastersConflicted = 0;
  let mastersMissing = 0;
  for (const masterId of evaluatedMasterIds) {
    const signals = masterOriginSignals.get(masterId) ?? [];
    const consensus = resolveMasterOriginConsensus(signals);
    masterConsensusById.set(masterId, consensus);
    if (consensus.countryOfOrigin !== null) {
      mastersResolved += 1;
      masterCountryMap.set(
        consensus.countryOfOrigin,
        (masterCountryMap.get(consensus.countryOfOrigin) ?? 0) + 1
      );
    } else if (consensus.conflictInWinningTier) {
      mastersConflicted += 1;
    } else {
      mastersMissing += 1;
    }
  }

  for (const entry of pendingDbIdentifierEntries) {
    const consensus = masterConsensusById.get(entry.masterProductId);
    let resolvedOrigin = entry.row.country_of_origin;
    if (consensus && consensus.winningTier !== null) {
      if (resolvedOrigin === null) {
        resolvedOrigin = consensus.conflictInWinningTier ? null : consensus.countryOfOrigin;
      } else {
        const tierDiff =
          consensus.winningTier.sourcePriority !== entry.sourcePriority
            ? consensus.winningTier.sourcePriority > entry.sourcePriority
              ? 1
              : -1
            : consensus.winningTier.confidence !== entry.confidence
              ? consensus.winningTier.confidence > entry.confidence
                ? 1
                : -1
              : 0;
        if (tierDiff >= 0) {
          resolvedOrigin = consensus.conflictInWinningTier ? null : consensus.countryOfOrigin;
        }
      }
    }
    allDbIdentifierRows.push(
      resolvedOrigin === entry.row.country_of_origin
        ? entry.row
        : { ...entry.row, country_of_origin: resolvedOrigin }
    );
  }

  const byCategorySorted: Record<string, OriginDryRunCategorySummary> = {};
  for (const catKey of [...categoryStats.keys()].sort()) {
    const entry = categoryStats.get(catKey)!;
    byCategorySorted[catKey] = {
      listings: entry.listings,
      with_identifier: entry.with_identifier,
      with_country_of_origin: entry.with_country_of_origin,
      with_certification: entry.with_certification,
      zero_pii_rejections: entry.zero_pii_rejections,
    };
  }

  const totalListings = records.length;
  const baseReportWithoutAudit = {
    mode: 'dry_run_read_only' as const,
    db_writes: 0 as const,
    network_calls: 0 as const,
    fixture_source: fixtureSource,
    total_listings: totalListings,
    coverage: {
      listings_with_any_identifier: listingsWithAnyIdentifier,
      listings_with_any_identifier_pct: roundPct(listingsWithAnyIdentifier, totalListings),
      listings_with_gtin: listingsWithGtin,
      listings_with_gtin_pct: roundPct(listingsWithGtin, totalListings),
      listings_with_country_of_origin: listingsWithCountryOfOrigin,
      listings_with_country_of_origin_pct: roundPct(listingsWithCountryOfOrigin, totalListings),
      listings_with_gs1_prefix_country: listingsWithGs1PrefixCountry,
      listings_with_market_code: listingsWithMarketCode,
      listings_with_any_certification: listingsWithAnyCertification,
      listings_with_any_certification_pct: roundPct(listingsWithAnyCertification, totalListings),
    },
    identifiers: {
      total: totalIdentifiers,
      by_type: identifierByType,
    },
    country_of_origin: {
      resolved_count: listingsWithCountryOfOrigin,
      missing_count: totalListings - listingsWithCountryOfOrigin,
      by_country: sortNumericRecord(countryMap),
      gs1_prefix_by_country: sortNumericRecord(gs1CountryMap),
    },
    master_origin_consensus: {
      masters_evaluated: evaluatedMasterIds.size,
      masters_resolved: mastersResolved,
      masters_conflicted: mastersConflicted,
      masters_missing: mastersMissing,
      by_country: sortNumericRecord(masterCountryMap),
    },
    certifications: {
      total: totalCertifications,
      by_type: certByType,
      all_unverified_crawler_extracted: allUnverifiedCrawlerExtracted,
    },
    rejections: {
      total: totalRejections,
      zero_pii_total: totalZeroPiiRejections,
      zero_pii_by_reason: zeroPiiByReason,
      by_reason: rejectionByReason,
    },
    db_row_mapping: {
      identifier_rows_count: allDbIdentifierRows.length,
      certification_rows_count: allDbCertificationRows.length,
      certification_rows_by_db_type: dbCertRowsByType,
      all_identifier_provenance_valid: allIdentifierProvenanceValid,
      all_certification_status_valid: allCertificationStatusValid,
      all_certification_provenance_valid: allCertificationProvenanceValid,
    },
    by_category: byCategorySorted,
  };

  // Always audit the full in-memory mapped DB rows + listing outcomes + report body,
  // even when compact summary output omits `listings` and `db_rows`.
  const fullAuditPayload = JSON.stringify({
    report: baseReportWithoutAudit,
    listings: allListingOutcomes,
    db_rows: {
      identifiers: allDbIdentifierRows,
      certifications: allDbCertificationRows,
    },
  });

  const probeList = [...allProbes].sort();
  const rawAudit = auditSerializedOutputForPii(fullAuditPayload, probeList);
  const violationCategories = new Set(rawAudit.violation_categories);
  let violationCount = rawAudit.violation_count;
  if (unredactedRejectionDetected) {
    violationCount += 1;
    violationCategories.add('unredacted_rejection_hint');
  }

  const zeroPiiAudit: OriginDryRunZeroPiiAudit = {
    passed: violationCount === 0,
    checked_probe_count: rawAudit.checked_probe_count,
    violation_count: violationCount,
    violation_categories: [...violationCategories].sort(),
  };

  const report: OriginDryRunReport = {
    ...baseReportWithoutAudit,
    zero_pii_audit: zeroPiiAudit,
    ...(includeListings ? { listings: allListingOutcomes } : {}),
    ...(includeDbRows
      ? {
          db_rows: {
            identifiers: allDbIdentifierRows,
            certifications: allDbCertificationRows,
          },
        }
      : {}),
  };

  if (strictZeroPii && !zeroPiiAudit.passed) {
    throw new Error(
      `Zero-PII audit failed (${zeroPiiAudit.violation_count} violation(s): ${zeroPiiAudit.violation_categories.join(', ')})`
    );
  }

  return report;
}

// ---------------------------------------------------------------------------
// JSON fixture loading & CLI argument parsing
// ---------------------------------------------------------------------------

/**
 * Parses a UTF-8 JSON fixture string into an array of listing records while
 * rejecting prototype-pollution keys and oversized payloads.
 */
export function parseDryRunFixturesJson(rawJson: string): readonly OriginDryRunListingRecord[] {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    throw new Error('Fixture JSON input is empty');
  }
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_INPUT_FILE_BYTES) {
    throw new RangeError(`Fixture JSON exceeds maximum size of ${MAX_INPUT_FILE_BYTES} bytes`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson, (key, value: unknown) => {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`Forbidden key "${key}" in fixture JSON`);
      }
      return value;
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid fixture JSON: ${message}`);
  }

  let rawRecords: unknown;
  if (Array.isArray(parsed)) {
    rawRecords = parsed;
  } else if (isPlainRecord(parsed)) {
    if (Array.isArray(parsed.listings)) {
      rawRecords = parsed.listings;
    } else if (Array.isArray(parsed.records)) {
      rawRecords = parsed.records;
    } else {
      throw new Error(
        'Fixture JSON object must contain a "listings" or "records" array (or be a top-level array)'
      );
    }
  } else {
    throw new Error('Fixture JSON must be an array or an object containing "listings" / "records"');
  }

  const records = rawRecords as unknown[];
  if (records.length > MAX_DRY_RUN_RECORDS) {
    throw new RangeError(
      `Fixture JSON contains ${records.length} records (max ${MAX_DRY_RUN_RECORDS})`
    );
  }

  for (let i = 0; i < records.length; i += 1) {
    const entry = records[i];
    if (!isPlainRecord(entry) || hasForbiddenOwnKey(entry)) {
      throw new TypeError(`Fixture entry at index ${i} must be a plain JSON object`);
    }
  }

  return records as OriginDryRunListingRecord[];
}

/**
 * Parses and validates CLI arguments for `origin:dry-run`.
 * Strictly read-only: rejects unknown options and any write/apply flags.
 */
export function parseDryRunCliArgs(argv: readonly string[]): DryRunCliArgsResult {
  if (!Array.isArray(argv) || argv.length > MAX_CLI_ARGS) {
    return { ok: false, error: `CLI arguments must be an array of at most ${MAX_CLI_ARGS} items` };
  }

  let help = false;
  let inputPath: string | null = null;
  let includeListings = false;
  let includeDbRows = false;
  let compact = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!isSafeString(arg, MAX_PATH_LENGTH)) {
      return {
        ok: false,
        error: `Invalid CLI argument at index ${i}: expected non-empty string without control chars`,
      };
    }

    if (arg === '--' && i === 0) {
      // pnpm forwards a leading `--` separator (e.g. `pnpm origin:dry-run -- --compact`).
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--include-listings') {
      includeListings = true;
      continue;
    }
    if (arg === '--include-db-rows') {
      includeDbRows = true;
      continue;
    }
    if (arg === '--compact') {
      compact = true;
      continue;
    }
    if (arg === '--input' || arg.startsWith('--input=')) {
      let rawPath: string;
      if (arg === '--input') {
        if (i + 1 >= argv.length) {
          return { ok: false, error: '--input requires a file path' };
        }
        i += 1;
        const nextArg = argv[i];
        if (!isSafeString(nextArg, MAX_PATH_LENGTH)) {
          return { ok: false, error: '--input file path is invalid' };
        }
        rawPath = nextArg;
      } else {
        rawPath = arg.slice('--input='.length);
        if (!isSafeString(rawPath, MAX_PATH_LENGTH)) {
          return { ok: false, error: '--input= requires a non-empty file path' };
        }
      }
      inputPath = rawPath;
      continue;
    }
    if (arg === '--apply' || arg === '--write') {
      return {
        ok: false,
        error: `${arg} is not supported: origin:dry-run is strictly read-only (zero DB writes)`,
      };
    }
    return { ok: false, error: `Unknown CLI argument: ${arg.slice(0, 64)}` };
  }

  return {
    ok: true,
    help,
    inputPath,
    includeListings,
    includeDbRows,
    compact,
  };
}

const CLI_HELP_TEXT = [
  'Usage: origin:dry-run [options]',
  '',
  'Read-only dry-run benchmark for product origin, GS1 GTIN/EAN/UPC, and VN regulatory',
  'certification extraction (zero DB writes, zero network calls).',
  '',
  'Options:',
  '  --input <path>      Read product listing records from a JSON fixture file',
  '  --include-listings  Include per-listing extraction outcomes in JSON output',
  '  --include-db-rows   Include in-memory mapped DB insert rows in JSON output',
  '  --compact           Emit single-line JSON instead of formatted JSON',
  '  -h, --help          Show this help text',
  '',
].join('\n');

/**
 * Executes the read-only dry-run CLI and writes deterministic JSON to stdout.
 * Always asserts Zero-PII compliance before emitting output.
 */
export function runOriginExtractionDryRunCli(
  argv: readonly string[],
  deps: DryRunCliDependencies = {}
): OriginDryRunReport | null {
  const writeStdout = deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
  const readFile =
    deps.readFileSync ??
    ((filePath: string, encoding: BufferEncoding) => fs.readFileSync(filePath, encoding));
  const statFile = deps.statSync ?? ((filePath: string) => fs.statSync(filePath));
  const assertZeroPii = deps.assertZeroPii ?? assertZeroPiiSerializedReport;

  const parsed = parseDryRunCliArgs(argv);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }

  if (parsed.help) {
    writeStdout(CLI_HELP_TEXT);
    return null;
  }

  let records: readonly OriginDryRunListingRecord[];
  let fixtureSource: string;

  if (parsed.inputPath !== null) {
    const resolvedPath = path.resolve(parsed.inputPath);
    const stat = statFile(resolvedPath);
    if (!stat.isFile()) {
      throw new Error(`Input path is not a regular file: ${path.basename(resolvedPath)}`);
    }
    if (stat.size > MAX_INPUT_FILE_BYTES) {
      throw new RangeError(
        `Input file exceeds maximum size of ${MAX_INPUT_FILE_BYTES} bytes (${stat.size} bytes)`
      );
    }
    const rawJson = readFile(resolvedPath, 'utf8');
    records = parseDryRunFixturesJson(rawJson);
    fixtureSource = `file:${path.basename(resolvedPath)}`;
  } else {
    records = BUILTIN_ORIGIN_DRY_RUN_FIXTURES;
    fixtureSource = 'builtin_fixtures';
  }

  const report = runOriginExtractionDryRun(records, {
    fixtureSource,
    includeListings: parsed.includeListings,
    includeDbRows: parsed.includeDbRows,
    strictZeroPii: true,
  });

  const rawPiiProbes = collectSensitivePiiProbes(records);
  const serialized = parsed.compact ? JSON.stringify(report) : JSON.stringify(report, null, 2);
  assertZeroPii(serialized, rawPiiProbes);
  writeStdout(`${serialized}\n`);
  return report;
}

/**
 * Returns true only when this module was invoked directly as the CLI entrypoint
 * (never when imported as a library or via `@repo/crawlers`).
 */
export function isOriginDryRunDirectExecution(
  argv1: unknown = typeof process !== 'undefined' && Array.isArray(process.argv)
    ? process.argv[1]
    : undefined,
  moduleUrl: string = import.meta.url
): boolean {
  if (!isSafeString(argv1, MAX_PATH_LENGTH) || !isSafeString(moduleUrl, MAX_PATH_LENGTH)) {
    return false;
  }
  try {
    const resolved = path.resolve(argv1);
    if (pathToFileURL(resolved).href === moduleUrl) {
      return true;
    }
    const real = fs.realpathSync(resolved);
    return pathToFileURL(real).href === moduleUrl;
  } catch {
    return false;
  }
}

if (isOriginDryRunDirectExecution()) {
  try {
    runOriginExtractionDryRunCli(process.argv.slice(2));
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`origin:dry-run failed: ${message}\n`);
    process.exitCode = 1;
  }
}
