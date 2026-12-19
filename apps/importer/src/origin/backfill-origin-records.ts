/**
 * Phase 2.5 dry-run-by-default, idempotent backfill writer and CLI for
 * `rate.product_identifiers` and `rate.product_certifications` (DOS/Rate#4375,
 * schema migration `20270120100000_rate_product_identifiers_and_certifications.sql`
 * deployed via DOS/DOS.Me#2995).
 *
 * Safety, privacy, and idempotency invariants:
 * - Dry-run by default (`apply = false`): zero database mutations unless `--apply`
 *   is explicitly passed AND an explicit `--input` or `--from-db` source is selected.
 * - Schema-exact mapping: every planned row is validated against the SQL CHECK
 *   constraints of `rate.product_identifiers` and `rate.product_certifications`
 *   before any batch write is attempted.
 * - Non-downgrading idempotent upserts:
 *   - `rate.product_identifiers` uses conflict target
 *     `(master_product_id, identifier_type, normalized_value)` with
 *     `ignoreDuplicates: true` (`ON CONFLICT (...) DO NOTHING`) so re-runs are
 *     idempotent and higher-trust rows (`brand_official`, `regulatory_registry`,
 *     `authorized_distributor`, `community_verified`) are never overwritten.
 *   - `rate.product_certifications` uses `ignoreDuplicates: true`
 *     (`ON CONFLICT DO NOTHING`) without a column-list `onConflict` target because
 *     `uq_rate_product_certifications_anchor_type_num` is a functional/expression
 *     unique index on `(COALESCE(master_product_id, zero_uuid), COALESCE(item_id,
 *     zero_uuid), cert_type, upper(trim(cert_number)))`. PostgreSQL enforces the
 *     expression index cleanly without raising `42P10`, while preserving any
 *     existing `authority_matched` or `brand_attested` rows.
 * - Strict Zero-PII enforcement: rejects IMEI, IMEISV, personal device serials,
 *   12-digit CCCD / personal MST (Circular 86/2024), 10+3 branch MST, phone/hotline
 *   numbers, and email addresses. Runs a probe-backed Zero-PII assertion over BOTH
 *   the planned upsert batches (before any write) and the serialized summary report.
 * - Safe on import: CLI execution runs ONLY when this file is invoked directly.
 *
 * Usage:
 *   pnpm --filter @repo/crawlers origin:backfill
 *   pnpm --filter @repo/crawlers origin:backfill -- --input path/to/listings.json
 *   pnpm --filter @repo/crawlers origin:backfill -- --input path/to/listings.json --json-out /tmp/report.json
 *   pnpm --filter @repo/crawlers origin:backfill -- --from-db --limit 500 --batch-size 100
 *   pnpm --filter @repo/crawlers origin:backfill -- --from-db --limit 500 --batch-size 100 --apply
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import { STRICT_UUID_REGEX, resolveBackfillSupabaseTarget } from '../shopee/paging.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../shopee/types.js';
import {
  ALL_DB_CERTIFICATION_TYPES,
  ALL_ORIGIN_REJECTION_REASONS,
  BUILTIN_ORIGIN_DRY_RUN_FIXTURES,
  ZERO_PII_REJECTION_REASONS,
  assertZeroPiiSerializedReport,
  auditSerializedOutputForPii,
  collectSensitivePiiProbes,
  parseDryRunFixturesJson,
  type OriginDryRunListingRecord,
  type ZeroPiiRejectionReason,
} from './dry-run-origin-extraction.js';
import {
  DB_CERTIFICATION_VERIFICATION_STATUS,
  DB_EXTRACTED_PROVENANCE,
  EXTRACTED_IDENTIFIER_TYPES,
  extractProductOrigin,
  mapExtractedCertificationToDbRow,
  mapExtractedIdentifierToDbRow,
  type DbProductCertificationType,
  type ExtractedIdentifierType,
  type OriginRejectionReason,
  type ProductCertificationDbInsertRow,
  type ProductIdentifierDbInsertRow,
} from './product-origin-extractor.js';

export const PRODUCT_IDENTIFIERS_CONFLICT_TARGET =
  'master_product_id,identifier_type,normalized_value' as const;

export const DEFAULT_ORIGIN_BACKFILL_BATCH_SIZE = 100;
export const MAX_ORIGIN_BACKFILL_BATCH_SIZE = 500;
export const DEFAULT_ORIGIN_BACKFILL_DB_LIMIT = 1000;
export const MAX_ORIGIN_BACKFILL_RECORDS = 100_000;

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const UNKNOWN_ISSUING_AUTHORITY = 'unknown (crawler_extracted)';
const MAX_INPUT_FILE_BYTES = 20 * 1024 * 1024;
const MAX_CLI_ARGS = 64;
const MAX_PATH_LENGTH = 4096;
const MAX_LABEL_LENGTH = 128;
const MAX_SOURCE_URL_LENGTH = 1000;
const DB_FETCH_PAGE_SIZE = 500;
const DB_MASTER_IN_CHUNK_SIZE = 200;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const UNSIGNED_INT_RE = /^[0-9]+$/;
const NUMERIC_GTIN_VALUE_RE = /^[0-9]{8,14}$/;
const UNREDACTED_HINT_DIGITS_RE = /\d{8,}/;
const RAW_EMAIL_IN_TEXT_RE =
  /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24})(?![A-Za-z0-9.-])/g;
const RAW_EMAIL_TEST_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}(?![A-Za-z0-9.-])/;

const ALLOWED_DB_IDENTIFIER_TYPES: ReadonlySet<string> = new Set([
  'ean13',
  'ean8',
  'upc_a',
  'gtin14',
  'jan',
  'brand_mpn',
  'sku',
  'market_code',
]);
const NUMERIC_DB_IDENTIFIER_TYPES: ReadonlySet<string> = new Set([
  'ean13',
  'ean8',
  'upc_a',
  'gtin14',
  'jan',
]);
const ALLOWED_DB_CERT_TYPES: ReadonlySet<string> = new Set([
  'vn_attp_dksp',
  'vn_attp_self_decl',
  'vn_cbmp',
  'vn_cr_ict',
  'vn_energy_label',
  'vn_medical_device',
  'vn_import_permit',
  'co_cq',
  'gmp_haccp_iso',
  'other',
]);
const ZERO_PII_REASON_SET: ReadonlySet<string> = new Set<ZeroPiiRejectionReason>(
  ZERO_PII_REJECTION_REASONS
);

export interface OriginBackfillListingRecord extends OriginDryRunListingRecord {
  /** Optional `rate.products.cluster_id` alias for `master_product_id`. */
  readonly cluster_id?: string | null;
  /** Optional `rate.products.url` alias for `source_url`. */
  readonly url?: string | null;
  /** Optional `rate.master_products.name` alias for `title`. */
  readonly name?: string | null;
  /** Optional upstream extraction confidence in `[0, 1]` used for deduplication tie-breaking. */
  readonly confidence?: number | null;
  /** Optional source precedence tier (higher wins when deduplicating across multiple sources). */
  readonly source_priority?: number | null;
}

export interface ProductIdentifierBackfillRow extends ProductIdentifierDbInsertRow {
  readonly verified_at: null;
}

export type ProductCertificationBackfillRow = ProductCertificationDbInsertRow;

export interface OriginBackfillUpsertResult {
  readonly attempted: number;
  readonly inserted: number;
  readonly skippedDuplicates: number;
}

export interface OriginBackfillFetchOptions {
  readonly limit: number;
}

export interface OriginBackfillRepository {
  /** Read-only listing fetcher used when `--from-db` is selected. */
  readonly fetchListingRecords?: (
    options: OriginBackfillFetchOptions
  ) => Promise<readonly OriginBackfillListingRecord[]>;
  /**
   * Idempotently writes one chunk of validated `rate.product_identifiers` rows
   * using conflict target `(master_product_id, identifier_type, normalized_value)`.
   */
  readonly upsertIdentifiers: (
    rows: readonly ProductIdentifierBackfillRow[]
  ) => Promise<OriginBackfillUpsertResult>;
  /**
   * Idempotently writes one chunk of validated `rate.product_certifications` rows
   * respecting `uq_rate_product_certifications_anchor_type_num`.
   */
  readonly upsertCertifications: (
    rows: readonly ProductCertificationBackfillRow[]
  ) => Promise<OriginBackfillUpsertResult>;
}

export interface OriginBackfillPlanOptions {
  readonly limit?: number | null;
  readonly forbiddenPiiProbes?: readonly string[];
}

export interface OriginBackfillInputSummary {
  readonly total_records_received: number;
  readonly records_processed: number;
  readonly skipped_missing_or_invalid_master_id: number;
  readonly skipped_no_extractable_signals: number;
  readonly listings_with_identifiers: number;
  readonly listings_with_certifications: number;
}

export interface OriginBackfillDeduplicationSummary {
  readonly raw_identifier_candidates: number;
  readonly planned_identifier_rows: number;
  readonly duplicate_identifiers_merged: number;
  readonly origin_conflicts_nulled: number;
  readonly raw_certification_candidates: number;
  readonly planned_certification_rows: number;
  readonly duplicate_certifications_merged: number;
}

export interface OriginBackfillPlannedBreakdown {
  readonly identifiers_by_type: Readonly<Record<ExtractedIdentifierType, number>>;
  readonly certifications_by_db_type: Readonly<Record<DbProductCertificationType, number>>;
}

export interface OriginBackfillRejectionsSummary {
  readonly total: number;
  readonly zero_pii_total: number;
  readonly zero_pii_by_reason: Readonly<Record<ZeroPiiRejectionReason, number>>;
  readonly by_reason: Readonly<Record<OriginRejectionReason, number>>;
}

export interface OriginBackfillWritesSummary {
  readonly identifier_chunks_executed: number;
  readonly identifier_rows_attempted: number;
  readonly identifier_rows_inserted: number;
  readonly identifier_rows_skipped_duplicates: number;
  readonly certification_chunks_executed: number;
  readonly certification_rows_attempted: number;
  readonly certification_rows_inserted: number;
  readonly certification_rows_skipped_duplicates: number;
}

export interface OriginBackfillZeroPiiAudit {
  readonly passed: boolean;
  readonly checked_probe_count: number;
  readonly planned_payload_checked: boolean;
  readonly report_checked: boolean;
  readonly violation_count: number;
  readonly violation_categories: readonly string[];
}

export interface OriginBackfillPlan {
  readonly identifiers: readonly ProductIdentifierBackfillRow[];
  readonly certifications: readonly ProductCertificationBackfillRow[];
  readonly raw_pii_probes: readonly string[];
  readonly input_summary: OriginBackfillInputSummary;
  readonly deduplication: OriginBackfillDeduplicationSummary;
  readonly planned_breakdown: OriginBackfillPlannedBreakdown;
  readonly rejections: OriginBackfillRejectionsSummary;
  readonly unredacted_rejection_detected: boolean;
}

export interface OriginBackfillOptions {
  /** Explicit write opt-in (default `false`: strict dry-run with zero DB writes). */
  readonly apply?: boolean;
  /** Number of rows per upsert chunk (default 100, bounded 1..500). */
  readonly batchSize?: number;
  /** Optional upper bound on records processed from the input set. */
  readonly limit?: number | null;
  /** Human-readable label for input source in summary reports. */
  readonly inputSource?: string;
  /** Additional raw PII probe strings to assert absent from payloads and reports. */
  readonly forbiddenPiiProbes?: readonly string[];
  /** Repository used when `apply === true` (never called for writes during dry-run). */
  readonly repository?: OriginBackfillRepository;
}

export interface OriginBackfillReport {
  readonly mode: 'dry_run' | 'apply';
  readonly apply: boolean;
  readonly input_source: string;
  readonly batch_size: number;
  readonly limit: number | null;
  readonly input_summary: OriginBackfillInputSummary;
  readonly deduplication: OriginBackfillDeduplicationSummary;
  readonly planned_breakdown: OriginBackfillPlannedBreakdown;
  readonly rejections: OriginBackfillRejectionsSummary;
  readonly writes: OriginBackfillWritesSummary;
  readonly zero_pii_audit: OriginBackfillZeroPiiAudit;
}

export type OriginBackfillCliArgsResult =
  | {
      readonly ok: true;
      readonly help: boolean;
      readonly inputPath: string | null;
      readonly fromDb: boolean;
      readonly limit: number | null;
      readonly batchSize: number;
      readonly apply: boolean;
      readonly jsonOutPath: string | null;
      readonly compact: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface OriginBackfillCliDependencies {
  readonly readFileSync?: (filePath: string, encoding: BufferEncoding) => string;
  readonly statSync?: (filePath: string) => {
    isFile(): boolean;
    isDirectory(): boolean;
    size: number;
  };
  readonly writeFileSync?: (filePath: string, data: string, encoding: BufferEncoding) => void;
  readonly mkdirSync?: (dirPath: string, options: { recursive: boolean }) => void;
  readonly writeStdout?: (chunk: string) => void;
  readonly createRepository?: (options: {
    readonly apply: boolean;
  }) => Promise<OriginBackfillRepository>;
  readonly assertZeroPii?: typeof assertZeroPiiSerializedReport;
}

// ---------------------------------------------------------------------------
// Validation & sanitization helpers
// ---------------------------------------------------------------------------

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

function sanitizeLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || hasLoneSurrogate(trimmed)) {
    return fallback;
  }
  return trimmed.length > MAX_LABEL_LENGTH ? trimmed.slice(0, MAX_LABEL_LENGTH) : trimmed;
}

function normalizeOptionalUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_UUID_REGEX.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function parseBoundedPositiveInt(
  raw: unknown,
  label: string,
  min: number,
  max: number
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: string } {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || Object.is(raw, -0) || raw < min || raw > max) {
      return { ok: false, error: `${label} must be a safe integer between ${min} and ${max}` };
    }
    return { ok: true, value: raw };
  }
  if (typeof raw === 'string') {
    if (!isSafeString(raw, 16) || !UNSIGNED_INT_RE.test(raw)) {
      return { ok: false, error: `${label} must be a base-10 integer between ${min} and ${max}` };
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      return { ok: false, error: `${label} must be a safe integer between ${min} and ${max}` };
    }
    return { ok: true, value: parsed };
  }
  return { ok: false, error: `${label} must be a safe integer between ${min} and ${max}` };
}

function normalizeConfidence(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  if (raw <= 0) return 0;
  if (raw >= 1) return 1;
  return raw;
}

function normalizeSourcePriority(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.trunc(raw);
}

function buildZeroRecord<K extends string>(keys: readonly K[]): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of keys) {
    out[key] = 0;
  }
  return out;
}

/**
 * Validates and normalizes a `source_url` value against the `rate.product_identifiers`
 * CHECK constraint (`<= 1000` chars, `http(s)://`) while rejecting embedded credentials,
 * control characters, and lone surrogates. Returns `null` when invalid or absent.
 */
export function normalizeSafeSourceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SOURCE_URL_LENGTH ||
    CONTROL_CHAR_RE.test(trimmed) ||
    hasLoneSurrogate(trimmed)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  const normalized = parsed.toString();
  if (normalized.length > MAX_SOURCE_URL_LENGTH || !/^https?:\/\//i.test(normalized)) {
    return null;
  }
  return normalized;
}

function collectExtraRecordPiiProbes(
  records: readonly OriginBackfillListingRecord[],
  extraProbes: readonly string[] = []
): readonly string[] {
  const combined = new Set<string>(collectSensitivePiiProbes(records, extraProbes));
  for (const record of records) {
    if (!isPlainRecord(record) || hasForbiddenOwnKey(record)) continue;
    for (const field of [record.title, record.name, record.sku, record.source_url, record.url]) {
      if (typeof field !== 'string' || !field.trim()) continue;
      const bounded = field.length > 2048 ? field.slice(0, 2048) : field;
      RAW_EMAIL_IN_TEXT_RE.lastIndex = 0;
      let matchCount = 0;
      let match: RegExpExecArray | null;
      while ((match = RAW_EMAIL_IN_TEXT_RE.exec(bounded)) !== null) {
        matchCount += 1;
        if (matchCount > 32) break;
        if (match[1] && match[1].length >= 6 && match[1].length <= 128) {
          combined.add(match[1]);
        }
      }
    }
  }
  return [...combined].sort();
}

// ---------------------------------------------------------------------------
// Schema CHECK validation & Zero-PII payload gate
// ---------------------------------------------------------------------------

/**
 * Validates a planned `rate.product_identifiers` row against every SQL CHECK
 * constraint in migration `20270120100000_rate_product_identifiers_and_certifications.sql`.
 */
export function validateIdentifierBackfillRow(row: ProductIdentifierBackfillRow): void {
  if (!STRICT_UUID_REGEX.test(row.master_product_id)) {
    throw new Error('Planned product_identifiers row has invalid master_product_id UUID');
  }
  if (row.item_id !== null && !STRICT_UUID_REGEX.test(row.item_id)) {
    throw new Error('Planned product_identifiers row has invalid item_id UUID');
  }
  if (!ALLOWED_DB_IDENTIFIER_TYPES.has(row.identifier_type)) {
    throw new Error('Planned product_identifiers row has disallowed identifier_type');
  }
  const trimmedValue = row.identifier_value.trim();
  if (trimmedValue.length < 1 || trimmedValue.length > 128) {
    throw new Error('Planned product_identifiers row violates identifier_value length bounds');
  }
  const trimmedNormalized = row.normalized_value.trim();
  if (trimmedNormalized.length < 1 || trimmedNormalized.length > 128) {
    throw new Error('Planned product_identifiers row violates normalized_value length bounds');
  }
  if (
    NUMERIC_DB_IDENTIFIER_TYPES.has(row.identifier_type) &&
    !NUMERIC_GTIN_VALUE_RE.test(trimmedNormalized)
  ) {
    throw new Error('Planned product_identifiers GTIN row violates numeric normalized_value check');
  }
  if (row.market_code !== null) {
    const len = row.market_code.trim().length;
    if (len < 1 || len > 32) {
      throw new Error('Planned product_identifiers row violates market_code length bounds');
    }
  }
  if (row.gs1_prefix_country !== null) {
    const len = row.gs1_prefix_country.trim().length;
    if (len < 2 || len > 64) {
      throw new Error('Planned product_identifiers row violates gs1_prefix_country length bounds');
    }
  }
  if (row.country_of_origin !== null) {
    const len = row.country_of_origin.trim().length;
    if (len < 2 || len > 64) {
      throw new Error('Planned product_identifiers row violates country_of_origin length bounds');
    }
  }
  if (row.provenance !== DB_EXTRACTED_PROVENANCE) {
    throw new Error('Planned product_identifiers row must use open_catalog provenance');
  }
  if (row.verified_at !== null) {
    throw new Error('Planned product_identifiers row must keep verified_at null for crawler rows');
  }
  if (row.source_url !== null) {
    if (normalizeSafeSourceUrl(row.source_url) === null) {
      throw new Error('Planned product_identifiers row violates source_url safety constraints');
    }
  }
  if (
    RAW_EMAIL_TEST_RE.test(row.identifier_value) ||
    RAW_EMAIL_TEST_RE.test(row.normalized_value)
  ) {
    throw new Error('Zero-PII guard rejected email token in product_identifiers row');
  }
}

/**
 * Validates a planned `rate.product_certifications` row against every SQL CHECK
 * constraint in migration `20270120100000_rate_product_identifiers_and_certifications.sql`.
 */
export function validateCertificationBackfillRow(row: ProductCertificationBackfillRow): void {
  if (row.master_product_id === null && row.item_id === null) {
    throw new Error('Planned product_certifications row violates anchor check');
  }
  if (row.master_product_id !== null && !STRICT_UUID_REGEX.test(row.master_product_id)) {
    throw new Error('Planned product_certifications row has invalid master_product_id UUID');
  }
  if (row.item_id !== null && !STRICT_UUID_REGEX.test(row.item_id)) {
    throw new Error('Planned product_certifications row has invalid item_id UUID');
  }
  if (!ALLOWED_DB_CERT_TYPES.has(row.cert_type)) {
    throw new Error('Planned product_certifications row has disallowed cert_type');
  }
  const normalizedCert = row.cert_number.trim().toUpperCase();
  if (
    normalizedCert.length < 1 ||
    normalizedCert.length > 128 ||
    row.cert_number !== normalizedCert
  ) {
    throw new Error('Planned product_certifications row violates normalized cert_number check');
  }
  const trimmedAuthority = row.issuing_authority.trim();
  if (trimmedAuthority.length < 1 || trimmedAuthority.length > 200) {
    throw new Error('Planned product_certifications row violates issuing_authority length bounds');
  }
  if (row.verification_status !== DB_CERTIFICATION_VERIFICATION_STATUS) {
    throw new Error('Planned product_certifications row must use format_valid verification_status');
  }
  if (row.provenance !== DB_EXTRACTED_PROVENANCE) {
    throw new Error('Planned product_certifications row must use open_catalog provenance');
  }
  if (RAW_EMAIL_TEST_RE.test(row.cert_number) || RAW_EMAIL_TEST_RE.test(row.issuing_authority)) {
    throw new Error('Zero-PII guard rejected email token in product_certifications row');
  }
}

/**
 * Runs a fail-closed, probe-backed Zero-PII audit across planned upsert rows
 * before any database write is permitted. Never echoes raw PII in thrown errors.
 */
export function assertZeroPiiBackfillPayload(
  identifiers: readonly ProductIdentifierBackfillRow[],
  certifications: readonly ProductCertificationBackfillRow[],
  forbiddenProbes: readonly string[] = []
): ReturnType<typeof auditSerializedOutputForPii> {
  for (const row of identifiers) {
    validateIdentifierBackfillRow(row);
  }
  for (const row of certifications) {
    validateCertificationBackfillRow(row);
  }
  const serialized = JSON.stringify({ identifiers, certifications });
  return assertZeroPiiSerializedReport(serialized, forbiddenProbes);
}

// ---------------------------------------------------------------------------
// Deterministic deduplication across multiple listings of the same master
// ---------------------------------------------------------------------------

interface RankedIdentifierCandidate {
  readonly row: ProductIdentifierBackfillRow;
  readonly sourcePriority: number;
  readonly confidence: number;
  readonly completeness: number;
}

interface RankedCertificationCandidate {
  readonly row: ProductCertificationBackfillRow;
  readonly sourcePriority: number;
  readonly confidence: number;
  readonly hasConcreteAuthority: boolean;
}

function identifierCompleteness(row: ProductIdentifierBackfillRow): number {
  let score = 0;
  if (row.item_id !== null) score += 1;
  if (row.country_of_origin !== null) score += 1;
  if (row.gs1_prefix_country !== null) score += 1;
  if (row.market_code !== null) score += 1;
  if (row.source_url !== null) score += 1;
  return score;
}

function identifierConflictKey(row: ProductIdentifierBackfillRow): string {
  return `${row.master_product_id}\0${row.identifier_type}\0${row.normalized_value}`;
}

function certificationConflictKey(row: ProductCertificationBackfillRow): string {
  return [
    row.master_product_id ?? ZERO_UUID,
    row.item_id ?? ZERO_UUID,
    row.cert_type,
    row.cert_number.trim().toUpperCase(),
  ].join('\0');
}

function compareLex(a: string | null, b: string | null): number {
  const left = a ?? '';
  const right = b ?? '';
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Returns > 0 when `incoming` outranks `existing`, < 0 when `existing` outranks
 * `incoming`, and 0 when strength tiers are tied.
 */
function compareStrength(
  a: { readonly sourcePriority: number; readonly confidence: number },
  b: { readonly sourcePriority: number; readonly confidence: number }
): number {
  if (a.sourcePriority !== b.sourcePriority) {
    return a.sourcePriority > b.sourcePriority ? 1 : -1;
  }
  if (a.confidence !== b.confidence) {
    return a.confidence > b.confidence ? 1 : -1;
  }
  return 0;
}

function compareIdentifierCandidates(
  incoming: RankedIdentifierCandidate,
  existing: RankedIdentifierCandidate
): number {
  const strengthDiff = compareStrength(incoming, existing);
  if (strengthDiff !== 0) return strengthDiff;
  if (incoming.completeness !== existing.completeness) {
    return incoming.completeness > existing.completeness ? 1 : -1;
  }
  const urlDiff = compareLex(existing.row.source_url, incoming.row.source_url);
  if (urlDiff !== 0) return urlDiff;
  const itemDiff = compareLex(existing.row.item_id, incoming.row.item_id);
  if (itemDiff !== 0) return itemDiff;
  return compareLex(existing.row.identifier_value, incoming.row.identifier_value);
}

function mergeIdentifierCandidates(
  existing: RankedIdentifierCandidate,
  incoming: RankedIdentifierCandidate
): { readonly merged: RankedIdentifierCandidate; readonly originConflictNulled: boolean } {
  const strengthDiff = compareStrength(incoming, existing);
  const incomingWins = compareIdentifierCandidates(incoming, existing) > 0;
  const primary = incomingWins ? incoming : existing;
  const secondary = incomingWins ? existing : incoming;

  let countryOfOrigin = primary.row.country_of_origin ?? secondary.row.country_of_origin;
  let originConflictNulled = false;
  if (
    existing.row.country_of_origin !== null &&
    incoming.row.country_of_origin !== null &&
    existing.row.country_of_origin !== incoming.row.country_of_origin
  ) {
    if (strengthDiff === 0) {
      // Equal-strength sources disagree on manufacturing origin: fail closed to null.
      countryOfOrigin = null;
      originConflictNulled = true;
    } else {
      countryOfOrigin = primary.row.country_of_origin;
    }
  }

  let sourceUrl = primary.row.source_url ?? secondary.row.source_url;
  if (
    strengthDiff === 0 &&
    primary.row.source_url !== null &&
    secondary.row.source_url !== null &&
    primary.row.source_url !== secondary.row.source_url
  ) {
    // Keep lexicographically smallest URL on equal strength so merge is order-independent.
    sourceUrl =
      primary.row.source_url < secondary.row.source_url
        ? primary.row.source_url
        : secondary.row.source_url;
  }

  const mergedRow: ProductIdentifierBackfillRow = {
    master_product_id: primary.row.master_product_id,
    item_id: primary.row.item_id ?? secondary.row.item_id,
    identifier_type: primary.row.identifier_type,
    identifier_value: primary.row.identifier_value,
    normalized_value: primary.row.normalized_value,
    market_code: primary.row.market_code ?? secondary.row.market_code,
    gs1_prefix_country: primary.row.gs1_prefix_country ?? secondary.row.gs1_prefix_country,
    country_of_origin: countryOfOrigin,
    provenance: DB_EXTRACTED_PROVENANCE,
    source_url: sourceUrl,
    verified_at: null,
  };

  return {
    merged: {
      row: mergedRow,
      sourcePriority: primary.sourcePriority,
      confidence: primary.confidence,
      completeness: identifierCompleteness(mergedRow),
    },
    originConflictNulled,
  };
}

function compareCertificationCandidates(
  incoming: RankedCertificationCandidate,
  existing: RankedCertificationCandidate
): number {
  const strengthDiff = compareStrength(incoming, existing);
  if (strengthDiff !== 0) return strengthDiff;
  if (incoming.hasConcreteAuthority !== existing.hasConcreteAuthority) {
    return incoming.hasConcreteAuthority ? 1 : -1;
  }
  const authDiff = compareLex(existing.row.issuing_authority, incoming.row.issuing_authority);
  if (authDiff !== 0) return authDiff;
  return compareLex(existing.row.cert_number, incoming.row.cert_number);
}

function mergeCertificationCandidates(
  existing: RankedCertificationCandidate,
  incoming: RankedCertificationCandidate
): RankedCertificationCandidate {
  const incomingWins = compareCertificationCandidates(incoming, existing) > 0;
  const primary = incomingWins ? incoming : existing;
  const secondary = incomingWins ? existing : incoming;

  const issuingAuthority = primary.hasConcreteAuthority
    ? primary.row.issuing_authority
    : secondary.hasConcreteAuthority
      ? secondary.row.issuing_authority
      : primary.row.issuing_authority;

  const mergedRow: ProductCertificationBackfillRow = {
    master_product_id: primary.row.master_product_id,
    item_id: primary.row.item_id,
    cert_type: primary.row.cert_type,
    cert_number: primary.row.cert_number.trim().toUpperCase(),
    issuing_authority: issuingAuthority,
    verification_status: DB_CERTIFICATION_VERIFICATION_STATUS,
    provenance: DB_EXTRACTED_PROVENANCE,
  };

  return {
    row: mergedRow,
    sourcePriority: primary.sourcePriority,
    confidence: primary.confidence,
    hasConcreteAuthority: issuingAuthority !== UNKNOWN_ISSUING_AUTHORITY,
  };
}

/**
 * Splits an array into bounded chunks of size `batchSize`.
 */
export function chunkRows<T>(rows: readonly T[], batchSize: number): readonly (readonly T[])[] {
  const bound = parseBoundedPositiveInt(batchSize, 'batchSize', 1, MAX_ORIGIN_BACKFILL_BATCH_SIZE);
  if (!bound.ok) {
    throw new RangeError(bound.error);
  }
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += bound.value) {
    chunks.push(rows.slice(i, i + bound.value));
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// Pure deterministic backfill planner & runner
// ---------------------------------------------------------------------------

/**
 * Pure, deterministic planner that extracts origin signals from listing records,
 * maps them into schema-exact rows for `rate.product_identifiers` and
 * `rate.product_certifications`, deduplicates per database conflict key, and
 * validates every row against SQL CHECK constraints.
 */
export function planOriginBackfill(
  records: readonly OriginBackfillListingRecord[],
  options: OriginBackfillPlanOptions = {}
): OriginBackfillPlan {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array of OriginBackfillListingRecord');
  }
  if (records.length > MAX_ORIGIN_BACKFILL_RECORDS) {
    throw new RangeError(`records length exceeds maximum allowed (${MAX_ORIGIN_BACKFILL_RECORDS})`);
  }

  let effectiveLimit: number | null = null;
  if (options.limit !== undefined && options.limit !== null) {
    const parsedLimit = parseBoundedPositiveInt(
      options.limit,
      'limit',
      1,
      MAX_ORIGIN_BACKFILL_RECORDS
    );
    if (!parsedLimit.ok) {
      throw new RangeError(parsedLimit.error);
    }
    effectiveLimit = parsedLimit.value;
  }

  const slicedRecords = effectiveLimit !== null ? records.slice(0, effectiveLimit) : records;
  const rawPiiProbes = collectExtraRecordPiiProbes(slicedRecords, options.forbiddenPiiProbes ?? []);

  const identifierMap = new Map<string, RankedIdentifierCandidate>();
  const certificationMap = new Map<string, RankedCertificationCandidate>();
  const originConflictKeys = new Set<string>();

  const zeroPiiByReason = buildZeroRecord(ZERO_PII_REJECTION_REASONS);
  const rejectionByReason = buildZeroRecord(ALL_ORIGIN_REJECTION_REASONS);

  let recordsProcessed = 0;
  let skippedMissingMasterId = 0;
  let skippedNoSignals = 0;
  let listingsWithIdentifiers = 0;
  let listingsWithCertifications = 0;
  let rawIdentifierCandidates = 0;
  let duplicateIdentifiersMerged = 0;
  let rawCertificationCandidates = 0;
  let duplicateCertificationsMerged = 0;
  let totalRejections = 0;
  let totalZeroPiiRejections = 0;
  let unredactedRejectionDetected = false;

  for (let i = 0; i < slicedRecords.length; i += 1) {
    const rawRecord = slicedRecords[i];
    if (!isPlainRecord(rawRecord) || hasForbiddenOwnKey(rawRecord)) {
      throw new TypeError(`Invalid listing record at index ${i}: expected a plain object`);
    }
    const record = rawRecord as OriginBackfillListingRecord;
    const masterProductId = normalizeOptionalUuid(record.master_product_id ?? record.cluster_id);
    if (masterProductId === null) {
      skippedMissingMasterId += 1;
      continue;
    }

    recordsProcessed += 1;
    const itemId = normalizeOptionalUuid(record.item_id);
    const sourceUrl = normalizeSafeSourceUrl(record.source_url ?? record.url);
    const sourcePriority = normalizeSourcePriority(record.source_priority);
    const confidence = normalizeConfidence(record.confidence);

    const extracted = extractProductOrigin({
      title: record.title ?? record.name ?? null,
      description: record.description ?? null,
      sku: record.sku ?? null,
      gtin: record.gtin ?? null,
      barcode: record.barcode ?? null,
      ean: record.ean ?? null,
      upc: record.upc ?? null,
      mpn: record.mpn ?? null,
      attributes: record.attributes ?? null,
      specifications: record.specifications ?? null,
    });

    for (const rej of extracted.rejected) {
      totalRejections += 1;
      rejectionByReason[rej.reason] += 1;
      if (ZERO_PII_REASON_SET.has(rej.reason)) {
        totalZeroPiiRejections += 1;
        zeroPiiByReason[rej.reason as ZeroPiiRejectionReason] += 1;
      }
      if (
        UNREDACTED_HINT_DIGITS_RE.test(rej.redacted_hint) ||
        (ZERO_PII_REASON_SET.has(rej.reason) && UNREDACTED_HINT_DIGITS_RE.test(rej.field))
      ) {
        unredactedRejectionDetected = true;
      }
    }

    if (extracted.identifiers.length === 0 && extracted.certifications.length === 0) {
      skippedNoSignals += 1;
      continue;
    }
    if (extracted.identifiers.length > 0) {
      listingsWithIdentifiers += 1;
    }
    if (extracted.certifications.length > 0) {
      listingsWithCertifications += 1;
    }

    for (const identifier of extracted.identifiers) {
      rawIdentifierCandidates += 1;
      const baseRow = mapExtractedIdentifierToDbRow(identifier, {
        master_product_id: masterProductId,
        item_id: itemId,
        country_of_origin: extracted.country_of_origin,
        source_url: sourceUrl,
      });
      const row: ProductIdentifierBackfillRow = {
        ...baseRow,
        verified_at: null,
      };
      const candidate: RankedIdentifierCandidate = {
        row,
        sourcePriority,
        confidence,
        completeness: identifierCompleteness(row),
      };
      const key = identifierConflictKey(row);
      const existing = identifierMap.get(key);
      if (!existing) {
        identifierMap.set(key, candidate);
      } else {
        duplicateIdentifiersMerged += 1;
        const { merged, originConflictNulled } = mergeIdentifierCandidates(existing, candidate);
        if (originConflictNulled) {
          originConflictKeys.add(key);
        } else if (merged.row.country_of_origin !== null) {
          originConflictKeys.delete(key);
        }
        identifierMap.set(key, merged);
      }
    }

    for (const cert of extracted.certifications) {
      rawCertificationCandidates += 1;
      const baseRow = mapExtractedCertificationToDbRow(cert, {
        master_product_id: masterProductId,
        item_id: itemId,
      });
      const normalizedCertRow: ProductCertificationBackfillRow = {
        ...baseRow,
        cert_number: baseRow.cert_number.trim().toUpperCase(),
      };
      const candidate: RankedCertificationCandidate = {
        row: normalizedCertRow,
        sourcePriority,
        confidence,
        hasConcreteAuthority: normalizedCertRow.issuing_authority !== UNKNOWN_ISSUING_AUTHORITY,
      };
      const key = certificationConflictKey(normalizedCertRow);
      const existing = certificationMap.get(key);
      if (!existing) {
        certificationMap.set(key, candidate);
      } else {
        duplicateCertificationsMerged += 1;
        certificationMap.set(key, mergeCertificationCandidates(existing, candidate));
      }
    }
  }

  const plannedIdentifiers = [...identifierMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, entry]) => entry.row);
  const plannedCertifications = [...certificationMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, entry]) => entry.row);

  const identifiersByType = buildZeroRecord(EXTRACTED_IDENTIFIER_TYPES);
  for (const row of plannedIdentifiers) {
    validateIdentifierBackfillRow(row);
    identifiersByType[row.identifier_type] += 1;
  }

  const certificationsByDbType = buildZeroRecord(ALL_DB_CERTIFICATION_TYPES);
  for (const row of plannedCertifications) {
    validateCertificationBackfillRow(row);
    certificationsByDbType[row.cert_type] += 1;
  }

  return {
    identifiers: plannedIdentifiers,
    certifications: plannedCertifications,
    raw_pii_probes: rawPiiProbes,
    input_summary: {
      total_records_received: records.length,
      records_processed: recordsProcessed,
      skipped_missing_or_invalid_master_id: skippedMissingMasterId,
      skipped_no_extractable_signals: skippedNoSignals,
      listings_with_identifiers: listingsWithIdentifiers,
      listings_with_certifications: listingsWithCertifications,
    },
    deduplication: {
      raw_identifier_candidates: rawIdentifierCandidates,
      planned_identifier_rows: plannedIdentifiers.length,
      duplicate_identifiers_merged: duplicateIdentifiersMerged,
      origin_conflicts_nulled: originConflictKeys.size,
      raw_certification_candidates: rawCertificationCandidates,
      planned_certification_rows: plannedCertifications.length,
      duplicate_certifications_merged: duplicateCertificationsMerged,
    },
    planned_breakdown: {
      identifiers_by_type: identifiersByType,
      certifications_by_db_type: certificationsByDbType,
    },
    rejections: {
      total: totalRejections,
      zero_pii_total: totalZeroPiiRejections,
      zero_pii_by_reason: zeroPiiByReason,
      by_reason: rejectionByReason,
    },
    unredacted_rejection_detected: unredactedRejectionDetected,
  };
}

/**
 * Executes the Phase 2.5 origin backfill pipeline in dry-run (default) or
 * `--apply` mode. Always runs probe-backed Zero-PII assertions over planned
 * upsert batches before any database write and over the final summary report.
 */
export async function runOriginBackfill(
  records: readonly OriginBackfillListingRecord[],
  options: OriginBackfillOptions = {}
): Promise<OriginBackfillReport> {
  const apply = options.apply === true;
  const inputSource = sanitizeLabel(options.inputSource, 'in_memory');

  const rawBatchSize = options.batchSize ?? DEFAULT_ORIGIN_BACKFILL_BATCH_SIZE;
  const batchBound = parseBoundedPositiveInt(
    rawBatchSize,
    'batchSize',
    1,
    MAX_ORIGIN_BACKFILL_BATCH_SIZE
  );
  if (!batchBound.ok) {
    throw new RangeError(batchBound.error);
  }
  const batchSize = batchBound.value;

  let limit: number | null = null;
  if (options.limit !== undefined && options.limit !== null) {
    const limitBound = parseBoundedPositiveInt(
      options.limit,
      'limit',
      1,
      MAX_ORIGIN_BACKFILL_RECORDS
    );
    if (!limitBound.ok) {
      throw new RangeError(limitBound.error);
    }
    limit = limitBound.value;
  }

  if (apply && !options.repository) {
    throw new Error('OriginBackfillRepository is required when apply=true');
  }

  const plan = planOriginBackfill(records, {
    limit,
    forbiddenPiiProbes: options.forbiddenPiiProbes,
  });

  if (plan.unredacted_rejection_detected) {
    throw new Error('Zero-PII audit failed (1 violation(s): unredacted_rejection_hint)');
  }

  // Fail closed BEFORE any database write if planned upsert payloads trip Zero-PII audit.
  const payloadAudit = assertZeroPiiBackfillPayload(
    plan.identifiers,
    plan.certifications,
    plan.raw_pii_probes
  );

  let identifierChunksExecuted = 0;
  let identifierRowsAttempted = 0;
  let identifierRowsInserted = 0;
  let identifierRowsSkippedDuplicates = 0;

  let certificationChunksExecuted = 0;
  let certificationRowsAttempted = 0;
  let certificationRowsInserted = 0;
  let certificationRowsSkippedDuplicates = 0;

  if (apply) {
    const repo = options.repository!;
    const identifierChunks = chunkRows(plan.identifiers, batchSize);
    for (const chunk of identifierChunks) {
      const res = await repo.upsertIdentifiers(chunk);
      identifierChunksExecuted += 1;
      identifierRowsAttempted += res.attempted;
      identifierRowsInserted += res.inserted;
      identifierRowsSkippedDuplicates += res.skippedDuplicates;
    }

    const certificationChunks = chunkRows(plan.certifications, batchSize);
    for (const chunk of certificationChunks) {
      const res = await repo.upsertCertifications(chunk);
      certificationChunksExecuted += 1;
      certificationRowsAttempted += res.attempted;
      certificationRowsInserted += res.inserted;
      certificationRowsSkippedDuplicates += res.skippedDuplicates;
    }
  }

  const reportWithoutFinalAudit: Omit<OriginBackfillReport, 'zero_pii_audit'> = {
    mode: apply ? 'apply' : 'dry_run',
    apply,
    input_source: inputSource,
    batch_size: batchSize,
    limit,
    input_summary: plan.input_summary,
    deduplication: plan.deduplication,
    planned_breakdown: plan.planned_breakdown,
    rejections: plan.rejections,
    writes: {
      identifier_chunks_executed: identifierChunksExecuted,
      identifier_rows_attempted: identifierRowsAttempted,
      identifier_rows_inserted: identifierRowsInserted,
      identifier_rows_skipped_duplicates: identifierRowsSkippedDuplicates,
      certification_chunks_executed: certificationChunksExecuted,
      certification_rows_attempted: certificationRowsAttempted,
      certification_rows_inserted: certificationRowsInserted,
      certification_rows_skipped_duplicates: certificationRowsSkippedDuplicates,
    },
  };

  const reportAudit = assertZeroPiiSerializedReport(
    JSON.stringify(reportWithoutFinalAudit),
    plan.raw_pii_probes
  );

  return {
    ...reportWithoutFinalAudit,
    zero_pii_audit: {
      passed: payloadAudit.passed && reportAudit.passed,
      checked_probe_count: Math.max(
        payloadAudit.checked_probe_count,
        reportAudit.checked_probe_count
      ),
      planned_payload_checked: true,
      report_checked: true,
      violation_count: payloadAudit.violation_count + reportAudit.violation_count,
      violation_categories: [
        ...new Set([...payloadAudit.violation_categories, ...reportAudit.violation_categories]),
      ].sort(),
    },
  };
}

// ---------------------------------------------------------------------------
// Concrete Supabase `rate` schema repository adapter
// ---------------------------------------------------------------------------

interface SupabaseProductRow {
  readonly id?: unknown;
  readonly cluster_id?: unknown;
  readonly item_id?: unknown;
  readonly title?: unknown;
  readonly description?: unknown;
  readonly attributes?: unknown;
  readonly url?: unknown;
}

interface SupabaseMasterProductRow {
  readonly id?: unknown;
  readonly item_id?: unknown;
  readonly name?: unknown;
  readonly description?: unknown;
  readonly specifications?: unknown;
}

function readSupabaseErrorMessage(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error.slice(0, 300);
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string') return msg.slice(0, 300);
  }
  return 'unknown Supabase error';
}

function isObjectWithFunction(value: unknown, method: string): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>)[method] === 'function'
  );
}

/**
 * Creates an `OriginBackfillRepository` backed by Supabase `schema('rate')`.
 * Accepts either a root `SupabaseClient` (auto-scoped to `rate`) or an already
 * `rate`-scoped `RateSupabaseClient`.
 */
export function createSupabaseOriginBackfillRepository(
  client: SupabaseClient | RateSupabaseClient
): OriginBackfillRepository {
  if (!client || typeof client !== 'object') {
    throw new Error('createSupabaseOriginBackfillRepository requires a valid SupabaseClient');
  }
  const rateClient: RateSupabaseClient = isObjectWithFunction(client, 'schema')
    ? scopeSupabaseToRate(client as SupabaseClient)
    : (client as RateSupabaseClient);

  if (!isObjectWithFunction(rateClient, 'from')) {
    throw new Error('Rate Supabase client must expose a .from() method');
  }

  return {
    async fetchListingRecords(
      options: OriginBackfillFetchOptions
    ): Promise<readonly OriginBackfillListingRecord[]> {
      const bound = parseBoundedPositiveInt(options.limit, 'limit', 1, MAX_ORIGIN_BACKFILL_RECORDS);
      if (!bound.ok) {
        throw new RangeError(bound.error);
      }
      const limit = bound.value;

      const productRows: SupabaseProductRow[] = [];
      let lastProductId: string | null = null;
      const seenProductCursors = new Set<string>();

      while (productRows.length < limit) {
        const remaining = limit - productRows.length;
        const pageSize = Math.min(DB_FETCH_PAGE_SIZE, remaining);
        let query = rateClient
          .from('products')
          .select('id, cluster_id, item_id, title, description, attributes, url')
          .not('cluster_id', 'is', null);
        if (lastProductId !== null) {
          query = query.gt('id', lastProductId);
        }
        const { data, error } = await query.order('id').limit(pageSize);
        if (error) {
          throw new Error(
            `Failed to read rate.products for origin backfill: ${readSupabaseErrorMessage(error)}`
          );
        }
        const page = Array.isArray(data) ? (data as SupabaseProductRow[]) : [];
        if (page.length === 0) break;

        for (const row of page) {
          productRows.push(row);
          if (productRows.length >= limit) break;
        }
        const tailId = page[page.length - 1]?.id;
        if (typeof tailId !== 'string' || !tailId.trim()) break;
        if (seenProductCursors.has(tailId)) {
          throw new Error('rate.products keyset pagination cursor did not advance');
        }
        seenProductCursors.add(tailId);
        lastProductId = tailId;
        if (page.length < pageSize) break;
      }

      const masterIdsNeeded = new Set<string>();
      for (const row of productRows) {
        const masterId = normalizeOptionalUuid(row.cluster_id);
        if (masterId) masterIdsNeeded.add(masterId);
      }

      const masterById = new Map<string, SupabaseMasterProductRow>();
      const neededList = [...masterIdsNeeded].sort();
      for (let i = 0; i < neededList.length; i += DB_MASTER_IN_CHUNK_SIZE) {
        const idChunk = neededList.slice(i, i + DB_MASTER_IN_CHUNK_SIZE);
        const { data, error } = await rateClient
          .from('master_products')
          .select('id, item_id, name, description, specifications')
          .in('id', idChunk);
        if (error) {
          throw new Error(
            `Failed to read rate.master_products for origin backfill: ${readSupabaseErrorMessage(error)}`
          );
        }
        const rows = Array.isArray(data) ? (data as SupabaseMasterProductRow[]) : [];
        for (const master of rows) {
          const masterId = normalizeOptionalUuid(master.id);
          if (masterId) masterById.set(masterId, master);
        }
      }

      const records: OriginBackfillListingRecord[] = [];
      for (const row of productRows) {
        const masterId = normalizeOptionalUuid(row.cluster_id);
        if (!masterId) continue;
        const master = masterById.get(masterId);
        records.push({
          id: typeof row.id === 'string' ? row.id : undefined,
          master_product_id: masterId,
          item_id: normalizeOptionalUuid(row.item_id) ?? normalizeOptionalUuid(master?.item_id),
          title: typeof row.title === 'string' ? row.title : null,
          description: typeof row.description === 'string' ? row.description : null,
          attributes:
            Array.isArray(row.attributes) || isPlainRecord(row.attributes)
              ? (row.attributes as OriginBackfillListingRecord['attributes'])
              : null,
          specifications: isPlainRecord(master?.specifications)
            ? (master.specifications as Readonly<Record<string, unknown>>)
            : null,
          source_url: normalizeSafeSourceUrl(row.url),
          source_priority: 1,
        });
      }

      // If rate.products had fewer than `limit` linked rows, top up from rate.master_products
      // so catalogs with master-level specs/descriptions are still covered within `--limit`.
      if (records.length < limit) {
        let lastMasterId: string | null = null;
        const seenMasterCursors = new Set<string>();
        while (records.length < limit) {
          const remaining = limit - records.length;
          const pageSize = Math.min(DB_FETCH_PAGE_SIZE, remaining);
          let query = rateClient
            .from('master_products')
            .select('id, item_id, name, description, specifications');
          if (lastMasterId !== null) {
            query = query.gt('id', lastMasterId);
          }
          const { data, error } = await query.order('id').limit(pageSize);
          if (error) {
            throw new Error(
              `Failed to page rate.master_products for origin backfill: ${readSupabaseErrorMessage(error)}`
            );
          }
          const page = Array.isArray(data) ? (data as SupabaseMasterProductRow[]) : [];
          if (page.length === 0) break;

          for (const master of page) {
            if (records.length >= limit) break;
            const masterId = normalizeOptionalUuid(master.id);
            if (!masterId || masterIdsNeeded.has(masterId)) continue;
            masterIdsNeeded.add(masterId);
            records.push({
              id: masterId,
              master_product_id: masterId,
              item_id: normalizeOptionalUuid(master.item_id),
              title: typeof master.name === 'string' ? master.name : null,
              description: typeof master.description === 'string' ? master.description : null,
              specifications: isPlainRecord(master.specifications)
                ? (master.specifications as Readonly<Record<string, unknown>>)
                : null,
              source_url: null,
              source_priority: 2,
            });
          }

          const tailId = page[page.length - 1]?.id;
          if (typeof tailId !== 'string' || !tailId.trim()) break;
          if (seenMasterCursors.has(tailId)) {
            throw new Error('rate.master_products keyset pagination cursor did not advance');
          }
          seenMasterCursors.add(tailId);
          lastMasterId = tailId;
          if (page.length < pageSize) break;
        }
      }

      return records;
    },

    async upsertIdentifiers(
      rows: readonly ProductIdentifierBackfillRow[]
    ): Promise<OriginBackfillUpsertResult> {
      if (rows.length === 0) {
        return { attempted: 0, inserted: 0, skippedDuplicates: 0 };
      }
      const { data, error } = await rateClient
        .from('product_identifiers')
        .upsert([...rows], {
          onConflict: PRODUCT_IDENTIFIERS_CONFLICT_TARGET,
          ignoreDuplicates: true,
        })
        .select('id');
      if (error) {
        throw new Error(
          `Failed to upsert rate.product_identifiers chunk (${rows.length} row(s)): ${readSupabaseErrorMessage(error)}`
        );
      }
      const inserted = Array.isArray(data) ? data.length : rows.length;
      return {
        attempted: rows.length,
        inserted,
        skippedDuplicates: Math.max(0, rows.length - inserted),
      };
    },

    async upsertCertifications(
      rows: readonly ProductCertificationBackfillRow[]
    ): Promise<OriginBackfillUpsertResult> {
      if (rows.length === 0) {
        return { attempted: 0, inserted: 0, skippedDuplicates: 0 };
      }
      // `uq_rate_product_certifications_anchor_type_num` is an expression unique index
      // on (COALESCE(master_product_id, zero_uuid), COALESCE(item_id, zero_uuid),
      // cert_type, upper(trim(cert_number))). Using `ignoreDuplicates: true` without
      // `onConflict` emits `ON CONFLICT DO NOTHING`, which enforces the expression
      // unique index without raising PostgreSQL 42P10 and never downgrades existing
      // authority_matched or brand_attested certifications.
      const { data, error } = await rateClient
        .from('product_certifications')
        .upsert([...rows], {
          ignoreDuplicates: true,
        })
        .select('id');
      if (error) {
        throw new Error(
          `Failed to upsert rate.product_certifications chunk (${rows.length} row(s)): ${readSupabaseErrorMessage(error)}`
        );
      }
      const inserted = Array.isArray(data) ? data.length : rows.length;
      return {
        attempted: rows.length,
        inserted,
        skippedDuplicates: Math.max(0, rows.length - inserted),
      };
    },
  };
}

async function createDefaultSupabaseRepository(options: {
  readonly apply: boolean;
}): Promise<OriginBackfillRepository> {
  const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const secretKey = (
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    ''
  ).trim();
  const readOnlyKey = (
    secretKey ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ''
  ).trim();
  const key = options.apply ? secretKey : readOnlyKey;
  if (!rawUrl.trim() || !key) {
    throw new Error(
      options.apply
        ? 'Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment (required for --apply)'
        : 'Missing SUPABASE_URL or Supabase key in environment (required for --from-db)'
    );
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const { createClient } = await import('@supabase/supabase-js');
  const client = createClient(url, key, { auth: { persistSession: false } });
  return createSupabaseOriginBackfillRepository(client);
}

// ---------------------------------------------------------------------------
// CLI argument parsing & execution
// ---------------------------------------------------------------------------

/**
 * Parses and validates CLI arguments for `origin:backfill`.
 * Dry-run is the default; `--apply` requires an explicit `--input` or `--from-db`.
 */
export function parseOriginBackfillCliArgs(argv: readonly string[]): OriginBackfillCliArgsResult {
  if (!Array.isArray(argv) || argv.length > MAX_CLI_ARGS) {
    return { ok: false, error: `CLI arguments must be an array of at most ${MAX_CLI_ARGS} items` };
  }

  let help = false;
  let inputPath: string | null = null;
  let fromDb = false;
  let limit: number | null = null;
  let batchSize = DEFAULT_ORIGIN_BACKFILL_BATCH_SIZE;
  let apply = false;
  let jsonOutPath: string | null = null;
  let compact = false;

  let seenInput = false;
  let seenFromDb = false;
  let seenLimit = false;
  let seenBatchSize = false;
  let seenApply = false;
  let seenJsonOut = false;

  const readFlagValue = (
    arg: string,
    flagName: string,
    index: number
  ):
    | { readonly ok: true; readonly value: string; readonly nextIndex: number }
    | { readonly ok: false; readonly error: string } => {
    if (arg === flagName) {
      if (index + 1 >= argv.length) {
        return { ok: false, error: `${flagName} requires a value` };
      }
      const nextVal = argv[index + 1];
      if (!isSafeString(nextVal, MAX_PATH_LENGTH)) {
        return { ok: false, error: `${flagName} value is invalid` };
      }
      return { ok: true, value: nextVal, nextIndex: index + 1 };
    }
    const inlineVal = arg.slice(flagName.length + 1);
    if (!isSafeString(inlineVal, MAX_PATH_LENGTH)) {
      return { ok: false, error: `${flagName}= requires a non-empty value` };
    }
    return { ok: true, value: inlineVal, nextIndex: index };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!isSafeString(arg, MAX_PATH_LENGTH)) {
      return {
        ok: false,
        error: `Invalid CLI argument at index ${i}: expected non-empty string without control chars`,
      };
    }

    if (arg === '--' && i === 0) {
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--from-db') {
      if (seenFromDb) return { ok: false, error: '--from-db must not be repeated' };
      seenFromDb = true;
      fromDb = true;
      continue;
    }
    if (arg === '--apply') {
      if (seenApply) return { ok: false, error: '--apply must not be repeated' };
      seenApply = true;
      apply = true;
      continue;
    }
    if (arg === '--compact') {
      compact = true;
      continue;
    }
    if (arg === '--input' || arg.startsWith('--input=')) {
      if (seenInput) return { ok: false, error: '--input must not be repeated' };
      const parsed = readFlagValue(arg, '--input', i);
      if (!parsed.ok) return parsed;
      seenInput = true;
      inputPath = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--json-out' || arg.startsWith('--json-out=')) {
      if (seenJsonOut) return { ok: false, error: '--json-out must not be repeated' };
      const parsed = readFlagValue(arg, '--json-out', i);
      if (!parsed.ok) return parsed;
      seenJsonOut = true;
      jsonOutPath = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--limit' || arg.startsWith('--limit=')) {
      if (seenLimit) return { ok: false, error: '--limit must not be repeated' };
      const parsed = readFlagValue(arg, '--limit', i);
      if (!parsed.ok) return parsed;
      const bound = parseBoundedPositiveInt(
        parsed.value,
        '--limit',
        1,
        MAX_ORIGIN_BACKFILL_RECORDS
      );
      if (!bound.ok) return bound;
      seenLimit = true;
      limit = bound.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--batch-size' || arg.startsWith('--batch-size=')) {
      if (seenBatchSize) return { ok: false, error: '--batch-size must not be repeated' };
      const parsed = readFlagValue(arg, '--batch-size', i);
      if (!parsed.ok) return parsed;
      const bound = parseBoundedPositiveInt(
        parsed.value,
        '--batch-size',
        1,
        MAX_ORIGIN_BACKFILL_BATCH_SIZE
      );
      if (!bound.ok) return bound;
      seenBatchSize = true;
      batchSize = bound.value;
      i = parsed.nextIndex;
      continue;
    }

    return { ok: false, error: `Unknown CLI argument: ${arg.slice(0, 64)}` };
  }

  if (!help) {
    if (inputPath !== null && fromDb) {
      return { ok: false, error: '--input and --from-db cannot be combined' };
    }
    if (apply && inputPath === null && !fromDb) {
      return {
        ok: false,
        error:
          '--apply requires an explicit --input <path> or --from-db source (refusing to apply built-in fixtures)',
      };
    }
  }

  return {
    ok: true,
    help,
    inputPath,
    fromDb,
    limit,
    batchSize,
    apply,
    jsonOutPath,
    compact,
  };
}

const CLI_HELP_TEXT = [
  'Usage: origin:backfill [options]',
  '',
  'Dry-run-by-default idempotent Phase 2.5 backfill writer for',
  'rate.product_identifiers and rate.product_certifications (Zero-PII enforced).',
  '',
  'Options:',
  '  --input <path>      Read product listing records from a JSON snapshot/fixture file',
  '  --from-db           Read listings from rate.products / rate.master_products (read-only)',
  `  --limit <n>         Cap number of records processed (1..${MAX_ORIGIN_BACKFILL_RECORDS}, default ${DEFAULT_ORIGIN_BACKFILL_DB_LIMIT} for --from-db)`,
  `  --batch-size <n>    Rows per upsert chunk (1..${MAX_ORIGIN_BACKFILL_BATCH_SIZE}, default ${DEFAULT_ORIGIN_BACKFILL_BATCH_SIZE})`,
  '  --apply             Explicit opt-in to perform chunked database upserts (default: dry-run)',
  '  --json-out <path>   Write the Zero-PII-audited summary JSON report to a file',
  '  --compact           Emit single-line JSON on stdout',
  '  -h, --help          Show this help text',
  '',
].join('\n');

/**
 * Executes the `origin:backfill` CLI with injectable filesystem/repository dependencies.
 * Dry-run by default: zero writes unless `--apply` is passed.
 */
export async function runOriginBackfillCli(
  argv: readonly string[],
  deps: OriginBackfillCliDependencies = {}
): Promise<OriginBackfillReport | null> {
  const writeStdout = deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
  const readFile =
    deps.readFileSync ??
    ((filePath: string, encoding: BufferEncoding) => fs.readFileSync(filePath, encoding));
  const statFile = deps.statSync ?? ((filePath: string) => fs.statSync(filePath));
  const writeFile =
    deps.writeFileSync ??
    ((filePath: string, data: string, encoding: BufferEncoding) =>
      fs.writeFileSync(filePath, data, encoding));
  const makeDir =
    deps.mkdirSync ??
    ((dirPath: string, options: { recursive: boolean }) => fs.mkdirSync(dirPath, options));
  const createRepository = deps.createRepository ?? createDefaultSupabaseRepository;
  const assertZeroPii = deps.assertZeroPii ?? assertZeroPiiSerializedReport;

  const parsed = parseOriginBackfillCliArgs(argv);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }

  if (parsed.help) {
    writeStdout(CLI_HELP_TEXT);
    return null;
  }

  let repository: OriginBackfillRepository | undefined;
  let records: readonly OriginBackfillListingRecord[];
  let inputSource: string;

  if (parsed.fromDb) {
    repository = await createRepository({ apply: parsed.apply });
    if (!repository.fetchListingRecords) {
      throw new Error('Configured OriginBackfillRepository does not support --from-db reads');
    }
    const dbLimit = parsed.limit ?? DEFAULT_ORIGIN_BACKFILL_DB_LIMIT;
    records = await repository.fetchListingRecords({ limit: dbLimit });
    inputSource = 'supabase:rate';
  } else if (parsed.inputPath !== null) {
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
    records = parseDryRunFixturesJson(rawJson) as readonly OriginBackfillListingRecord[];
    inputSource = `file:${path.basename(resolvedPath)}`;
    if (parsed.apply) {
      repository = await createRepository({ apply: true });
    }
  } else {
    records = BUILTIN_ORIGIN_DRY_RUN_FIXTURES;
    inputSource = 'builtin_fixtures';
  }

  const effectiveLimit =
    parsed.fromDb && parsed.limit === null ? DEFAULT_ORIGIN_BACKFILL_DB_LIMIT : parsed.limit;

  const report = await runOriginBackfill(records, {
    apply: parsed.apply,
    batchSize: parsed.batchSize,
    limit: effectiveLimit,
    inputSource,
    repository,
  });

  const slicedForProbes = effectiveLimit !== null ? records.slice(0, effectiveLimit) : records;
  const rawPiiProbes = collectExtraRecordPiiProbes(slicedForProbes);
  const serialized = parsed.compact ? JSON.stringify(report) : JSON.stringify(report, null, 2);
  assertZeroPii(serialized, rawPiiProbes);

  if (parsed.jsonOutPath !== null) {
    const resolvedOut = path.resolve(parsed.jsonOutPath);
    let existingIsDir = false;
    try {
      existingIsDir = statFile(resolvedOut).isDirectory();
    } catch {
      existingIsDir = false;
    }
    if (existingIsDir) {
      throw new Error(`--json-out target is a directory: ${path.basename(resolvedOut)}`);
    }
    makeDir(path.dirname(resolvedOut), { recursive: true });
    writeFile(resolvedOut, `${serialized}\n`, 'utf8');
  }

  writeStdout(`${serialized}\n`);
  return report;
}

/**
 * Returns true only when this module was invoked directly as the CLI entrypoint
 * (never when imported as a library or via `@repo/crawlers`).
 */
export function isOriginBackfillDirectExecution(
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

if (isOriginBackfillDirectExecution()) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void runOriginBackfillCli(process.argv.slice(2)).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`origin:backfill failed: ${message}\n`);
    process.exitCode = 1;
  });
}
