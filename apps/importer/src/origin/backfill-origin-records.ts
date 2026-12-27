/**
 * Phase 2.5 dry-run-by-default, idempotent backfill writer and CLI for
 * `rate.product_identifiers`, `rate.product_certifications`, and
 * `rate.product_origin_profiles` (DOS/Rate#4375, DOS/Rate#4418,
 * schema migrations `20270120100000_rate_product_identifiers_and_certifications.sql`
 * deployed via DOS/DOS.Me#2995 and `20270120570000_rate_product_origin_profiles.sql`
 * paired with DOS/DOS.Me#3059).
 *
 * Safety, privacy, and idempotency invariants:
 * - Dry-run by default (`apply = false`): zero database mutations unless `--apply`
 *   is explicitly passed AND an explicit `--input` or `--from-db` source is selected.
 * - Schema-exact mapping: every planned row is validated against the SQL CHECK
 *   constraints of `rate.product_identifiers`, `rate.product_certifications`, and
 *   `rate.product_origin_profiles` before any batch write is attempted.
 * - Non-downgrading idempotent writes:
 *   - `rate.product_identifiers` uses conflict target
 *     `(master_product_id, identifier_type, normalized_value)` with
 *     `ignoreDuplicates: true` (`ON CONFLICT (...) DO NOTHING`) so re-runs are
 *     idempotent and higher-trust rows (`brand_official`, `regulatory_registry`,
 *     `authorized_distributor`, `community_verified`) are never overwritten.
 *   - `rate.product_origin_profiles` uses conflict target `master_product_id`
 *     with `ignoreDuplicates: true` (`ON CONFLICT (master_product_id) DO NOTHING`)
 *     so re-runs are idempotent and existing verified/official records are never
 *     downgraded. Surfaces a clear diagnostic error on `PGRST205`/`42P01` when
 *     `--apply` runs before `DOS/DOS.Me#3059` is deployed.
 *   - `rate.product_certifications` has an expression unique index
 *     `uq_rate_product_certifications_anchor_type_num` on
 *     `(COALESCE(master_product_id, zero_uuid), COALESCE(item_id, zero_uuid),
 *     cert_type, upper(trim(cert_number)))` that PostgREST cannot target via
 *     `onConflict`. The repository therefore pre-queries existing anchor rows,
 *     filters out already-present keys, performs a bulk `.insert()`, and falls
 *     back to row-by-row `.insert()` on PostgreSQL `23505` concurrent-write
 *     races while never overwriting existing `authority_matched` or
 *     `brand_attested` rows.
 *   - Before writing any chunk that references non-null `item_id` values, the
 *     repository verifies those IDs exist in `rate.items` and clears dangling
 *     `item_id` values to `null` so a single stale FK never aborts a chunk.
 * - Strict Zero-PII enforcement: rejects IMEI, IMEISV, personal device serials,
 *   12-digit CCCD / personal MST (Circular 86/2024), 10+3 branch MST, phone/hotline
 *   numbers, and email addresses (including inside `source_url`). Runs a
 *   probe-backed Zero-PII assertion over BOTH the planned upsert batches (before
 *   any write) and the serialized summary report (including partial-failure reports).
 * - Safe on import: CLI execution runs ONLY when this file is invoked directly.
 *
 * Usage:
 *   pnpm --filter @repo/crawlers origin:backfill
 *   pnpm --filter @repo/crawlers origin:backfill -- --input path/to/listings.json
 *   pnpm --filter @repo/crawlers origin:backfill -- --input path/to/listings.json --json-out /tmp/report.json
 *   pnpm --filter @repo/crawlers origin:backfill -- --from-db --limit 500 --batch-size 100
 *   pnpm --filter @repo/crawlers origin:backfill -- --from-db --after-product-id <uuid> --limit 500 --apply
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import { STRICT_UUID_REGEX, resolveBackfillSupabaseTarget } from '../shopee/paging.js';
import type { RateSupabaseClient } from '../shopee/types.js';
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
  resolveMasterOriginConsensus,
  type DbProductCertificationType,
  type ExtractedIdentifierType,
  type MasterOriginConsensus,
  type MasterOriginSignal,
  type OriginRejectionReason,
  type ProductCertificationDbInsertRow,
  type ProductIdentifierDbInsertRow,
} from './product-origin-extractor.js';

export const PRODUCT_IDENTIFIERS_CONFLICT_TARGET =
  'master_product_id,identifier_type,normalized_value' as const;

export const PRODUCT_ORIGIN_PROFILES_CONFLICT_TARGET = 'master_product_id' as const;

export const PRODUCT_ORIGIN_PROFILE_STATUSES = ['resolved', 'conflicted', 'unknown'] as const;

export type ProductOriginProfileStatus = (typeof PRODUCT_ORIGIN_PROFILE_STATUSES)[number];

export const DEFAULT_ORIGIN_BACKFILL_BATCH_SIZE = 100;
export const MAX_ORIGIN_BACKFILL_BATCH_SIZE = 500;
export const DEFAULT_ORIGIN_BACKFILL_DB_LIMIT = 1000;
export const MAX_ORIGIN_BACKFILL_RECORDS = 100_000;
export const DEFAULT_ORIGIN_BACKFILL_MAX_KEYSET_PAGES = 500;
export const MAX_ORIGIN_BACKFILL_KEYSET_PAGES = 10_000;

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const PRODUCT_LISTING_SOURCE_PRIORITY = 1;
const MASTER_SPEC_SOURCE_PRIORITY = 2;
const UNKNOWN_ISSUING_AUTHORITY = 'unknown (crawler_extracted)';
const MAX_INPUT_FILE_BYTES = 20 * 1024 * 1024;
const MAX_CLI_ARGS = 64;
const MAX_PATH_LENGTH = 4096;
const MAX_LABEL_LENGTH = 128;
const MAX_SOURCE_URL_LENGTH = 1000;
const PG_INT4_MAX = 2_147_483_647;
const DB_FETCH_PAGE_SIZE = 500;
const DB_MASTER_IN_CHUNK_SIZE = 200;
const DB_PRECHECK_IN_CHUNK_SIZE = 100;
const MAX_EXTRA_PII_PROBES = 20_000;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]+/g;
const NON_ASCII_WHITESPACE_RE = /[^\S ]/;
const NON_ASCII_WHITESPACE_GLOBAL_RE = /[^\S ]+/g;
const ANY_WHITESPACE_RE = /\s/;
const ASCII_SPACE_CODE = 0x20;
const UNSIGNED_INT_RE = /^[0-9]+$/;
const NUMERIC_GTIN_VALUE_RE = /^[0-9]{8,14}$/;
const ISO2_COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const ALLOWED_ORIGIN_PROFILE_STATUSES: ReadonlySet<string> = new Set(
  PRODUCT_ORIGIN_PROFILE_STATUSES
);
const UNREDACTED_HINT_DIGITS_RE = /\d{8,}/;
const REDACT_DIGIT_RUN_RE = /\d{8,}/g;
const REDACT_URL_CREDENTIALS_RE = /(https?:\/\/)([^/\s@]+)@/gi;
const RAW_EMAIL_IN_TEXT_RE =
  /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24})(?![A-Za-z0-9.-])/g;
const RAW_EMAIL_TEST_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}(?![A-Za-z0-9.-])/;
const KNOWN_CLI_FLAGS: ReadonlySet<string> = new Set([
  '--help',
  '-h',
  '--from-db',
  '--apply',
  '--compact',
  '--input',
  '--json-out',
  '--limit',
  '--batch-size',
  '--after-product-id',
  '--after-master-id',
]);
const KNOWN_CLI_FLAG_PREFIXES: readonly string[] = [
  '--input=',
  '--json-out=',
  '--limit=',
  '--batch-size=',
  '--after-product-id=',
  '--after-master-id=',
];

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
  /**
   * Optional `rate.master_products.entity_type` (`product`, `service`, `place`,
   * `organization`). Non-physical entity types are excluded from
   * `rate.product_origin_profiles` planning; omitted/`null`/`product` are treated
   * as physical products.
   */
  readonly entity_type?: string | null;
  /** Optional upstream extraction confidence in `[0, 1]` used for deduplication tie-breaking. */
  readonly confidence?: number | null;
  /** Optional source precedence tier (higher wins when deduplicating across multiple sources). */
  readonly source_priority?: number | null;
}

export interface ProductIdentifierBackfillRow extends ProductIdentifierDbInsertRow {
  readonly verified_at: null;
}

export type ProductCertificationBackfillRow = ProductCertificationDbInsertRow;

export interface ProductOriginProfileBackfillRow {
  readonly master_product_id: string;
  readonly country_of_origin: string | null;
  readonly origin_status: ProductOriginProfileStatus;
  readonly conflicting_countries: readonly string[] | null;
  readonly provenance: typeof DB_EXTRACTED_PROVENANCE;
  readonly source_url: string | null;
  readonly source_listing_count: number;
  readonly verified_at: null;
}

export type OriginBackfillRejectionReason = OriginRejectionReason | 'cross_master_gtin_conflict';

export const ALL_BACKFILL_REJECTION_REASONS: readonly OriginBackfillRejectionReason[] = [
  ...ALL_ORIGIN_REJECTION_REASONS,
  'cross_master_gtin_conflict',
] as const;

export interface OriginBackfillUpsertResult {
  readonly attempted: number;
  readonly inserted: number;
  readonly skippedDuplicates: number;
  readonly skippedOrphaned?: number;
  readonly skippedCrossMasterConflicts?: number;
}

export interface OriginBackfillFetchOptions {
  readonly limit: number;
  /** Optional keyset resume cursor (`rate.products.id > afterProductId`). */
  readonly afterProductId?: string | null;
  /** Optional keyset resume cursor (`rate.master_products.id > afterMasterId`). */
  readonly afterMasterId?: string | null;
}

export interface OriginBackfillFetchResult {
  readonly records: readonly OriginBackfillListingRecord[];
  readonly nextAfterProductId: string | null;
  readonly nextAfterMasterId: string | null;
  readonly productsExhausted: boolean;
  readonly mastersExhausted: boolean;
  readonly skippedOrphanedProducts: number;
}

export interface OriginBackfillRepository {
  /** Read-only listing fetcher used when `--from-db` is selected. */
  readonly fetchListingRecords?: (
    options: OriginBackfillFetchOptions
  ) => Promise<OriginBackfillFetchResult>;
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
  /**
   * Idempotently writes one chunk of validated `rate.product_origin_profiles` rows
   * using conflict target `master_product_id` (`ignoreDuplicates: true`).
   */
  readonly upsertOriginProfiles: (
    rows: readonly ProductOriginProfileBackfillRow[]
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
  readonly listings_with_origin: number;
}

export interface OriginBackfillDeduplicationSummary {
  readonly raw_identifier_candidates: number;
  readonly planned_identifier_rows: number;
  readonly duplicate_identifiers_merged: number;
  readonly cross_master_gtin_conflicts_dropped: number;
  readonly origin_conflicts_nulled: number;
  readonly master_origin_consensus_resolved: number;
  readonly raw_certification_candidates: number;
  readonly planned_certification_rows: number;
  readonly duplicate_certifications_merged: number;
  readonly planned_origin_profile_rows: number;
}

export interface OriginBackfillMasterConsensusSummary {
  readonly masters_evaluated: number;
  readonly masters_resolved: number;
  readonly masters_conflicted: number;
  readonly masters_missing: number;
  readonly planned_identifiers_with_origin: number;
  readonly by_country: Readonly<Record<string, number>>;
}

export interface OriginBackfillPlannedBreakdown {
  readonly identifiers_by_type: Readonly<Record<ExtractedIdentifierType, number>>;
  readonly certifications_by_db_type: Readonly<Record<DbProductCertificationType, number>>;
  readonly origin_profiles_by_status: Readonly<Record<ProductOriginProfileStatus, number>>;
}

export interface OriginBackfillRejectionsSummary {
  readonly total: number;
  readonly zero_pii_total: number;
  readonly zero_pii_by_reason: Readonly<Record<ZeroPiiRejectionReason, number>>;
  readonly by_reason: Readonly<Record<OriginBackfillRejectionReason, number>>;
}

export interface OriginBackfillWritesSummary {
  readonly identifier_chunks_executed: number;
  readonly identifier_rows_attempted: number;
  readonly identifier_rows_inserted: number;
  readonly identifier_rows_skipped_duplicates: number;
  readonly identifier_rows_skipped_orphaned: number;
  readonly identifier_rows_skipped_cross_master_conflicts: number;
  readonly certification_chunks_executed: number;
  readonly certification_rows_attempted: number;
  readonly certification_rows_inserted: number;
  readonly certification_rows_skipped_duplicates: number;
  readonly certification_rows_skipped_orphaned: number;
  readonly origin_profile_chunks_executed: number;
  readonly origin_profile_rows_attempted: number;
  readonly origin_profile_rows_inserted: number;
  readonly origin_profile_rows_skipped_duplicates: number;
  readonly origin_profile_rows_skipped_orphaned: number;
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
  readonly origin_profiles: readonly ProductOriginProfileBackfillRow[];
  readonly raw_pii_probes: readonly string[];
  readonly input_summary: OriginBackfillInputSummary;
  readonly deduplication: OriginBackfillDeduplicationSummary;
  readonly master_origin_consensus: OriginBackfillMasterConsensusSummary;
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
  /**
   * When true, `limit` is recorded in summary metadata (e.g. `--from-db` scan cap)
   * without slicing `records` inside `planOriginBackfill`, preserving complete
   * hydrated master clusters returned by `fetchListingRecords`.
   */
  readonly skipPlanLimitSlice?: boolean;
  /** Optional keyset cursor recorded in summary reports (`rate.products.id`). */
  readonly afterProductId?: string | null;
  /** Optional keyset cursor recorded in summary reports (`rate.master_products.id`). */
  readonly afterMasterId?: string | null;
  /** Next keyset cursor returned by `--from-db` scan (`rate.products.id`). */
  readonly nextAfterProductId?: string | null;
  /** Next keyset cursor returned by `--from-db` top-up scan (`rate.master_products.id`). */
  readonly nextAfterMasterId?: string | null;
  /** Whether the `--from-db` scan reached the end of `rate.products`. */
  readonly productsExhausted?: boolean | null;
  /** Whether the `--from-db` top-up scan reached the end of `rate.master_products`. */
  readonly mastersExhausted?: boolean | null;
  /** Human-readable label for input source in summary reports. */
  readonly inputSource?: string;
  /** Additional raw PII probe strings to assert absent from payloads and reports. */
  readonly forbiddenPiiProbes?: readonly string[];
  /** Repository used when `apply === true` (never called for writes during dry-run). */
  readonly repository?: OriginBackfillRepository;
}

export interface OriginBackfillCursorsSummary {
  readonly after_product_id: string | null;
  readonly after_master_id: string | null;
  readonly next_after_product_id: string | null;
  readonly next_after_master_id: string | null;
  readonly products_exhausted: boolean | null;
  readonly masters_exhausted: boolean | null;
}

export interface OriginBackfillFailureDetail {
  readonly table: 'product_identifiers' | 'product_certifications' | 'product_origin_profiles';
  readonly chunk_index: number;
  readonly chunk_size: number;
  readonly message: string;
}

export interface OriginBackfillReport {
  readonly status: 'ok' | 'partial_failure';
  readonly mode: 'dry_run' | 'apply';
  readonly apply: boolean;
  readonly input_source: string;
  readonly batch_size: number;
  readonly limit: number | null;
  readonly cursors: OriginBackfillCursorsSummary;
  readonly input_summary: OriginBackfillInputSummary;
  readonly deduplication: OriginBackfillDeduplicationSummary;
  readonly master_origin_consensus: OriginBackfillMasterConsensusSummary;
  readonly planned_breakdown: OriginBackfillPlannedBreakdown;
  readonly rejections: OriginBackfillRejectionsSummary;
  readonly writes: OriginBackfillWritesSummary;
  readonly failure: OriginBackfillFailureDetail | null;
  readonly zero_pii_audit: OriginBackfillZeroPiiAudit;
}

/**
 * Minimal pre-redacted partial-failure report emitted when even the redacted
 * full report trips the final Zero-PII audit after `--apply` chunks have
 * already committed (DOS/Rate#4385). Drops `deduplication`, `planned_breakdown`,
 * and `rejections` details while always preserving committed write counts and
 * safe resume cursors.
 *
 * Programmatic callers must still check `zero_pii_audit.passed` before logging
 * or emitting this report externally (matching `emitAuditedReport` in the CLI).
 */
export interface OriginBackfillRedactedPartialReport {
  readonly status: 'partial_failure';
  readonly mode: 'dry_run' | 'apply';
  readonly apply: boolean;
  readonly input_source: 'redacted';
  readonly batch_size: number;
  readonly limit: number | null;
  readonly cursors: OriginBackfillCursorsSummary;
  readonly input_summary: OriginBackfillInputSummary;
  readonly writes: OriginBackfillWritesSummary;
  readonly failure: OriginBackfillFailureDetail;
  readonly redacted_fallback: true;
  readonly zero_pii_audit: OriginBackfillZeroPiiAudit;
}

export type OriginBackfillPartialReport =
  OriginBackfillReport | OriginBackfillRedactedPartialReport;

/**
 * Thrown when an `--apply` write chunk fails mid-run after zero or more earlier
 * chunks have already committed. Carries a Zero-PII-audited `partialReport` so
 * callers and CLI operators have exact visibility into committed vs. failed work.
 */
export class OriginBackfillExecutionError extends Error {
  readonly partialReport: OriginBackfillPartialReport;

  constructor(message: string, partialReport: OriginBackfillPartialReport) {
    super(message);
    this.name = 'OriginBackfillExecutionError';
    this.partialReport = partialReport;
  }
}

export type OriginBackfillCliArgsResult =
  | {
      readonly ok: true;
      readonly help: boolean;
      readonly inputPath: string | null;
      readonly fromDb: boolean;
      readonly limit: number | null;
      readonly batchSize: number;
      readonly afterProductId: string | null;
      readonly afterMasterId: string | null;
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

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsPromise(value: unknown): value is Promise<unknown> {
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function hasOwnProtoKeyViaReflect(value: object): boolean | typeof OWN_PROP_THREW {
  try {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      if (keys[i] === '__proto__') return true;
    }
    return false;
  } catch {
    return OWN_PROP_THREW;
  }
}

function hasOwnProtoKeyStrict(value: object): boolean | typeof OWN_PROP_THREW {
  const viaReflect = hasOwnProtoKeyViaReflect(value);
  if (viaReflect !== false) return viaReflect;
  try {
    return Object.hasOwn(value, '__proto__');
  } catch {
    return OWN_PROP_THREW;
  }
}

function isPlainAccessibleRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  return hasOwnProtoKeyStrict(value) === false;
}

function isAccessibleErrorObject(value: unknown): value is Record<string, unknown> | Error {
  if (isPlainAccessibleRecord(value)) return true;
  if (!safeIsError(value)) return false;
  return hasOwnProtoKeyStrict(value) === false;
}

function isProcessEnvOrPlainRecord(
  value: unknown
): value is Readonly<Record<string, string | undefined>> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  if (typeof process !== 'undefined' && value === process.env) {
    return true;
  }
  return isPlainAccessibleRecord(value);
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

function isNonPhysicalEntityType(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 && normalized !== 'product';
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

/**
 * Returns true when an origin signal came from a product listing record
 * (`source_priority: 1` from `rate.products` or omitted/`0` in snapshot rows)
 * rather than a master-level specification row (`source_priority >= 2`).
 */
function isListingOriginSignal(signal: { readonly sourcePriority: number }): boolean {
  return signal.sourcePriority < MASTER_SPEC_SOURCE_PRIORITY;
}

/**
 * Slices `records` using `limit` as the seed record budget, then expands to
 * include all remaining records belonging to any `master_product_id` (or
 * `cluster_id`) present in that prefix so multi-listing master clusters are
 * never split mid-way under `--input` + `--limit`.
 */
function sliceRecordsAtMasterClusterBoundary(
  records: readonly OriginBackfillListingRecord[],
  limit: number
): readonly OriginBackfillListingRecord[] {
  if (limit >= records.length) {
    return records;
  }

  const includedMasterIds = new Set<string>();
  const sliced: OriginBackfillListingRecord[] = [];

  for (let i = 0; i < limit; i += 1) {
    const rawRecord = records[i]!;
    sliced.push(rawRecord);
    if (isPlainRecord(rawRecord) && !hasForbiddenOwnKey(rawRecord)) {
      const masterId = normalizeOptionalUuid(rawRecord.master_product_id ?? rawRecord.cluster_id);
      if (masterId !== null) {
        includedMasterIds.add(masterId);
      }
    }
  }

  if (includedMasterIds.size === 0) {
    return sliced;
  }

  for (let i = limit; i < records.length; i += 1) {
    const rawRecord = records[i]!;
    if (!isPlainRecord(rawRecord) || hasForbiddenOwnKey(rawRecord)) {
      continue;
    }
    const masterId = normalizeOptionalUuid(rawRecord.master_product_id ?? rawRecord.cluster_id);
    if (masterId !== null && includedMasterIds.has(masterId)) {
      sliced.push(rawRecord);
    }
  }

  return sliced;
}

function buildZeroRecord<K extends string>(keys: readonly K[]): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of keys) {
    out[key] = 0;
  }
  return out;
}

function safeDecodeUrlComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Validates and normalizes a `source_url` value against the `rate.product_identifiers`
 * CHECK constraint (`<= 1000` chars, `http(s)://`) while rejecting embedded credentials,
 * raw or percent-encoded email addresses, control characters, and lone surrogates.
 * Returns `null` when invalid or absent.
 */
export function normalizeSafeSourceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SOURCE_URL_LENGTH ||
    CONTROL_CHAR_RE.test(trimmed) ||
    hasLoneSurrogate(trimmed) ||
    RAW_EMAIL_TEST_RE.test(trimmed)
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
  if (
    normalized.length > MAX_SOURCE_URL_LENGTH ||
    !/^https?:\/\//i.test(normalized) ||
    RAW_EMAIL_TEST_RE.test(normalized)
  ) {
    return null;
  }
  const decodedCandidates = [
    safeDecodeUrlComponent(normalized),
    safeDecodeUrlComponent(parsed.pathname),
    safeDecodeUrlComponent(parsed.search),
    safeDecodeUrlComponent(parsed.hash),
  ];
  for (const candidate of decodedCandidates) {
    if (
      CONTROL_CHAR_RE.test(candidate) ||
      hasLoneSurrogate(candidate) ||
      RAW_EMAIL_TEST_RE.test(candidate)
    ) {
      return null;
    }
  }
  return normalized;
}

function collectExtraRecordPiiProbes(
  records: readonly OriginBackfillListingRecord[],
  extraProbes: readonly string[] = []
): readonly string[] {
  const combined = new Set<string>(collectSensitivePiiProbes(records, extraProbes));
  outer: for (const record of records) {
    if (combined.size >= MAX_EXTRA_PII_PROBES) break;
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
          if (combined.size >= MAX_EXTRA_PII_PROBES) break outer;
        }
      }
    }
  }
  return [...combined].sort();
}

function assertTrimmedSafeText(value: string, minLen: number, maxLen: number, label: string): void {
  const trimmed = value.trim();
  if (
    value !== trimmed ||
    trimmed.length < minLen ||
    trimmed.length > maxLen ||
    CONTROL_CHAR_RE.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error(`Planned row violates ${label} safety/length bounds`);
  }
}

/**
 * Trims strictly leading and trailing ASCII space (`U+0020`) characters in O(n)
 * time, matching PostgreSQL single-argument `trim()`.
 */
function trimAsciiSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === ASCII_SPACE_CODE) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === ASCII_SPACE_CODE) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * Normalizes a planned `cert_number` before deduplication and DB write:
 * replaces all non-ASCII whitespace (NBSP, tabs, ideographic spaces, BOM)
 * with ASCII space (`U+0020`), trims strictly leading/trailing ASCII spaces
 * (matching PostgreSQL `trim(cert_number)`), and uppercases.
 */
export function normalizeCertNumberForBackfill(raw: string): string {
  return trimAsciiSpaces(raw.replace(NON_ASCII_WHITESPACE_GLOBAL_RE, ' ')).toUpperCase();
}

/**
 * Computes the exact key evaluated by PostgreSQL's unique index expression
 * `upper(trim(cert_number))` (`uq_rate_product_certifications_anchor_type_num`),
 * where single-argument PostgreSQL `trim()` strips strictly ASCII space (`U+0020`).
 */
export function pgTrimUpperCertNumber(raw: string): string {
  return trimAsciiSpaces(raw).toUpperCase();
}

function canonicalizeGtin14(normalizedValue: string): string {
  return normalizedValue.padStart(14, '0');
}

function expandEquivalentGtinNormalizedValues(normalizedValue: string): readonly string[] {
  if (!NUMERIC_GTIN_VALUE_RE.test(normalizedValue)) {
    return [normalizedValue];
  }
  const gtin14 = canonicalizeGtin14(normalizedValue);
  const values = new Set<string>([normalizedValue, gtin14]);
  if (gtin14.startsWith('0')) {
    values.add(gtin14.slice(1));
  }
  if (gtin14.startsWith('00')) {
    values.add(gtin14.slice(2));
  }
  if (gtin14.startsWith('000000')) {
    values.add(gtin14.slice(6));
  }
  return [...values];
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
  assertTrimmedSafeText(row.identifier_value, 1, 128, 'identifier_value');
  assertTrimmedSafeText(row.normalized_value, 1, 128, 'normalized_value');
  if (
    NUMERIC_DB_IDENTIFIER_TYPES.has(row.identifier_type) &&
    !NUMERIC_GTIN_VALUE_RE.test(row.normalized_value)
  ) {
    throw new Error('Planned product_identifiers GTIN row violates numeric normalized_value check');
  }
  if (row.market_code !== null) {
    assertTrimmedSafeText(row.market_code, 1, 32, 'market_code');
  }
  if (row.gs1_prefix_country !== null) {
    assertTrimmedSafeText(row.gs1_prefix_country, 2, 64, 'gs1_prefix_country');
  }
  if (row.country_of_origin !== null) {
    assertTrimmedSafeText(row.country_of_origin, 2, 64, 'country_of_origin');
  }
  if (row.provenance !== DB_EXTRACTED_PROVENANCE) {
    throw new Error('Planned product_identifiers row must use open_catalog provenance');
  }
  if (row.verified_at !== null) {
    throw new Error('Planned product_identifiers row must keep verified_at null for crawler rows');
  }
  if (row.source_url !== null) {
    if (normalizeSafeSourceUrl(row.source_url) === null || RAW_EMAIL_TEST_RE.test(row.source_url)) {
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
  const normalizedCert = pgTrimUpperCertNumber(row.cert_number);
  if (
    normalizedCert.length < 1 ||
    normalizedCert.length > 128 ||
    row.cert_number !== normalizedCert ||
    NON_ASCII_WHITESPACE_RE.test(row.cert_number) ||
    CONTROL_CHAR_RE.test(row.cert_number) ||
    hasLoneSurrogate(row.cert_number)
  ) {
    throw new Error('Planned product_certifications row violates normalized cert_number check');
  }
  assertTrimmedSafeText(row.issuing_authority, 1, 200, 'issuing_authority');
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
 * Validates a planned `rate.product_origin_profiles` row against every SQL CHECK
 * constraint and trigger invariant in migration
 * `20270120570000_rate_product_origin_profiles.sql` (DOS/DOS.Me#3059).
 */
export function validateOriginProfileBackfillRow(row: ProductOriginProfileBackfillRow): void {
  if (!STRICT_UUID_REGEX.test(row.master_product_id)) {
    throw new Error('Planned product_origin_profiles row has invalid master_product_id UUID');
  }
  if (!ALLOWED_ORIGIN_PROFILE_STATUSES.has(row.origin_status)) {
    throw new Error('Planned product_origin_profiles row has disallowed origin_status');
  }
  if (row.origin_status === 'resolved') {
    if (
      typeof row.country_of_origin !== 'string' ||
      !ISO2_COUNTRY_CODE_RE.test(row.country_of_origin)
    ) {
      throw new Error(
        'Planned product_origin_profiles resolved row requires an uppercase ISO-2 country_of_origin'
      );
    }
  } else if (row.country_of_origin !== null) {
    throw new Error(
      'Planned product_origin_profiles non-resolved row must keep country_of_origin null'
    );
  }
  if (row.origin_status === 'conflicted') {
    if (!Array.isArray(row.conflicting_countries) || row.conflicting_countries.length < 2) {
      throw new Error(
        'Planned product_origin_profiles conflicted row requires at least 2 conflicting_countries'
      );
    }
    let prev: string | null = null;
    for (const code of row.conflicting_countries) {
      if (typeof code !== 'string' || !ISO2_COUNTRY_CODE_RE.test(code)) {
        throw new Error(
          'Planned product_origin_profiles conflicting_countries must contain only uppercase ISO-2 codes'
        );
      }
      if (prev !== null && prev >= code) {
        throw new Error(
          'Planned product_origin_profiles conflicting_countries must be strictly sorted and unique'
        );
      }
      prev = code;
    }
  } else if (row.conflicting_countries !== null) {
    throw new Error(
      'Planned product_origin_profiles non-conflicted row must keep conflicting_countries null'
    );
  }
  if (row.provenance !== DB_EXTRACTED_PROVENANCE) {
    throw new Error('Planned product_origin_profiles row must use open_catalog provenance');
  }
  if (
    typeof row.source_listing_count !== 'number' ||
    !Number.isSafeInteger(row.source_listing_count) ||
    Object.is(row.source_listing_count, -0) ||
    row.source_listing_count < 0 ||
    row.source_listing_count > PG_INT4_MAX
  ) {
    throw new Error(
      'Planned product_origin_profiles row requires a non-negative 32-bit integer source_listing_count'
    );
  }
  if (row.verified_at !== null) {
    throw new Error(
      'Planned product_origin_profiles row must keep verified_at null for crawler rows'
    );
  }
  if (row.source_url !== null) {
    if (normalizeSafeSourceUrl(row.source_url) === null || RAW_EMAIL_TEST_RE.test(row.source_url)) {
      throw new Error('Planned product_origin_profiles row violates source_url safety constraints');
    }
  }
}

/**
 * Runs a fail-closed, probe-backed Zero-PII audit across planned upsert rows
 * before any database write is permitted. Never echoes raw PII in thrown errors.
 */
export function assertZeroPiiBackfillPayload(
  identifiers: readonly ProductIdentifierBackfillRow[],
  certifications: readonly ProductCertificationBackfillRow[],
  forbiddenProbes: readonly string[] = [],
  originProfiles: readonly ProductOriginProfileBackfillRow[] = []
): ReturnType<typeof auditSerializedOutputForPii> {
  for (const row of identifiers) {
    validateIdentifierBackfillRow(row);
  }
  for (const row of certifications) {
    validateCertificationBackfillRow(row);
  }
  for (const row of originProfiles) {
    validateOriginProfileBackfillRow(row);
  }
  const serialized = JSON.stringify({
    identifiers,
    certifications,
    origin_profiles: originProfiles,
  });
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
    pgTrimUpperCertNumber(row.cert_number),
  ].join('\0');
}

function certificationMasterDedupKey(row: ProductCertificationBackfillRow): string {
  if (row.master_product_id !== null) {
    return [row.master_product_id, row.cert_type, pgTrimUpperCertNumber(row.cert_number)].join(
      '\0'
    );
  }
  return certificationConflictKey(row);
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

/**
 * Comparator for sorting candidates descending by rank (best candidate first).
 */
function compareIdentifierCandidatesDesc(
  a: RankedIdentifierCandidate,
  b: RankedIdentifierCandidate
): number {
  const strengthDiff = compareStrength(b, a);
  if (strengthDiff !== 0) return strengthDiff;
  if (a.completeness !== b.completeness) {
    return b.completeness - a.completeness;
  }
  const urlDiff = compareLex(a.row.source_url, b.row.source_url);
  if (urlDiff !== 0) return urlDiff;
  const itemDiff = compareLex(a.row.item_id, b.row.item_id);
  if (itemDiff !== 0) return itemDiff;
  const valDiff = compareLex(a.row.identifier_value, b.row.identifier_value);
  if (valDiff !== 0) return valDiff;
  const originDiff = compareLex(a.row.country_of_origin, b.row.country_of_origin);
  if (originDiff !== 0) return originDiff;
  const marketDiff = compareLex(a.row.market_code, b.row.market_code);
  if (marketDiff !== 0) return marketDiff;
  return compareLex(a.row.gs1_prefix_country, b.row.gs1_prefix_country);
}

/**
 * Picks the deterministic non-null field value from the highest `(sourcePriority, confidence)`
 * tier that provides a non-null value. When multiple distinct non-null values exist within
 * that winning tier, selects the lexicographically smallest value so reduction is 100%
 * permutation-invariant across any number of listings.
 */
function pickBestTierNonNullValue<
  T extends { readonly sourcePriority: number; readonly confidence: number },
>(candidates: readonly T[], getter: (candidate: T) => string | null): string | null {
  let bestTier: { readonly sourcePriority: number; readonly confidence: number } | null = null;
  let bestValue: string | null = null;

  for (const candidate of candidates) {
    const val = getter(candidate);
    if (val === null) continue;
    if (bestTier === null) {
      bestTier = candidate;
      bestValue = val;
      continue;
    }
    const tierDiff = compareStrength(candidate, bestTier);
    if (tierDiff > 0) {
      bestTier = candidate;
      bestValue = val;
    } else if (tierDiff === 0 && bestValue !== null && val < bestValue) {
      bestValue = val;
    }
  }
  return bestValue;
}

/**
 * Permutation-invariant bucket reduction for `rate.product_identifiers`.
 * Evaluates the full multiset of candidates sharing one conflict key in a single
 * pass so `country_of_origin` conflicts in the winning strength tier always fail
 * closed to `null` (never resurrected by a third listing) and field selection is
 * strictly independent of input ordering.
 */
function reduceIdentifierBucket(
  bucket: readonly RankedIdentifierCandidate[],
  masterConsensus?: MasterOriginConsensus
): {
  readonly row: ProductIdentifierBackfillRow;
  readonly originConflictNulled: boolean;
  readonly masterConsensusApplied: boolean;
} {
  const sorted = [...bucket].sort(compareIdentifierCandidatesDesc);
  const primary = sorted[0]!;

  // Find the highest (sourcePriority, confidence) tier that provides a non-null country_of_origin.
  let bestOriginTier: { readonly sourcePriority: number; readonly confidence: number } | null =
    null;
  const bestTierOrigins = new Set<string>();
  for (const candidate of sorted) {
    const origin = candidate.row.country_of_origin;
    if (origin === null) continue;
    if (bestOriginTier === null) {
      bestOriginTier = candidate;
      bestTierOrigins.add(origin);
      continue;
    }
    const tierDiff = compareStrength(candidate, bestOriginTier);
    if (tierDiff > 0) {
      bestOriginTier = candidate;
      bestTierOrigins.clear();
      bestTierOrigins.add(origin);
    } else if (tierDiff === 0) {
      bestTierOrigins.add(origin);
    }
  }

  let countryOfOrigin: string | null = null;
  let originConflictNulled = false;
  let masterConsensusApplied = false;

  if (bestTierOrigins.size === 1) {
    countryOfOrigin = [...bestTierOrigins][0]!;
  } else if (bestTierOrigins.size > 1) {
    // Equal-strength sources in the winning tier disagree on manufacturing origin: fail closed.
    countryOfOrigin = null;
    originConflictNulled = true;
  }

  // Apply permutation-invariant master-level origin consensus across sibling listings
  // and higher-priority master specifications (e.g. master_products.specifications.custom_fields.origin_country).
  // True multi-country conflicts in the winning tier ALWAYS stay fail-closed (null + diagnostic).
  if (masterConsensus && masterConsensus.winningTier !== null) {
    if (bestOriginTier === null) {
      if (masterConsensus.conflictInWinningTier) {
        countryOfOrigin = null;
        originConflictNulled = true;
      } else if (masterConsensus.countryOfOrigin !== null) {
        countryOfOrigin = masterConsensus.countryOfOrigin;
        originConflictNulled = false;
        masterConsensusApplied = true;
      }
    } else {
      const tierDiff = compareStrength(masterConsensus.winningTier, bestOriginTier);
      if (tierDiff > 0) {
        if (masterConsensus.conflictInWinningTier) {
          countryOfOrigin = null;
          originConflictNulled = true;
        } else if (masterConsensus.countryOfOrigin !== null) {
          const previousBucketOrigin = bestTierOrigins.size === 1 ? [...bestTierOrigins][0]! : null;
          countryOfOrigin = masterConsensus.countryOfOrigin;
          originConflictNulled = false;
          masterConsensusApplied = previousBucketOrigin !== countryOfOrigin;
        }
      } else if (tierDiff === 0) {
        if (masterConsensus.conflictInWinningTier) {
          countryOfOrigin = null;
          originConflictNulled = true;
        } else if (masterConsensus.countryOfOrigin !== null) {
          countryOfOrigin = masterConsensus.countryOfOrigin;
          originConflictNulled = false;
        }
      }
    }
  }

  return {
    row: {
      master_product_id: primary.row.master_product_id,
      item_id: pickBestTierNonNullValue(sorted, c => c.row.item_id),
      identifier_type: primary.row.identifier_type,
      identifier_value: primary.row.identifier_value,
      normalized_value: primary.row.normalized_value,
      market_code: pickBestTierNonNullValue(sorted, c => c.row.market_code),
      gs1_prefix_country: pickBestTierNonNullValue(sorted, c => c.row.gs1_prefix_country),
      country_of_origin: countryOfOrigin,
      provenance: DB_EXTRACTED_PROVENANCE,
      source_url: pickBestTierNonNullValue(sorted, c => c.row.source_url),
      verified_at: null,
    },
    originConflictNulled,
    masterConsensusApplied,
  };
}

function compareCertificationCandidatesDesc(
  a: RankedCertificationCandidate,
  b: RankedCertificationCandidate
): number {
  const strengthDiff = compareStrength(b, a);
  if (strengthDiff !== 0) return strengthDiff;
  if (a.hasConcreteAuthority !== b.hasConcreteAuthority) {
    return a.hasConcreteAuthority ? -1 : 1;
  }
  const authDiff = compareLex(a.row.issuing_authority, b.row.issuing_authority);
  if (authDiff !== 0) return authDiff;
  return compareLex(a.row.cert_number, b.row.cert_number);
}

function reduceCertificationBucket(
  bucket: readonly RankedCertificationCandidate[]
): ProductCertificationBackfillRow {
  const sorted = [...bucket].sort(compareCertificationCandidatesDesc);
  const primary = sorted[0]!;
  const concreteAuthority = pickBestTierNonNullValue(sorted, c =>
    c.hasConcreteAuthority ? c.row.issuing_authority : null
  );

  return {
    master_product_id: primary.row.master_product_id,
    item_id: pickBestTierNonNullValue(sorted, c => c.row.item_id),
    cert_type: primary.row.cert_type,
    cert_number: normalizeCertNumberForBackfill(primary.row.cert_number),
    issuing_authority: concreteAuthority ?? primary.row.issuing_authority,
    verification_status: DB_CERTIFICATION_VERIFICATION_STATUS,
    provenance: DB_EXTRACTED_PROVENANCE,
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

  const slicedRecords =
    effectiveLimit !== null
      ? sliceRecordsAtMasterClusterBoundary(records, effectiveLimit)
      : records;
  const rawPiiProbes = collectExtraRecordPiiProbes(slicedRecords, options.forbiddenPiiProbes ?? []);

  const identifierBuckets = new Map<string, RankedIdentifierCandidate[]>();
  const certificationBuckets = new Map<string, RankedCertificationCandidate[]>();
  const evaluatedMasterIds = new Set<string>();
  const nonPhysicalMasterIds = new Set<string>();
  const masterOriginSignals = new Map<
    string,
    Array<MasterOriginSignal & { readonly sourceUrl: string | null }>
  >();

  const zeroPiiByReason = buildZeroRecord(ZERO_PII_REJECTION_REASONS);
  const rejectionByReason = buildZeroRecord(ALL_BACKFILL_REJECTION_REASONS);

  let recordsProcessed = 0;
  let skippedMissingMasterId = 0;
  let skippedNoSignals = 0;
  let listingsWithIdentifiers = 0;
  let listingsWithCertifications = 0;
  let listingsWithOrigin = 0;
  let rawIdentifierCandidates = 0;
  let duplicateIdentifiersMerged = 0;
  let crossMasterGtinConflictsDropped = 0;
  let originConflictsNulled = 0;
  let masterOriginConsensusResolved = 0;
  let rawCertificationCandidates = 0;
  let duplicateCertificationsMerged = 0;
  let totalRejections = 0;
  let totalZeroPiiRejections = 0;
  let unredactedRejectionDetected = false;

  // Pre-pass to detect non-physical masters (service/place/organization) and resolve
  // canonical master_product brands across all sibling records permutation-invariantly
  // before collecting origin signals or master consensus stats.
  const masterBrandCandidates = new Map<
    string,
    { priority: number; brands: Set<string>; representative: string }
  >();
  for (let i = 0; i < slicedRecords.length; i += 1) {
    const rawRecord = slicedRecords[i];
    if (!isPlainRecord(rawRecord) || hasForbiddenOwnKey(rawRecord)) {
      throw new TypeError(`Invalid listing record at index ${i}: expected a plain object`);
    }
    const record = rawRecord as OriginBackfillListingRecord;
    const masterProductId = normalizeOptionalUuid(record.master_product_id ?? record.cluster_id);
    if (masterProductId !== null && isNonPhysicalEntityType(record.entity_type)) {
      nonPhysicalMasterIds.add(masterProductId);
    }
    if (masterProductId !== null) {
      const rawBrand = record.expectedBrand ?? record.brand;
      if (typeof rawBrand === 'string' && rawBrand.trim()) {
        const trimmedBrand = rawBrand.trim();
        const normKey = trimmedBrand
          .normalize('NFD')
          .replace(/\p{M}+/gu, '')
          .replace(/đ/g, 'd')
          .replace(/Đ/g, 'D')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '');
        if (normKey) {
          const priority = normalizeSourcePriority(record.source_priority);
          const existing = masterBrandCandidates.get(masterProductId);
          if (!existing || priority > existing.priority) {
            masterBrandCandidates.set(masterProductId, {
              priority,
              brands: new Set([normKey]),
              representative: trimmedBrand,
            });
          } else if (priority === existing.priority) {
            existing.brands.add(normKey);
          }
        }
      }
    }
  }
  const masterBrandById = new Map<string, string>();
  for (const [masterId, entry] of masterBrandCandidates) {
    if (entry.brands.size === 1) {
      masterBrandById.set(masterId, entry.representative);
    }
  }

  for (let i = 0; i < slicedRecords.length; i += 1) {
    const record = slicedRecords[i] as OriginBackfillListingRecord;
    const masterProductId = normalizeOptionalUuid(record.master_product_id ?? record.cluster_id);
    if (masterProductId === null) {
      skippedMissingMasterId += 1;
      continue;
    }

    recordsProcessed += 1;
    const isPhysicalMaster = !nonPhysicalMasterIds.has(masterProductId);
    if (isPhysicalMaster) {
      evaluatedMasterIds.add(masterProductId);
    }
    const itemId = normalizeOptionalUuid(record.item_id);
    const sourceUrl = normalizeSafeSourceUrl(record.source_url ?? record.url);
    const sourcePriority = normalizeSourcePriority(record.source_priority);
    const confidence = normalizeConfidence(record.confidence);

    const fallbackBrand =
      typeof record.expectedBrand === 'string' && record.expectedBrand.trim()
        ? record.expectedBrand.trim()
        : typeof record.brand === 'string' && record.brand.trim()
          ? record.brand.trim()
          : null;

    const extracted = extractProductOrigin({
      title: record.title ?? record.name ?? null,
      description: record.description ?? null,
      expectedBrand: masterBrandById.get(masterProductId) ?? fallbackBrand,
      sku: record.sku ?? null,
      gtin: record.gtin ?? null,
      barcode: record.barcode ?? null,
      ean: record.ean ?? null,
      upc: record.upc ?? null,
      mpn: record.mpn ?? null,
      attributes: record.attributes ?? null,
      specifications: record.specifications ?? null,
    });

    const effectiveOrigin = isPhysicalMaster ? extracted.country_of_origin : null;
    if (effectiveOrigin !== null) {
      listingsWithOrigin += 1;
      let signals = masterOriginSignals.get(masterProductId);
      if (!signals) {
        signals = [];
        masterOriginSignals.set(masterProductId, signals);
      }
      signals.push({
        countryOfOrigin: effectiveOrigin,
        sourcePriority,
        confidence,
        sourceUrl,
      });
    }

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

    if (
      extracted.identifiers.length === 0 &&
      extracted.certifications.length === 0 &&
      effectiveOrigin === null
    ) {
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
        country_of_origin: effectiveOrigin,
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
      const bucket = identifierBuckets.get(key);
      if (!bucket) {
        identifierBuckets.set(key, [candidate]);
      } else {
        duplicateIdentifiersMerged += 1;
        bucket.push(candidate);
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
        cert_number: normalizeCertNumberForBackfill(baseRow.cert_number),
      };
      const candidate: RankedCertificationCandidate = {
        row: normalizedCertRow,
        sourcePriority,
        confidence,
        hasConcreteAuthority: normalizedCertRow.issuing_authority !== UNKNOWN_ISSUING_AUTHORITY,
      };
      const key = certificationMasterDedupKey(normalizedCertRow);
      const bucket = certificationBuckets.get(key);
      if (!bucket) {
        certificationBuckets.set(key, [candidate]);
      } else {
        duplicateCertificationsMerged += 1;
        bucket.push(candidate);
      }
    }
  }

  const masterConsensusById = new Map<string, MasterOriginConsensus>();
  const masterCountryCounts = new Map<string, number>();
  const plannedOriginProfiles: ProductOriginProfileBackfillRow[] = [];
  let mastersResolved = 0;
  let mastersConflicted = 0;
  let mastersMissing = 0;
  for (const masterId of [...evaluatedMasterIds].sort()) {
    const signals = masterOriginSignals.get(masterId) ?? [];
    const consensus = resolveMasterOriginConsensus(signals);
    masterConsensusById.set(masterId, consensus);
    if (consensus.countryOfOrigin !== null) {
      mastersResolved += 1;
      masterCountryCounts.set(
        consensus.countryOfOrigin,
        (masterCountryCounts.get(consensus.countryOfOrigin) ?? 0) + 1
      );
      const agreeingSignals = signals.filter(
        signal => signal.countryOfOrigin === consensus.countryOfOrigin
      );
      const agreeingListingSignalCount = agreeingSignals.filter(isListingOriginSignal).length;
      plannedOriginProfiles.push({
        master_product_id: masterId,
        country_of_origin: consensus.countryOfOrigin,
        origin_status: 'resolved',
        conflicting_countries: null,
        provenance: DB_EXTRACTED_PROVENANCE,
        source_url: pickBestTierNonNullValue(agreeingSignals, signal => signal.sourceUrl),
        source_listing_count: agreeingListingSignalCount,
        verified_at: null,
      });
    } else if (consensus.conflictInWinningTier && consensus.winningTier !== null) {
      mastersConflicted += 1;
      const winningTier = consensus.winningTier;
      const winningTierSignals = signals.filter(
        signal =>
          signal.sourcePriority === winningTier.sourcePriority &&
          signal.confidence === winningTier.confidence
      );
      const conflictingCountries = [
        ...new Set(winningTierSignals.map(signal => signal.countryOfOrigin)),
      ].sort();
      const winningListingSignalCount = winningTierSignals.filter(isListingOriginSignal).length;
      plannedOriginProfiles.push({
        master_product_id: masterId,
        country_of_origin: null,
        origin_status: 'conflicted',
        conflicting_countries: conflictingCountries,
        provenance: DB_EXTRACTED_PROVENANCE,
        source_url: pickBestTierNonNullValue(winningTierSignals, signal => signal.sourceUrl),
        source_listing_count: winningListingSignalCount,
        verified_at: null,
      });
    } else {
      mastersMissing += 1;
    }
  }

  const reducedIdentifiers: Array<{
    readonly row: ProductIdentifierBackfillRow;
    readonly originConflictNulled: boolean;
    readonly masterConsensusApplied: boolean;
  }> = [];
  for (const [, bucket] of [...identifierBuckets.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )) {
    const masterId = bucket[0]?.row.master_product_id;
    const masterConsensus = masterId ? masterConsensusById.get(masterId) : undefined;
    reducedIdentifiers.push(reduceIdentifierBucket(bucket, masterConsensus));
  }

  // Fail closed on cross-master GTIN collisions across the batch: group all GTIN
  // barcode rows by canonical 14-digit GTIN (covering both exact (identifier_type,
  // normalized_value) duplicates and zero-padded equivalences across ean8/upc_a/
  // ean13/jan/gtin14) and drop every conflicting row whenever >1 distinct
  // master_product_id claims the same GTIN.
  const mastersByCanonicalGtin = new Map<string, Set<string>>();
  for (const item of reducedIdentifiers) {
    if (!NUMERIC_DB_IDENTIFIER_TYPES.has(item.row.identifier_type)) continue;
    const canonical = canonicalizeGtin14(item.row.normalized_value);
    let owners = mastersByCanonicalGtin.get(canonical);
    if (!owners) {
      owners = new Set<string>();
      mastersByCanonicalGtin.set(canonical, owners);
    }
    owners.add(item.row.master_product_id);
  }

  const plannedIdentifiers: ProductIdentifierBackfillRow[] = [];
  for (const item of reducedIdentifiers) {
    if (NUMERIC_DB_IDENTIFIER_TYPES.has(item.row.identifier_type)) {
      const canonical = canonicalizeGtin14(item.row.normalized_value);
      if ((mastersByCanonicalGtin.get(canonical)?.size ?? 0) > 1) {
        crossMasterGtinConflictsDropped += 1;
        rejectionByReason.cross_master_gtin_conflict += 1;
        totalRejections += 1;
        continue;
      }
    }
    if (item.originConflictNulled) {
      originConflictsNulled += 1;
    }
    if (item.masterConsensusApplied) {
      masterOriginConsensusResolved += 1;
    }
    plannedIdentifiers.push(item.row);
  }

  const plannedCertifications: ProductCertificationBackfillRow[] = [];
  for (const [, bucket] of [...certificationBuckets.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )) {
    plannedCertifications.push(reduceCertificationBucket(bucket));
  }

  const identifiersByType = buildZeroRecord(EXTRACTED_IDENTIFIER_TYPES);
  let plannedIdentifiersWithOrigin = 0;
  for (const row of plannedIdentifiers) {
    validateIdentifierBackfillRow(row);
    identifiersByType[row.identifier_type] += 1;
    if (row.country_of_origin !== null) {
      plannedIdentifiersWithOrigin += 1;
    }
  }

  const masterOriginByCountrySorted: Record<string, number> = {};
  for (const countryCode of [...masterCountryCounts.keys()].sort()) {
    masterOriginByCountrySorted[countryCode] = masterCountryCounts.get(countryCode)!;
  }

  const certificationsByDbType = buildZeroRecord(ALL_DB_CERTIFICATION_TYPES);
  for (const row of plannedCertifications) {
    validateCertificationBackfillRow(row);
    certificationsByDbType[row.cert_type] += 1;
  }

  const originProfilesByStatus = buildZeroRecord(PRODUCT_ORIGIN_PROFILE_STATUSES);
  for (const row of plannedOriginProfiles) {
    validateOriginProfileBackfillRow(row);
    originProfilesByStatus[row.origin_status] += 1;
  }

  return {
    identifiers: plannedIdentifiers,
    certifications: plannedCertifications,
    origin_profiles: plannedOriginProfiles,
    raw_pii_probes: rawPiiProbes,
    input_summary: {
      total_records_received: records.length,
      records_processed: recordsProcessed,
      skipped_missing_or_invalid_master_id: skippedMissingMasterId,
      skipped_no_extractable_signals: skippedNoSignals,
      listings_with_identifiers: listingsWithIdentifiers,
      listings_with_certifications: listingsWithCertifications,
      listings_with_origin: listingsWithOrigin,
    },
    deduplication: {
      raw_identifier_candidates: rawIdentifierCandidates,
      planned_identifier_rows: plannedIdentifiers.length,
      duplicate_identifiers_merged: duplicateIdentifiersMerged,
      cross_master_gtin_conflicts_dropped: crossMasterGtinConflictsDropped,
      origin_conflicts_nulled: originConflictsNulled,
      master_origin_consensus_resolved: masterOriginConsensusResolved,
      raw_certification_candidates: rawCertificationCandidates,
      planned_certification_rows: plannedCertifications.length,
      duplicate_certifications_merged: duplicateCertificationsMerged,
      planned_origin_profile_rows: plannedOriginProfiles.length,
    },
    master_origin_consensus: {
      masters_evaluated: evaluatedMasterIds.size,
      masters_resolved: mastersResolved,
      masters_conflicted: mastersConflicted,
      masters_missing: mastersMissing,
      planned_identifiers_with_origin: plannedIdentifiersWithOrigin,
      by_country: masterOriginByCountrySorted,
    },
    planned_breakdown: {
      identifiers_by_type: identifiersByType,
      certifications_by_db_type: certificationsByDbType,
      origin_profiles_by_status: originProfilesByStatus,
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
 * upsert batches before any database write and over the final summary report
 * (including partial-failure reports when a write chunk throws mid-run).
 */
export async function runOriginBackfill(
  records: readonly OriginBackfillListingRecord[],
  options: OriginBackfillOptions = {}
): Promise<OriginBackfillReport> {
  const apply = options.apply === true;
  const inputSource = sanitizeLabel(options.inputSource, 'in_memory');
  const afterProductId = normalizeOptionalUuid(options.afterProductId);
  const afterMasterId = normalizeOptionalUuid(options.afterMasterId);
  const nextAfterProductId = normalizeOptionalUuid(options.nextAfterProductId);
  const nextAfterMasterId = normalizeOptionalUuid(options.nextAfterMasterId);
  const productsExhausted =
    typeof options.productsExhausted === 'boolean' ? options.productsExhausted : null;
  const mastersExhausted =
    typeof options.mastersExhausted === 'boolean' ? options.mastersExhausted : null;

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
    limit: options.skipPlanLimitSlice ? null : limit,
    forbiddenPiiProbes: options.forbiddenPiiProbes,
  });

  if (plan.unredacted_rejection_detected) {
    throw new Error('Zero-PII audit failed (1 violation(s): unredacted_rejection_hint)');
  }

  // Fail closed BEFORE any database write if planned upsert payloads trip Zero-PII audit.
  const payloadAudit = assertZeroPiiBackfillPayload(
    plan.identifiers,
    plan.certifications,
    plan.raw_pii_probes,
    plan.origin_profiles
  );

  let identifierChunksExecuted = 0;
  let identifierRowsAttempted = 0;
  let identifierRowsInserted = 0;
  let identifierRowsSkippedDuplicates = 0;
  let identifierRowsSkippedOrphaned = 0;
  let identifierRowsSkippedCrossMasterConflicts = 0;

  let certificationChunksExecuted = 0;
  let certificationRowsAttempted = 0;
  let certificationRowsInserted = 0;
  let certificationRowsSkippedDuplicates = 0;
  let certificationRowsSkippedOrphaned = 0;

  let originProfileChunksExecuted = 0;
  let originProfileRowsAttempted = 0;
  let originProfileRowsInserted = 0;
  let originProfileRowsSkippedDuplicates = 0;
  let originProfileRowsSkippedOrphaned = 0;

  const buildReport = (
    status: 'ok' | 'partial_failure',
    failure: OriginBackfillFailureDetail | null,
    overrideInputSource?: string
  ): OriginBackfillReport => {
    const isPartialFailure = status === 'partial_failure';
    const baseReport: Omit<OriginBackfillReport, 'zero_pii_audit'> = {
      status,
      mode: apply ? 'apply' : 'dry_run',
      apply,
      input_source: overrideInputSource ?? inputSource,
      batch_size: batchSize,
      limit,
      cursors: {
        after_product_id: afterProductId,
        after_master_id: afterMasterId,
        // On partial_failure, never advance next cursors past failed/uncommitted chunks:
        // resuming from the batch start is safe because all writes are idempotent.
        next_after_product_id: isPartialFailure ? afterProductId : nextAfterProductId,
        next_after_master_id: isPartialFailure ? afterMasterId : nextAfterMasterId,
        products_exhausted:
          isPartialFailure && productsExhausted !== null ? false : productsExhausted,
        masters_exhausted: isPartialFailure && mastersExhausted !== null ? false : mastersExhausted,
      },
      input_summary: plan.input_summary,
      deduplication: plan.deduplication,
      master_origin_consensus: plan.master_origin_consensus,
      planned_breakdown: plan.planned_breakdown,
      rejections: plan.rejections,
      writes: {
        identifier_chunks_executed: identifierChunksExecuted,
        identifier_rows_attempted: identifierRowsAttempted,
        identifier_rows_inserted: identifierRowsInserted,
        identifier_rows_skipped_duplicates: identifierRowsSkippedDuplicates,
        identifier_rows_skipped_orphaned: identifierRowsSkippedOrphaned,
        identifier_rows_skipped_cross_master_conflicts: identifierRowsSkippedCrossMasterConflicts,
        certification_chunks_executed: certificationChunksExecuted,
        certification_rows_attempted: certificationRowsAttempted,
        certification_rows_inserted: certificationRowsInserted,
        certification_rows_skipped_duplicates: certificationRowsSkippedDuplicates,
        certification_rows_skipped_orphaned: certificationRowsSkippedOrphaned,
        origin_profile_chunks_executed: originProfileChunksExecuted,
        origin_profile_rows_attempted: originProfileRowsAttempted,
        origin_profile_rows_inserted: originProfileRowsInserted,
        origin_profile_rows_skipped_duplicates: originProfileRowsSkippedDuplicates,
        origin_profile_rows_skipped_orphaned: originProfileRowsSkippedOrphaned,
      },
      failure,
    };

    const reportAudit = assertZeroPiiSerializedReport(
      JSON.stringify(baseReport),
      plan.raw_pii_probes
    );

    return {
      ...baseReport,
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
  };

  const buildMinimalRedactedPartialReport = (
    failure: OriginBackfillFailureDetail,
    fallbackMessage = 'Final report Zero-PII audit failed after commits; metadata redacted'
  ): OriginBackfillRedactedPartialReport => {
    const safeFailure: OriginBackfillFailureDetail = {
      table: failure.table,
      chunk_index: failure.chunk_index,
      chunk_size: failure.chunk_size,
      message: fallbackMessage,
    };
    const minimalBase: Omit<OriginBackfillRedactedPartialReport, 'zero_pii_audit'> = {
      status: 'partial_failure',
      mode: apply ? 'apply' : 'dry_run',
      apply,
      input_source: 'redacted',
      batch_size: batchSize,
      limit,
      cursors: {
        after_product_id: afterProductId,
        after_master_id: afterMasterId,
        next_after_product_id: afterProductId,
        next_after_master_id: afterMasterId,
        products_exhausted: productsExhausted !== null ? false : null,
        masters_exhausted: mastersExhausted !== null ? false : null,
      },
      input_summary: plan.input_summary,
      writes: {
        identifier_chunks_executed: identifierChunksExecuted,
        identifier_rows_attempted: identifierRowsAttempted,
        identifier_rows_inserted: identifierRowsInserted,
        identifier_rows_skipped_duplicates: identifierRowsSkippedDuplicates,
        identifier_rows_skipped_orphaned: identifierRowsSkippedOrphaned,
        identifier_rows_skipped_cross_master_conflicts: identifierRowsSkippedCrossMasterConflicts,
        certification_chunks_executed: certificationChunksExecuted,
        certification_rows_attempted: certificationRowsAttempted,
        certification_rows_inserted: certificationRowsInserted,
        certification_rows_skipped_duplicates: certificationRowsSkippedDuplicates,
        certification_rows_skipped_orphaned: certificationRowsSkippedOrphaned,
        origin_profile_chunks_executed: originProfileChunksExecuted,
        origin_profile_rows_attempted: originProfileRowsAttempted,
        origin_profile_rows_inserted: originProfileRowsInserted,
        origin_profile_rows_skipped_duplicates: originProfileRowsSkippedDuplicates,
        origin_profile_rows_skipped_orphaned: originProfileRowsSkippedOrphaned,
      },
      failure: safeFailure,
      redacted_fallback: true,
    };

    const minimalAudit = auditSerializedOutputForPii(
      JSON.stringify(minimalBase),
      plan.raw_pii_probes
    );
    return {
      ...minimalBase,
      zero_pii_audit: {
        passed: payloadAudit.passed && minimalAudit.passed,
        checked_probe_count: Math.max(
          payloadAudit.checked_probe_count,
          minimalAudit.checked_probe_count
        ),
        planned_payload_checked: true,
        report_checked: true,
        violation_count: payloadAudit.violation_count + minimalAudit.violation_count,
        violation_categories: [
          ...new Set([...payloadAudit.violation_categories, ...minimalAudit.violation_categories]),
        ].sort(),
      },
    };
  };

  const throwPartialFailure = (
    table: 'product_identifiers' | 'product_certifications' | 'product_origin_profiles',
    chunkIndex: number,
    chunkSize: number,
    err: unknown
  ): never => {
    const rawMsg = redactSupabaseErrorMessage(err);
    const probeAudit = auditSerializedOutputForPii(
      JSON.stringify({ message: rawMsg }),
      plan.raw_pii_probes
    );
    const safeMsg = probeAudit.passed ? rawMsg : 'redacted write error';
    const failureDetail: OriginBackfillFailureDetail = {
      table,
      chunk_index: chunkIndex,
      chunk_size: chunkSize,
      message: safeMsg,
    };
    let partialReport: OriginBackfillPartialReport;
    try {
      partialReport = buildReport('partial_failure', failureDetail);
    } catch {
      try {
        partialReport = buildReport('partial_failure', failureDetail, 'redacted');
      } catch {
        partialReport = buildMinimalRedactedPartialReport(
          failureDetail,
          'Partial failure report Zero-PII audit failed; metadata redacted'
        );
      }
    }
    throw new OriginBackfillExecutionError(
      `Origin backfill failed on ${table} chunk ${chunkIndex} (${chunkSize} row(s)): ${safeMsg}`,
      partialReport
    );
  };

  if (apply) {
    const repo = options.repository!;
    const identifierChunks = chunkRows(plan.identifiers, batchSize);
    for (let idx = 0; idx < identifierChunks.length; idx += 1) {
      const chunk = identifierChunks[idx]!;
      try {
        const res = await repo.upsertIdentifiers(chunk);
        identifierChunksExecuted += 1;
        identifierRowsAttempted += res.attempted;
        identifierRowsInserted += res.inserted;
        identifierRowsSkippedDuplicates += res.skippedDuplicates;
        identifierRowsSkippedOrphaned += res.skippedOrphaned ?? 0;
        identifierRowsSkippedCrossMasterConflicts += res.skippedCrossMasterConflicts ?? 0;
      } catch (err) {
        throwPartialFailure('product_identifiers', idx, chunk.length, err);
      }
    }

    const certificationChunks = chunkRows(plan.certifications, batchSize);
    for (let idx = 0; idx < certificationChunks.length; idx += 1) {
      const chunk = certificationChunks[idx]!;
      try {
        const res = await repo.upsertCertifications(chunk);
        certificationChunksExecuted += 1;
        certificationRowsAttempted += res.attempted;
        certificationRowsInserted += res.inserted;
        certificationRowsSkippedDuplicates += res.skippedDuplicates;
        certificationRowsSkippedOrphaned += res.skippedOrphaned ?? 0;
      } catch (err) {
        throwPartialFailure('product_certifications', idx, chunk.length, err);
      }
    }

    const originProfileChunks = chunkRows(plan.origin_profiles, batchSize);
    for (let idx = 0; idx < originProfileChunks.length; idx += 1) {
      const chunk = originProfileChunks[idx]!;
      try {
        const res = await repo.upsertOriginProfiles(chunk);
        originProfileChunksExecuted += 1;
        originProfileRowsAttempted += res.attempted;
        originProfileRowsInserted += res.inserted;
        originProfileRowsSkippedDuplicates += res.skippedDuplicates;
        originProfileRowsSkippedOrphaned += res.skippedOrphaned ?? 0;
      } catch (err) {
        throwPartialFailure('product_origin_profiles', idx, chunk.length, err);
      }
    }
  }

  try {
    return buildReport('ok', null);
  } catch (err) {
    if (
      apply &&
      (identifierChunksExecuted > 0 ||
        certificationChunksExecuted > 0 ||
        originProfileChunksExecuted > 0)
    ) {
      const lastTable: OriginBackfillFailureDetail['table'] =
        originProfileChunksExecuted > 0
          ? 'product_origin_profiles'
          : certificationChunksExecuted > 0
            ? 'product_certifications'
            : 'product_identifiers';
      const lastChunkIndex =
        originProfileChunksExecuted > 0
          ? originProfileChunksExecuted - 1
          : certificationChunksExecuted > 0
            ? certificationChunksExecuted - 1
            : identifierChunksExecuted - 1;
      const failureDetail: OriginBackfillFailureDetail = {
        table: lastTable,
        chunk_index: lastChunkIndex,
        chunk_size: 0,
        message: 'Final report Zero-PII audit failed after commits; metadata redacted',
      };
      let safeReport: OriginBackfillPartialReport;
      try {
        safeReport = buildReport('partial_failure', failureDetail, 'redacted');
      } catch {
        safeReport = buildMinimalRedactedPartialReport(failureDetail);
      }
      throw new OriginBackfillExecutionError(
        `Origin backfill committed chunks but final report audit failed: ${redactSupabaseErrorMessage(err)}`,
        safeReport
      );
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Concrete Supabase `rate` schema repository adapter
// ---------------------------------------------------------------------------

const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const ERROR_OUTAGE_HTTP_STATUSES: ReadonlySet<number> = new Set([0, 401, 403, 408, 429]);

function readOwnPropStrict(obj: object, key: string): unknown {
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return undefined;
    }
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) {
      return OWN_PROP_THREW;
    }
    const hasValue = Object.prototype.hasOwnProperty.call(desc, 'value');
    const hasGetter =
      Object.prototype.hasOwnProperty.call(desc, 'get') && typeof desc.get === 'function';
    if (!hasValue && !hasGetter) {
      return OWN_PROP_WRITE_ONLY;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return OWN_PROP_THREW;
  }
}

function readErrorPropStrict(errObj: Record<string, unknown> | Error, key: string): unknown {
  if (!safeIsError(errObj)) {
    return readOwnPropStrict(errObj, key);
  }
  try {
    let cur: object | null = errObj;
    while (cur && cur !== Object.prototype && cur !== Error.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, key)) {
        const desc = Object.getOwnPropertyDescriptor(cur, key);
        if (!desc) {
          return OWN_PROP_THREW;
        }
        const hasValue = Object.prototype.hasOwnProperty.call(desc, 'value');
        const hasGetter =
          Object.prototype.hasOwnProperty.call(desc, 'get') && typeof desc.get === 'function';
        if (!hasValue && !hasGetter) {
          return OWN_PROP_WRITE_ONLY;
        }
        return hasValue ? desc.value : desc.get!.call(errObj);
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function readRowPropOrThrow(row: Record<string, unknown>, key: string, context: string): unknown {
  const val = readOwnPropStrict(row, key);
  if (val === OWN_PROP_THREW) {
    throw new Error(`${context}: row "${key}" getter threw`);
  }
  if (val === OWN_PROP_WRITE_ONLY) {
    throw new Error(`${context}: row "${key}" is a write-only accessor`);
  }
  return val;
}

function redactSupabaseErrorMessage(error: unknown, secrets: readonly string[] = []): string {
  let raw = '';
  try {
    if (typeof error === 'string') {
      raw = error;
    } else if (safeIsError(error)) {
      const msg = readOwnPropStrict(error, 'message');
      if (typeof msg === 'string') {
        raw = msg;
      } else if (msg === undefined && typeof error.message === 'string') {
        raw = error.message;
      }
    } else if (typeof error === 'object' && error !== null) {
      const msg = readOwnPropStrict(error, 'message');
      if (typeof msg === 'string') raw = msg;
    }
  } catch {
    return 'unknown Supabase error';
  }
  if (!raw.trim()) {
    return 'unknown Supabase error';
  }
  let withoutSecrets = raw;
  for (const secret of secrets) {
    if (secret) {
      withoutSecrets = withoutSecrets.split(secret).join('<redacted>');
    }
  }
  const redacted = withoutSecrets
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .replace(REDACT_URL_CREDENTIALS_RE, '$1<redacted>@')
    .replace(RAW_EMAIL_IN_TEXT_RE, '<redacted-email>')
    .replace(REDACT_DIGIT_RUN_RE, '<redacted-digits>')
    .trim();
  if (!redacted) return 'unknown Supabase error';
  return redacted.length > 300 ? redacted.slice(0, 300) : redacted;
}

function isUniqueViolationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = readOwnPropStrict(error, 'code');
  if (code === '23505') return true;
  const msg = readOwnPropStrict(error, 'message');
  if (
    typeof msg === 'string' &&
    /23505|duplicate key value violates unique constraint/i.test(msg)
  ) {
    return true;
  }
  return false;
}

function getMissingRelationErrorCode(error: unknown): 'PGRST205' | '42P01' | null {
  if (!error || typeof error !== 'object') return null;
  const code = readOwnPropStrict(error, 'code');
  if (code === 'PGRST205' || code === '42P01') return code;
  const msg = readOwnPropStrict(error, 'message');
  if (typeof msg === 'string') {
    if (/\bPGRST205\b/i.test(msg) || /could not find the table .* in the schema cache/i.test(msg)) {
      return 'PGRST205';
    }
    if (/\b42P01\b/i.test(msg) || /relation .* does not exist/i.test(msg)) {
      return '42P01';
    }
  }
  return null;
}

interface PostgrestResponseValidationOptions {
  readonly allowNoContent: boolean;
  readonly allowCreated?: boolean;
  readonly maxRows?: number;
}

function validatePostgrestStatus(
  raw: object,
  options: { readonly allowNoContent: boolean; readonly allowCreated?: boolean } = {
    allowNoContent: false,
  }
): string | null {
  const rawStatus = readOwnPropStrict(raw, 'status');
  if (rawStatus === undefined) {
    return null;
  }
  if (rawStatus === OWN_PROP_THREW) {
    return 'PostgREST response status getter threw';
  }
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    return 'PostgREST response status is a write-only accessor';
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isFinite(rawStatus) ||
    !Number.isInteger(rawStatus)
  ) {
    const statusDesc =
      typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return redactSupabaseErrorMessage(`PostgREST returned invalid HTTP status (${statusDesc})`);
  }
  if (Object.is(rawStatus, -0)) {
    return 'PostgREST returned HTTP status 0';
  }
  if (rawStatus < 100 || rawStatus > 599) {
    return redactSupabaseErrorMessage(`PostgREST returned HTTP status ${rawStatus}`);
  }
  const allowed =
    rawStatus === 200 ||
    rawStatus === 206 ||
    (options.allowCreated === true && rawStatus === 201) ||
    (options.allowNoContent === true && rawStatus === 204);
  if (!allowed) {
    return redactSupabaseErrorMessage(`PostgREST returned HTTP status ${rawStatus}`);
  }
  return null;
}

type ErrorEnvelopeStatusCheck =
  | { readonly kind: 'absent' }
  | { readonly kind: 'domain_4xx'; readonly status: number }
  | { readonly kind: 'protocol_error'; readonly reason: string };

function inspectErrorEnvelopeStatus(rawStatus: unknown, label: string): ErrorEnvelopeStatusCheck {
  if (rawStatus === undefined) {
    return { kind: 'absent' };
  }
  if (rawStatus === OWN_PROP_THREW) {
    return { kind: 'protocol_error', reason: `${label} getter threw` };
  }
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    return { kind: 'protocol_error', reason: `${label} is a write-only accessor` };
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isFinite(rawStatus) ||
    !Number.isInteger(rawStatus) ||
    Object.is(rawStatus, -0)
  ) {
    const desc = Object.is(rawStatus, -0)
      ? '-0'
      : typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return {
      kind: 'protocol_error',
      reason: redactSupabaseErrorMessage(`${label} is invalid (${desc})`),
    };
  }
  if (rawStatus < 400 || rawStatus >= 500 || ERROR_OUTAGE_HTTP_STATUSES.has(rawStatus)) {
    return {
      kind: 'protocol_error',
      reason: redactSupabaseErrorMessage(`${label} ${rawStatus}`),
    };
  }
  return { kind: 'domain_4xx', status: rawStatus };
}

type ThenResolution =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'fn';
      readonly fn: (
        onFulfilled: (v: unknown) => void,
        onRejected: (err: unknown) => void
      ) => unknown;
    }
  | { readonly kind: 'malformed' };

function wrapResolvedRaw(raw: unknown): { readonly raw: unknown } {
  const box = Object.create(null) as { raw: unknown };
  box.raw = raw;
  return box;
}

function isolateResolvedEnvelope(value: unknown): unknown {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return value;
  }
  try {
    Object.getPrototypeOf(value);
  } catch {
    return MALFORMED_ENVELOPE;
  }
  let cur: object | null = value;
  while (cur && cur !== Object.prototype) {
    let hasThen: boolean;
    let desc: PropertyDescriptor | undefined;
    try {
      hasThen = Object.prototype.hasOwnProperty.call(cur, 'then');
      desc = hasThen ? Object.getOwnPropertyDescriptor(cur, 'then') : undefined;
    } catch {
      return value;
    }
    if (hasThen) {
      if (
        !desc ||
        Object.prototype.hasOwnProperty.call(desc, 'get') ||
        Object.prototype.hasOwnProperty.call(desc, 'set')
      ) {
        return MALFORMED_ENVELOPE;
      }
      return value;
    }
    try {
      cur = Object.getPrototypeOf(cur) as object | null;
    } catch {
      return MALFORMED_ENVELOPE;
    }
  }
  return value;
}

function resolveThenHandler(value: unknown): ThenResolution {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return { kind: 'none' };
  }
  if (safeIsArray(value)) {
    return { kind: 'none' };
  }
  try {
    let cur: object | null = value;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, 'then')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'then');
        if (!desc) {
          return { kind: 'malformed' };
        }
        const hasGet = Object.prototype.hasOwnProperty.call(desc, 'get');
        const hasSet = Object.prototype.hasOwnProperty.call(desc, 'set');
        if (hasGet || hasSet) {
          if (typeof desc.get !== 'function') {
            return { kind: 'malformed' };
          }
          const candidate = desc.get.call(value);
          if (typeof candidate !== 'function') {
            return { kind: 'malformed' };
          }
          return {
            kind: 'fn',
            fn: (candidate as (...args: unknown[]) => unknown).bind(value) as (
              onFulfilled: (v: unknown) => void,
              onRejected: (err: unknown) => void
            ) => unknown,
          };
        }
        if (typeof desc.value === 'function') {
          return {
            kind: 'fn',
            fn: (desc.value as (...args: unknown[]) => unknown).bind(value) as (
              onFulfilled: (v: unknown) => void,
              onRejected: (err: unknown) => void
            ) => unknown,
          };
        }
        return { kind: 'none' };
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return { kind: 'none' };
  } catch {
    return { kind: 'malformed' };
  }
}

async function awaitQueryResult(value: unknown): Promise<{ readonly raw: unknown }> {
  if (safeIsPromise(value)) {
    const resolved = await value;
    return wrapResolvedRaw(isolateResolvedEnvelope(resolved));
  }
  if ((typeof value === 'object' || typeof value === 'function') && value !== null) {
    try {
      Object.getPrototypeOf(value);
    } catch {
      return wrapResolvedRaw(MALFORMED_ENVELOPE);
    }
  }
  const thenRes = resolveThenHandler(value);
  if (thenRes.kind === 'malformed') {
    return wrapResolvedRaw(MALFORMED_ENVELOPE);
  }
  if (thenRes.kind === 'none') {
    return wrapResolvedRaw(isolateResolvedEnvelope(value));
  }
  return await new Promise<{ readonly raw: unknown }>((resolve, reject) => {
    let settled = false;
    const resolveOnce = (v: unknown): void => {
      if (settled) return;
      settled = true;
      if (safeIsPromise(v)) {
        v.then(inner => resolve(wrapResolvedRaw(isolateResolvedEnvelope(inner))), reject);
        return;
      }
      resolve(wrapResolvedRaw(isolateResolvedEnvelope(v)));
    };
    const rejectOnce = (err: unknown): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      thenRes.fn(resolveOnce, rejectOnce);
    } catch (err) {
      rejectOnce(err);
    }
  });
}

type PostgrestArrayResponseResult<T> =
  | { readonly ok: true; readonly rows: readonly T[] }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly redactedMessage: string;
      readonly isProtocolError: boolean;
    };

function validatePostgrestArrayResponse<T>(
  raw: unknown,
  options: PostgrestResponseValidationOptions = { allowNoContent: false }
): PostgrestArrayResponseResult<T> {
  if (typeof raw !== 'object' || raw === null) {
    const rawDesc = raw === null ? 'null' : typeof raw;
    return {
      ok: false,
      error: null,
      redactedMessage: `PostgREST returned malformed response (${rawDesc})`,
      isProtocolError: true,
    };
  }
  let rawIsArray = false;
  try {
    rawIsArray = Array.isArray(raw);
  } catch {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST response validation threw',
      isProtocolError: true,
    };
  }
  if (rawIsArray) {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST returned malformed response (array)',
      isProtocolError: true,
    };
  }
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST returned malformed response (non-plain object)',
      isProtocolError: true,
    };
  }
  const protoKeyViaReflect = hasOwnProtoKeyViaReflect(raw);
  if (protoKeyViaReflect !== false) {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST returned malformed response (invalid envelope)',
      isProtocolError: true,
    };
  }

  const rawError = readOwnPropStrict(raw, 'error');
  if (rawError === OWN_PROP_THREW) {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST response error getter threw',
      isProtocolError: true,
    };
  }
  if (rawError === OWN_PROP_WRITE_ONLY) {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST response error is a write-only accessor',
      isProtocolError: true,
    };
  }
  let hasOwnProto = false;
  try {
    hasOwnProto = Object.hasOwn(raw, '__proto__');
  } catch {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST returned malformed response (invalid envelope)',
      isProtocolError: true,
    };
  }
  if (hasOwnProto) {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST returned malformed response (forbidden __proto__ key)',
      isProtocolError: true,
    };
  }

  if (rawError !== undefined && rawError !== null) {
    const outerStatusCheck = inspectErrorEnvelopeStatus(
      readOwnPropStrict(raw, 'status'),
      'PostgREST response status'
    );
    const rawDataOnError = readOwnPropStrict(raw, 'data');
    const hasCorruptOrContradictoryData =
      rawDataOnError === OWN_PROP_THREW ||
      rawDataOnError === OWN_PROP_WRITE_ONLY ||
      (rawDataOnError !== undefined && rawDataOnError !== null);

    const errorShapeAccessible = isAccessibleErrorObject(rawError);
    let errorPropsCorrupt = false;
    let nestedStatusCheck: ErrorEnvelopeStatusCheck = { kind: 'absent' };
    if (errorShapeAccessible) {
      const errCode = readErrorPropStrict(rawError, 'code');
      const errMsg = readErrorPropStrict(rawError, 'message');
      const errStatus = readErrorPropStrict(rawError, 'status');
      errorPropsCorrupt =
        errCode === OWN_PROP_THREW ||
        errCode === OWN_PROP_WRITE_ONLY ||
        errMsg === OWN_PROP_THREW ||
        errMsg === OWN_PROP_WRITE_ONLY;
      nestedStatusCheck = inspectErrorEnvelopeStatus(errStatus, 'PostgREST error.status');
    }

    const isProtocolError =
      !errorShapeAccessible ||
      errorPropsCorrupt ||
      hasCorruptOrContradictoryData ||
      outerStatusCheck.kind === 'protocol_error' ||
      nestedStatusCheck.kind === 'protocol_error';

    const baseErrMessage = redactSupabaseErrorMessage(rawError);
    let redactedMessage = baseErrMessage;
    if (outerStatusCheck.kind === 'protocol_error') {
      redactedMessage = redactSupabaseErrorMessage(`${outerStatusCheck.reason}: ${baseErrMessage}`);
    } else if (nestedStatusCheck.kind === 'protocol_error') {
      redactedMessage = redactSupabaseErrorMessage(
        `${nestedStatusCheck.reason}: ${baseErrMessage}`
      );
    } else if (hasCorruptOrContradictoryData) {
      redactedMessage = redactSupabaseErrorMessage(
        `PostgREST returned contradictory error envelope data: ${baseErrMessage}`
      );
    } else if (!errorShapeAccessible || errorPropsCorrupt) {
      redactedMessage = redactSupabaseErrorMessage(
        `PostgREST returned malformed error object: ${baseErrMessage}`
      );
    }

    return {
      ok: false,
      error: rawError,
      redactedMessage,
      isProtocolError,
    };
  }

  const statusError = validatePostgrestStatus(raw, options);
  if (statusError !== null) {
    return {
      ok: false,
      error: null,
      redactedMessage: statusError,
      isProtocolError: true,
    };
  }

  const rawData = readOwnPropStrict(raw, 'data');
  if (rawData === OWN_PROP_THREW) {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST response data getter threw',
      isProtocolError: true,
    };
  }
  if (rawData === OWN_PROP_WRITE_ONLY) {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST response data is a write-only accessor',
      isProtocolError: true,
    };
  }
  let dataIsArray = false;
  try {
    dataIsArray = Array.isArray(rawData);
  } catch {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST response data validation threw',
      isProtocolError: true,
    };
  }
  if (!dataIsArray) {
    const dataDesc = rawData === null ? 'null' : typeof rawData;
    return {
      ok: false,
      error: null,
      redactedMessage: `PostgREST returned non-array data (${dataDesc})`,
      isProtocolError: true,
    };
  }

  const rawDataArr = rawData as unknown[];
  let dataLen: unknown;
  try {
    if (Object.getPrototypeOf(rawDataArr) !== Array.prototype) {
      return {
        ok: false,
        error: null,
        redactedMessage: 'PostgREST response data is not a plain array',
        isProtocolError: true,
      };
    }
    if (hasOwnProtoKeyStrict(rawDataArr) !== false) {
      return {
        ok: false,
        error: null,
        redactedMessage: 'PostgREST response data is not a plain array',
        isProtocolError: true,
      };
    }
    dataLen = rawDataArr.length;
  } catch {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST response data validation threw',
      isProtocolError: true,
    };
  }

  if (
    typeof dataLen !== 'number' ||
    !Number.isInteger(dataLen) ||
    Object.is(dataLen, -0) ||
    dataLen < 0
  ) {
    return {
      ok: false,
      error: null,
      redactedMessage: 'PostgREST response data length is invalid',
      isProtocolError: true,
    };
  }

  const maxRows = options.maxRows ?? MAX_ORIGIN_BACKFILL_RECORDS;
  if (dataLen > maxRows) {
    return {
      ok: false,
      error: null,
      redactedMessage: `PostgREST returned more rows (${dataLen}) than allowed (${maxRows})`,
      isProtocolError: true,
    };
  }

  const rows: T[] = [];
  for (let i = 0; i < dataLen; i += 1) {
    let present = false;
    let desc: PropertyDescriptor | undefined;
    try {
      present = Object.prototype.hasOwnProperty.call(rawData, i);
      if (present) {
        desc = Object.getOwnPropertyDescriptor(rawData, i);
      }
    } catch {
      return {
        ok: false,
        error: null,
        redactedMessage: 'PostgREST response data validation threw',
        isProtocolError: true,
      };
    }
    if (!present) {
      return {
        ok: false,
        error: null,
        redactedMessage: 'PostgREST response data array is sparse',
        isProtocolError: true,
      };
    }
    if (!desc) {
      return {
        ok: false,
        error: null,
        redactedMessage: 'PostgREST response data validation threw',
        isProtocolError: true,
      };
    }
    const hasValue = Object.prototype.hasOwnProperty.call(desc, 'value');
    const hasGetter =
      Object.prototype.hasOwnProperty.call(desc, 'get') && typeof desc.get === 'function';
    if (!hasValue && !hasGetter) {
      return {
        ok: false,
        error: null,
        redactedMessage: 'PostgREST response data contains write-only row accessor',
        isProtocolError: true,
      };
    }
    let row: unknown;
    try {
      row = (rawData as Record<number, unknown>)[i];
    } catch {
      return {
        ok: false,
        error: null,
        redactedMessage: 'PostgREST response data row getter threw',
        isProtocolError: true,
      };
    }
    if (!isPlainAccessibleRecord(row)) {
      return {
        ok: false,
        error: null,
        redactedMessage: 'PostgREST response data contains non-plain row',
        isProtocolError: true,
      };
    }
    rows.push(row as T);
  }

  return {
    ok: true,
    rows,
  };
}

function unwrapPostgrestArrayResponse<T>(
  raw: unknown,
  failurePrefix: string,
  options: PostgrestResponseValidationOptions = { allowNoContent: false }
): readonly T[] {
  const parsed = validatePostgrestArrayResponse<T>(raw, options);
  if (!parsed.ok) {
    throw new Error(`${failurePrefix}: ${parsed.redactedMessage}`);
  }
  return parsed.rows;
}

type ResolvedObjectMethod<T extends (...args: never[]) => unknown> =
  | { readonly ok: true; readonly found: true; readonly threw: false; readonly fn: T }
  | { readonly ok: false; readonly found: boolean; readonly threw: boolean };

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): ResolvedObjectMethod<T> {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    FORBIDDEN_KEYS.has(methodName)
  ) {
    return { ok: false, found: false, threw: false };
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (!desc) {
          return { ok: false, found: true, threw: true };
        }
        const hasValue = Object.prototype.hasOwnProperty.call(desc, 'value');
        const hasGetter =
          Object.prototype.hasOwnProperty.call(desc, 'get') && typeof desc.get === 'function';
        if (!hasValue && !hasGetter) {
          return { ok: false, found: true, threw: true };
        }
        const candidate = hasValue ? desc.value : desc.get!.call(obj);
        if (typeof candidate === 'function') {
          return {
            ok: true,
            found: true,
            threw: false,
            fn: (candidate as (...args: unknown[]) => unknown).bind(obj) as unknown as T,
          };
        }
        if (candidate === undefined) {
          return { ok: false, found: false, threw: false };
        }
        return { ok: false, found: true, threw: false };
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return { ok: false, found: false, threw: false };
  } catch {
    return { ok: false, found: true, threw: true };
  }
}

function extractMonotonicUuidCursor(
  row: Record<string, unknown>,
  lastId: string | null,
  label: string
): string {
  const rawId = readRowPropOrThrow(row, 'id', label);
  const tailId = normalizeOptionalUuid(rawId);
  if (tailId === null) {
    throw new Error(`${label}: keyset pagination row has invalid or missing UUID cursor`);
  }
  if (lastId !== null && tailId <= lastId) {
    throw new Error(`${label}: keyset pagination cursor did not advance monotonically`);
  }
  return tailId;
}

function validateReturnedWriteRows(
  rows: readonly Record<string, unknown>[],
  options: {
    readonly maxCount: number;
    readonly keyField: 'id' | 'master_product_id';
    readonly requireUuid: boolean;
    readonly allowedUuids?: ReadonlySet<string>;
    readonly context: string;
  }
): number {
  if (rows.length > options.maxCount) {
    throw new Error(
      `${options.context}: PostgREST returned more rows (${rows.length}) than attempted (${options.maxCount})`
    );
  }
  const seenKeys = new Set<string>();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (!isPlainAccessibleRecord(row)) {
      throw new Error(`${options.context}: returned row at index ${i} is not a plain record`);
    }
    const rawKey = readRowPropOrThrow(row, options.keyField, options.context);
    if (options.requireUuid) {
      const normalized = normalizeOptionalUuid(rawKey);
      if (normalized === null) {
        throw new Error(
          `${options.context}: returned row at index ${i} has invalid ${options.keyField}`
        );
      }
      if (options.allowedUuids && !options.allowedUuids.has(normalized)) {
        throw new Error(
          `${options.context}: returned row at index ${i} has unexpected ${options.keyField}`
        );
      }
      if (seenKeys.has(normalized)) {
        throw new Error(`${options.context}: returned duplicate ${options.keyField} at index ${i}`);
      }
      seenKeys.add(normalized);
    } else {
      if (!isSafeString(rawKey, 128) || rawKey.trim().length === 0) {
        throw new Error(
          `${options.context}: returned row at index ${i} has invalid ${options.keyField}`
        );
      }
      const trimmed = rawKey.trim();
      if (seenKeys.has(trimmed)) {
        throw new Error(`${options.context}: returned duplicate ${options.keyField} at index ${i}`);
      }
      seenKeys.add(trimmed);
    }
  }
  return rows.length;
}

async function resolveValidItemIds(
  rateClient: RateSupabaseClient,
  itemIds: readonly string[]
): Promise<ReadonlySet<string>> {
  const uniqueIds = [...new Set(itemIds)].sort();
  const valid = new Set<string>();
  for (let i = 0; i < uniqueIds.length; i += DB_MASTER_IN_CHUNK_SIZE) {
    const idChunk = uniqueIds.slice(i, i + DB_MASTER_IN_CHUNK_SIZE);
    const { raw } = await awaitQueryResult(rateClient.from('items').select('id').in('id', idChunk));
    const rows = unwrapPostgrestArrayResponse<Record<string, unknown>>(
      raw,
      'Failed to validate item_id references in rate.items',
      { allowNoContent: false }
    );
    for (const row of rows) {
      const normalized = normalizeOptionalUuid(
        readRowPropOrThrow(row, 'id', 'Failed to validate item_id references in rate.items')
      );
      if (normalized) valid.add(normalized);
    }
  }
  return valid;
}

async function resolveValidMasterProductIds(
  rateClient: RateSupabaseClient,
  masterIds: readonly string[],
  options: { readonly physicalOnly?: boolean } = {}
): Promise<ReadonlySet<string>> {
  const uniqueIds = [...new Set(masterIds)].sort();
  const valid = new Set<string>();
  const selectCols = options.physicalOnly ? 'id, entity_type' : 'id';
  for (let i = 0; i < uniqueIds.length; i += DB_MASTER_IN_CHUNK_SIZE) {
    const idChunk = uniqueIds.slice(i, i + DB_MASTER_IN_CHUNK_SIZE);
    const { raw } = await awaitQueryResult(
      rateClient.from('master_products').select(selectCols).in('id', idChunk)
    );
    const rows = unwrapPostgrestArrayResponse<Record<string, unknown>>(
      raw,
      'Failed to validate master_product_id references in rate.master_products',
      { allowNoContent: false }
    );
    for (const row of rows) {
      if (options.physicalOnly) {
        const entityType = readRowPropOrThrow(
          row,
          'entity_type',
          'Failed to validate master_product_id references in rate.master_products'
        );
        if (isNonPhysicalEntityType(entityType)) {
          continue;
        }
      }
      const normalized = normalizeOptionalUuid(
        readRowPropOrThrow(
          row,
          'id',
          'Failed to validate master_product_id references in rate.master_products'
        )
      );
      if (normalized) valid.add(normalized);
    }
  }
  return valid;
}

function certificationKeysFromExistingRow(row: Record<string, unknown>): readonly string[] {
  const masterId = normalizeOptionalUuid(
    readRowPropOrThrow(row, 'master_product_id', 'rate.product_certifications pre-check')
  );
  const itemId = normalizeOptionalUuid(
    readRowPropOrThrow(row, 'item_id', 'rate.product_certifications pre-check')
  );
  if (masterId === null && itemId === null) return [];
  const certType = readRowPropOrThrow(row, 'cert_type', 'rate.product_certifications pre-check');
  if (typeof certType !== 'string' || !ALLOWED_DB_CERT_TYPES.has(certType)) return [];
  const certNumber = readRowPropOrThrow(
    row,
    'cert_number',
    'rate.product_certifications pre-check'
  );
  if (typeof certNumber !== 'string') return [];
  const normalizedNum = pgTrimUpperCertNumber(certNumber);
  if (!normalizedNum) return [];
  const keys = [[masterId ?? ZERO_UUID, itemId ?? ZERO_UUID, certType, normalizedNum].join('\0')];
  if (masterId !== null) {
    keys.push([masterId, certType, normalizedNum].join('\0'));
  }
  return keys;
}

async function resolveExistingGtinOwners(
  rateClient: RateSupabaseClient,
  gtinRows: readonly ProductIdentifierBackfillRow[],
  maxKeysetPages: number
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const ownersByCanonicalGtin = new Map<string, Set<string>>();
  if (gtinRows.length === 0) return ownersByCanonicalGtin;

  const lookupValues = new Set<string>();
  for (const row of gtinRows) {
    for (const candidate of expandEquivalentGtinNormalizedValues(row.normalized_value)) {
      lookupValues.add(candidate);
    }
  }
  const sortedLookupValues = [...lookupValues].sort();
  const gtinTypes = [...NUMERIC_DB_IDENTIFIER_TYPES];

  for (let i = 0; i < sortedLookupValues.length; i += DB_PRECHECK_IN_CHUNK_SIZE) {
    const valueChunk = sortedLookupValues.slice(i, i + DB_PRECHECK_IN_CHUNK_SIZE);
    let lastIdentifierId: string | null = null;
    let exhausted = false;
    for (let pageIndex = 0; pageIndex < maxKeysetPages; pageIndex += 1) {
      let query = rateClient
        .from('product_identifiers')
        .select('id, master_product_id, identifier_type, normalized_value')
        .in('identifier_type', gtinTypes)
        .in('normalized_value', valueChunk);
      if (lastIdentifierId !== null) {
        query = query.gt('id', lastIdentifierId);
      }
      const { raw } = await awaitQueryResult(query.order('id').limit(DB_FETCH_PAGE_SIZE));
      const existingRows = unwrapPostgrestArrayResponse<Record<string, unknown>>(
        raw,
        'Failed to pre-check existing GTINs in rate.product_identifiers',
        { allowNoContent: false, maxRows: DB_FETCH_PAGE_SIZE }
      );
      if (existingRows.length === 0) {
        exhausted = true;
        break;
      }
      const tailId = extractMonotonicUuidCursor(
        existingRows[existingRows.length - 1]!,
        lastIdentifierId,
        'rate.product_identifiers GTIN pre-check'
      );
      for (const existing of existingRows) {
        const existingMasterId = normalizeOptionalUuid(
          readRowPropOrThrow(
            existing,
            'master_product_id',
            'rate.product_identifiers GTIN pre-check'
          )
        );
        const rawType = readRowPropOrThrow(
          existing,
          'identifier_type',
          'rate.product_identifiers GTIN pre-check'
        );
        const rawVal = readRowPropOrThrow(
          existing,
          'normalized_value',
          'rate.product_identifiers GTIN pre-check'
        );
        const existingType = typeof rawType === 'string' ? rawType : '';
        const existingVal = typeof rawVal === 'string' ? rawVal.trim() : '';
        if (
          existingMasterId === null ||
          !NUMERIC_DB_IDENTIFIER_TYPES.has(existingType) ||
          !NUMERIC_GTIN_VALUE_RE.test(existingVal)
        ) {
          continue;
        }
        const canonical = canonicalizeGtin14(existingVal);
        let owners = ownersByCanonicalGtin.get(canonical);
        if (!owners) {
          owners = new Set<string>();
          ownersByCanonicalGtin.set(canonical, owners);
        }
        owners.add(existingMasterId);
      }
      lastIdentifierId = tailId;
      if (existingRows.length < DB_FETCH_PAGE_SIZE) {
        exhausted = true;
        break;
      }
    }
    if (!exhausted) {
      throw new Error(
        `rate.product_identifiers GTIN pre-check exceeded MAX_PAGES (${maxKeysetPages})`
      );
    }
  }

  return ownersByCanonicalGtin;
}

export interface SupabaseOriginBackfillRepositoryOptions {
  readonly maxKeysetPages?: number;
}

export interface DefaultSupabaseRepositoryOptions {
  readonly apply: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly createClientImpl?: (
    url: string,
    key: string,
    options?: { readonly auth?: { readonly persistSession?: boolean } }
  ) => unknown;
  readonly maxKeysetPages?: number;
}

function parseMaxKeysetPagesOption(rawMaxPages: unknown): number {
  if (rawMaxPages === undefined) {
    return DEFAULT_ORIGIN_BACKFILL_MAX_KEYSET_PAGES;
  }
  const bound = parseBoundedPositiveInt(
    rawMaxPages,
    'maxKeysetPages',
    1,
    MAX_ORIGIN_BACKFILL_KEYSET_PAGES
  );
  if (!bound.ok) {
    throw new RangeError(bound.error);
  }
  return bound.value;
}

function validateClientObjectShape(client: unknown, label: string): asserts client is object {
  if (typeof client !== 'object' || client === null || safeIsArray(client)) {
    throw new Error(`${label} requires a valid SupabaseClient`);
  }
  try {
    Object.getPrototypeOf(client);
  } catch {
    throw new Error(`${label} received an inaccessible SupabaseClient`);
  }
  if (hasOwnProtoKeyStrict(client) !== false) {
    throw new Error(`${label} received an invalid SupabaseClient`);
  }
}

function createRepositoryFromScopedRateClient(
  rateClient: RateSupabaseClient,
  maxKeysetPages: number
): OriginBackfillRepository {
  validateClientObjectShape(rateClient, 'Rate Supabase client');
  const fromRes = resolveObjectMethod<(table: string) => unknown>(rateClient, 'from');
  if (fromRes.threw) {
    throw new Error('Invalid Rate Supabase client: from property getter threw');
  }
  if (!fromRes.ok) {
    throw new Error('Rate Supabase client must expose a .from() method');
  }

  const fetchCrawledProductsForMasters = async (
    masterIds: readonly string[]
  ): Promise<readonly Record<string, unknown>[]> => {
    const uniqueIds = [...new Set(masterIds)].sort();
    if (uniqueIds.length === 0) return [];
    const hydrated: Record<string, unknown>[] = [];
    for (let i = 0; i < uniqueIds.length; i += DB_MASTER_IN_CHUNK_SIZE) {
      const idChunk = uniqueIds.slice(i, i + DB_MASTER_IN_CHUNK_SIZE);
      let lastSiblingId: string | null = null;
      let exhausted = false;
      for (let pageIndex = 0; pageIndex < maxKeysetPages; pageIndex += 1) {
        let query = rateClient
          .from('products')
          .select('id, cluster_id, item_id, title, description, attributes, url')
          .eq('origin', 'crawl')
          .in('cluster_id', idChunk);
        if (lastSiblingId !== null) {
          query = query.gt('id', lastSiblingId);
        }
        const { raw } = await awaitQueryResult(query.order('id').limit(DB_FETCH_PAGE_SIZE));
        const page = unwrapPostgrestArrayResponse<Record<string, unknown>>(
          raw,
          'Failed to read sibling rate.products for origin backfill',
          { allowNoContent: false, maxRows: DB_FETCH_PAGE_SIZE }
        );
        if (page.length === 0) {
          exhausted = true;
          break;
        }
        const tailId = extractMonotonicUuidCursor(
          page[page.length - 1]!,
          lastSiblingId,
          'Sibling rate.products'
        );
        hydrated.push(...page);
        lastSiblingId = tailId;
        if (page.length < DB_FETCH_PAGE_SIZE) {
          exhausted = true;
          break;
        }
      }
      if (!exhausted) {
        throw new Error(`Sibling rate.products exceeded MAX_PAGES (${maxKeysetPages})`);
      }
    }
    return hydrated;
  };

  const toProductListingRecord = (
    row: Record<string, unknown>,
    masterId: string,
    master: Record<string, unknown>
  ): OriginBackfillListingRecord => {
    const rawId = readRowPropOrThrow(row, 'id', 'rate.products');
    const rawItemId = readRowPropOrThrow(row, 'item_id', 'rate.products');
    const rawMasterItemId = readRowPropOrThrow(master, 'item_id', 'rate.master_products');
    const rawTitle = readRowPropOrThrow(row, 'title', 'rate.products');
    const rawDescription = readRowPropOrThrow(row, 'description', 'rate.products');
    const rawAttributes = readRowPropOrThrow(row, 'attributes', 'rate.products');
    const rawEntityType = readRowPropOrThrow(master, 'entity_type', 'rate.master_products');
    const rawBrand = readRowPropOrThrow(master, 'brand', 'rate.master_products');
    const rawUrl = readRowPropOrThrow(row, 'url', 'rate.products');
    return {
      id: typeof rawId === 'string' ? rawId : undefined,
      master_product_id: masterId,
      item_id: normalizeOptionalUuid(rawItemId) ?? normalizeOptionalUuid(rawMasterItemId),
      title: typeof rawTitle === 'string' ? rawTitle : null,
      brand: typeof rawBrand === 'string' ? rawBrand : null,
      description: typeof rawDescription === 'string' ? rawDescription : null,
      attributes:
        safeIsArray(rawAttributes) || isPlainAccessibleRecord(rawAttributes)
          ? (rawAttributes as OriginBackfillListingRecord['attributes'])
          : null,
      // Keep product records strictly separate from master specifications (which are emitted
      // as their own source_priority: 2 record) so differing listing vs master origins never
      // self-destruct into an intra-record ambiguous_origin rejection.
      specifications: null,
      entity_type: typeof rawEntityType === 'string' ? rawEntityType : null,
      source_url: normalizeSafeSourceUrl(rawUrl),
      source_priority: PRODUCT_LISTING_SOURCE_PRIORITY,
    };
  };

  const toMasterListingRecord = (
    masterId: string,
    master: Record<string, unknown>
  ): OriginBackfillListingRecord => {
    const rawItemId = readRowPropOrThrow(master, 'item_id', 'rate.master_products');
    const rawName = readRowPropOrThrow(master, 'name', 'rate.master_products');
    const rawBrand = readRowPropOrThrow(master, 'brand', 'rate.master_products');
    const rawDescription = readRowPropOrThrow(master, 'description', 'rate.master_products');
    const rawSpecs = readRowPropOrThrow(master, 'specifications', 'rate.master_products');
    const rawEntityType = readRowPropOrThrow(master, 'entity_type', 'rate.master_products');
    return {
      id: masterId,
      master_product_id: masterId,
      item_id: normalizeOptionalUuid(rawItemId),
      title: typeof rawName === 'string' ? rawName : null,
      brand: typeof rawBrand === 'string' ? rawBrand : null,
      description: typeof rawDescription === 'string' ? rawDescription : null,
      specifications: isPlainAccessibleRecord(rawSpecs)
        ? (rawSpecs as Readonly<Record<string, unknown>>)
        : null,
      entity_type: typeof rawEntityType === 'string' ? rawEntityType : null,
      source_url: null,
      source_priority: MASTER_SPEC_SOURCE_PRIORITY,
    };
  };

  return {
    async fetchListingRecords(
      options: OriginBackfillFetchOptions
    ): Promise<OriginBackfillFetchResult> {
      const bound = parseBoundedPositiveInt(options.limit, 'limit', 1, MAX_ORIGIN_BACKFILL_RECORDS);
      if (!bound.ok) {
        throw new RangeError(bound.error);
      }
      const limit = bound.value;

      let initialAfterProductId: string | null = null;
      if (options.afterProductId !== undefined && options.afterProductId !== null) {
        const normalized = normalizeOptionalUuid(options.afterProductId);
        if (normalized === null) {
          throw new RangeError('afterProductId must be a valid UUID');
        }
        initialAfterProductId = normalized;
      }

      let initialAfterMasterId: string | null = null;
      if (options.afterMasterId !== undefined && options.afterMasterId !== null) {
        const normalized = normalizeOptionalUuid(options.afterMasterId);
        if (normalized === null) {
          throw new RangeError('afterMasterId must be a valid UUID');
        }
        initialAfterMasterId = normalized;
      }

      const productRows: Record<string, unknown>[] = [];
      let lastProductId: string | null = initialAfterProductId;
      let productsExhausted = false;
      let primaryScanDone = false;

      for (
        let pageIndex = 0;
        pageIndex < maxKeysetPages && productRows.length < limit;
        pageIndex += 1
      ) {
        const remaining = limit - productRows.length;
        const pageSize = Math.min(DB_FETCH_PAGE_SIZE, remaining);
        let query = rateClient
          .from('products')
          .select('id, cluster_id, item_id, title, description, attributes, url')
          .eq('origin', 'crawl')
          .not('cluster_id', 'is', null);
        if (lastProductId !== null) {
          query = query.gt('id', lastProductId);
        }
        const { raw } = await awaitQueryResult(query.order('id').limit(pageSize));
        const page = unwrapPostgrestArrayResponse<Record<string, unknown>>(
          raw,
          'Failed to read rate.products for origin backfill',
          { allowNoContent: false, maxRows: pageSize }
        );
        if (page.length === 0) {
          productsExhausted = true;
          primaryScanDone = true;
          break;
        }

        const tailId = extractMonotonicUuidCursor(
          page[page.length - 1]!,
          lastProductId,
          'rate.products'
        );
        for (const row of page) {
          productRows.push(row);
        }
        lastProductId = tailId;
        if (page.length < pageSize) {
          productsExhausted = true;
          primaryScanDone = true;
          break;
        }
        if (productRows.length >= limit) {
          primaryScanDone = true;
          break;
        }
      }
      if (!primaryScanDone && productRows.length < limit) {
        throw new Error(`rate.products keyset pagination exceeded MAX_PAGES (${maxKeysetPages})`);
      }

      const masterIdsNeeded = new Set<string>();
      for (const row of productRows) {
        const masterId = normalizeOptionalUuid(
          readRowPropOrThrow(row, 'cluster_id', 'rate.products')
        );
        if (masterId) masterIdsNeeded.add(masterId);
      }

      const masterById = new Map<string, Record<string, unknown>>();
      const neededList = [...masterIdsNeeded].sort();
      for (let i = 0; i < neededList.length; i += DB_MASTER_IN_CHUNK_SIZE) {
        const idChunk = neededList.slice(i, i + DB_MASTER_IN_CHUNK_SIZE);
        const { raw } = await awaitQueryResult(
          rateClient
            .from('master_products')
            .select('id, item_id, name, brand, description, specifications, entity_type')
            .in('id', idChunk)
        );
        const rows = unwrapPostgrestArrayResponse<Record<string, unknown>>(
          raw,
          'Failed to read rate.master_products for origin backfill',
          { allowNoContent: false }
        );
        for (const master of rows) {
          const masterId = normalizeOptionalUuid(
            readRowPropOrThrow(master, 'id', 'rate.master_products')
          );
          if (masterId) masterById.set(masterId, master);
        }
      }

      const records: OriginBackfillListingRecord[] = [];
      const emittedMasterIds = new Set<string>();
      const emittedProductIds = new Set<string>();
      let skippedOrphanedProducts = 0;

      const validPrimaryProductRows: Array<{
        readonly row: Record<string, unknown>;
        readonly masterId: string;
        readonly master: Record<string, unknown>;
      }> = [];
      for (const row of productRows) {
        const masterId = normalizeOptionalUuid(
          readRowPropOrThrow(row, 'cluster_id', 'rate.products')
        );
        if (!masterId) continue;
        // rate.products.cluster_id FK to rate.master_products was added NOT VALID;
        // skip orphaned cluster_id rows so downstream writes never hit 23503.
        const master = masterById.get(masterId);
        if (!master) {
          skippedOrphanedProducts += 1;
          continue;
        }
        validPrimaryProductRows.push({ row, masterId, master });
      }

      // Hydrate ALL crawled sibling listings for every valid master referenced in this
      // page so master-level origin consensus is always computed over complete clusters
      // even when `--limit` splits a cluster's product IDs across runs.
      const validPrimaryMasterIds = [...masterById.keys()].sort();
      const hydratedPrimarySiblings = await fetchCrawledProductsForMasters(validPrimaryMasterIds);

      for (const { row, masterId, master } of validPrimaryProductRows) {
        const prodId = normalizeOptionalUuid(readRowPropOrThrow(row, 'id', 'rate.products'));
        if (prodId) {
          if (emittedProductIds.has(prodId)) continue;
          emittedProductIds.add(prodId);
        }
        records.push(toProductListingRecord(row, masterId, master));
      }
      for (const sibling of hydratedPrimarySiblings) {
        const masterId = normalizeOptionalUuid(
          readRowPropOrThrow(sibling, 'cluster_id', 'Sibling rate.products')
        );
        if (!masterId) continue;
        const master = masterById.get(masterId);
        if (!master) continue;
        const prodId = normalizeOptionalUuid(
          readRowPropOrThrow(sibling, 'id', 'Sibling rate.products')
        );
        if (prodId) {
          if (emittedProductIds.has(prodId)) continue;
          emittedProductIds.add(prodId);
        }
        records.push(toProductListingRecord(sibling, masterId, master));
      }
      for (const masterId of validPrimaryMasterIds) {
        const master = masterById.get(masterId);
        if (!master || emittedMasterIds.has(masterId)) continue;
        emittedMasterIds.add(masterId);
        records.push(toMasterListingRecord(masterId, master));
      }

      // If rate.products had fewer than `limit` valid linked rows, top up from rate.master_products
      // so catalogs with master-level specs/descriptions are still covered within `--limit`,
      // hydrating all crawled siblings for each top-up master to keep clusters complete.
      let lastMasterId: string | null = initialAfterMasterId;
      let mastersExhausted = false;
      if (records.length < limit) {
        let masterTopUpDone = false;
        for (
          let pageIndex = 0;
          pageIndex < maxKeysetPages && records.length < limit;
          pageIndex += 1
        ) {
          const pageSize = DB_FETCH_PAGE_SIZE;
          let query = rateClient
            .from('master_products')
            .select('id, item_id, name, brand, description, specifications, entity_type');
          if (lastMasterId !== null) {
            query = query.gt('id', lastMasterId);
          }
          const { raw } = await awaitQueryResult(query.order('id').limit(pageSize));
          const page = unwrapPostgrestArrayResponse<Record<string, unknown>>(
            raw,
            'Failed to page rate.master_products for origin backfill',
            { allowNoContent: false, maxRows: pageSize }
          );
          if (page.length === 0) {
            mastersExhausted = true;
            masterTopUpDone = true;
            break;
          }

          let hitLimitMidPage = false;
          let cursorRow: Record<string, unknown> = page[page.length - 1]!;
          const pageNewMasters: Array<{
            readonly masterId: string;
            readonly master: Record<string, unknown>;
          }> = [];
          const pageMasterById = new Map<string, Record<string, unknown>>();
          for (const master of page) {
            const masterId = normalizeOptionalUuid(
              readRowPropOrThrow(master, 'id', 'rate.master_products')
            );
            if (!masterId || emittedMasterIds.has(masterId)) continue;
            emittedMasterIds.add(masterId);
            pageNewMasters.push({ masterId, master });
            pageMasterById.set(masterId, master);
            if (records.length + pageNewMasters.length >= limit) {
              hitLimitMidPage = true;
              cursorRow = master;
              break;
            }
          }

          const tailId = extractMonotonicUuidCursor(
            cursorRow,
            lastMasterId,
            'rate.master_products'
          );

          if (pageNewMasters.length > 0) {
            const topUpSiblings = await fetchCrawledProductsForMasters(
              pageNewMasters.map(entry => entry.masterId)
            );
            for (const sibling of topUpSiblings) {
              const masterId = normalizeOptionalUuid(
                readRowPropOrThrow(sibling, 'cluster_id', 'Sibling rate.products')
              );
              if (!masterId) continue;
              const master = pageMasterById.get(masterId);
              if (!master) continue;
              const prodId = normalizeOptionalUuid(
                readRowPropOrThrow(sibling, 'id', 'Sibling rate.products')
              );
              if (prodId) {
                if (emittedProductIds.has(prodId)) continue;
                emittedProductIds.add(prodId);
              }
              records.push(toProductListingRecord(sibling, masterId, master));
            }
            for (const { masterId, master } of pageNewMasters) {
              records.push(toMasterListingRecord(masterId, master));
            }
          }

          lastMasterId = tailId;
          if (!hitLimitMidPage && page.length < pageSize) {
            mastersExhausted = true;
            masterTopUpDone = true;
            break;
          }
          if (hitLimitMidPage || records.length >= limit) {
            masterTopUpDone = true;
            break;
          }
        }
        if (!masterTopUpDone && records.length < limit) {
          throw new Error(
            `rate.master_products keyset pagination exceeded MAX_PAGES (${maxKeysetPages})`
          );
        }
      }

      return {
        records,
        nextAfterProductId: lastProductId,
        nextAfterMasterId: lastMasterId,
        productsExhausted,
        mastersExhausted,
        skippedOrphanedProducts,
      };
    },

    async upsertIdentifiers(
      rows: readonly ProductIdentifierBackfillRow[]
    ): Promise<OriginBackfillUpsertResult> {
      if (rows.length === 0) {
        return {
          attempted: 0,
          inserted: 0,
          skippedDuplicates: 0,
          skippedOrphaned: 0,
          skippedCrossMasterConflicts: 0,
        };
      }

      const validMasterIds = await resolveValidMasterProductIds(
        rateClient,
        rows.map(row => row.master_product_id)
      );
      let sanitizedRows: readonly ProductIdentifierBackfillRow[] = rows.filter(row =>
        validMasterIds.has(row.master_product_id.toLowerCase())
      );
      const skippedOrphaned = rows.length - sanitizedRows.length;
      if (sanitizedRows.length === 0) {
        return {
          attempted: rows.length,
          inserted: 0,
          skippedDuplicates: 0,
          skippedOrphaned,
          skippedCrossMasterConflicts: 0,
        };
      }

      // Guard against cross-master GTIN collisions both within the chunk and
      // against pre-existing rows in rate.product_identifiers (keyset-paginated).
      const gtinRows = sanitizedRows.filter(row =>
        NUMERIC_DB_IDENTIFIER_TYPES.has(row.identifier_type)
      );
      let skippedCrossMasterConflicts = 0;
      if (gtinRows.length > 0) {
        const chunkOwnersByCanonicalGtin = new Map<string, Set<string>>();
        for (const row of gtinRows) {
          const canonical = canonicalizeGtin14(row.normalized_value);
          let owners = chunkOwnersByCanonicalGtin.get(canonical);
          if (!owners) {
            owners = new Set<string>();
            chunkOwnersByCanonicalGtin.set(canonical, owners);
          }
          owners.add(row.master_product_id.toLowerCase());
        }

        const existingOwnersByCanonicalGtin = await resolveExistingGtinOwners(
          rateClient,
          gtinRows,
          maxKeysetPages
        );
        const nonConflictingRows: ProductIdentifierBackfillRow[] = [];
        for (const row of sanitizedRows) {
          if (!NUMERIC_DB_IDENTIFIER_TYPES.has(row.identifier_type)) {
            nonConflictingRows.push(row);
            continue;
          }
          const canonical = canonicalizeGtin14(row.normalized_value);
          const rowMasterId = row.master_product_id.toLowerCase();
          const chunkOwners = chunkOwnersByCanonicalGtin.get(canonical);
          if (chunkOwners && chunkOwners.size > 1) {
            skippedCrossMasterConflicts += 1;
            continue;
          }
          const existingOwners = existingOwnersByCanonicalGtin.get(canonical);
          let hasDifferentExistingMaster = false;
          if (existingOwners) {
            for (const ownerMasterId of existingOwners) {
              if (ownerMasterId !== rowMasterId) {
                hasDifferentExistingMaster = true;
                break;
              }
            }
          }
          if (hasDifferentExistingMaster) {
            skippedCrossMasterConflicts += 1;
            continue;
          }
          nonConflictingRows.push(row);
        }
        sanitizedRows = nonConflictingRows;
      }

      if (sanitizedRows.length === 0) {
        return {
          attempted: rows.length,
          inserted: 0,
          skippedDuplicates: 0,
          skippedOrphaned,
          skippedCrossMasterConflicts,
        };
      }

      const referencedItemIds = sanitizedRows
        .map(row => row.item_id)
        .filter((id): id is string => id !== null);
      if (referencedItemIds.length > 0) {
        const validItemIds = await resolveValidItemIds(rateClient, referencedItemIds);
        sanitizedRows = sanitizedRows.map(row =>
          row.item_id !== null && !validItemIds.has(row.item_id) ? { ...row, item_id: null } : row
        );
      }

      const failurePrefix = `Failed to upsert rate.product_identifiers chunk (${rows.length} row(s))`;
      const { raw } = await awaitQueryResult(
        rateClient
          .from('product_identifiers')
          .upsert([...sanitizedRows], {
            onConflict: PRODUCT_IDENTIFIERS_CONFLICT_TARGET,
            ignoreDuplicates: true,
          })
          .select('id')
      );
      const insertedRows = unwrapPostgrestArrayResponse<Record<string, unknown>>(
        raw,
        failurePrefix,
        {
          allowNoContent: false,
          allowCreated: true,
          maxRows: sanitizedRows.length,
        }
      );
      const inserted = validateReturnedWriteRows(insertedRows, {
        maxCount: sanitizedRows.length,
        keyField: 'id',
        requireUuid: false,
        context: failurePrefix,
      });
      return {
        attempted: rows.length,
        inserted,
        skippedDuplicates: Math.max(0, sanitizedRows.length - inserted),
        skippedOrphaned,
        skippedCrossMasterConflicts,
      };
    },

    async upsertCertifications(
      rows: readonly ProductCertificationBackfillRow[]
    ): Promise<OriginBackfillUpsertResult> {
      if (rows.length === 0) {
        return { attempted: 0, inserted: 0, skippedDuplicates: 0, skippedOrphaned: 0 };
      }

      // 1. Guard master_product_id and optional item_id foreign keys against dangling rows.
      const referencedMasterIds = rows
        .map(row => row.master_product_id)
        .filter((id): id is string => id !== null);
      let sanitizedRows: ProductCertificationBackfillRow[] = [...rows];
      if (referencedMasterIds.length > 0) {
        const validMasterIds = await resolveValidMasterProductIds(rateClient, referencedMasterIds);
        sanitizedRows = sanitizedRows.filter(
          row => row.master_product_id === null || validMasterIds.has(row.master_product_id)
        );
      }

      const referencedItemIds = sanitizedRows
        .map(row => row.item_id)
        .filter((id): id is string => id !== null);
      if (referencedItemIds.length > 0) {
        const validItemIds = await resolveValidItemIds(rateClient, referencedItemIds);
        sanitizedRows = sanitizedRows
          .map(row =>
            row.item_id !== null && !validItemIds.has(row.item_id) ? { ...row, item_id: null } : row
          )
          .filter(row => row.master_product_id !== null || row.item_id !== null);
      }

      const skippedOrphaned = rows.length - sanitizedRows.length;
      if (sanitizedRows.length === 0) {
        return {
          attempted: rows.length,
          inserted: 0,
          skippedDuplicates: 0,
          skippedOrphaned,
        };
      }

      // 2. Keyset-paginated pre-select of existing anchor rows because
      //    uq_rate_product_certifications_anchor_type_num is an expression unique index
      //    that PostgREST cannot target via `onConflict`, and unpaginated `.in()` could
      //    hit PostgREST's default 1000-row cap.
      const existingKeys = new Set<string>();
      const masterIds = [
        ...new Set(
          sanitizedRows.map(row => row.master_product_id).filter((id): id is string => id !== null)
        ),
      ].sort();
      for (let i = 0; i < masterIds.length; i += 100) {
        const idChunk = masterIds.slice(i, i + 100);
        let lastCertId: string | null = null;
        let exhausted = false;
        for (let pageIndex = 0; pageIndex < maxKeysetPages; pageIndex += 1) {
          let query = rateClient
            .from('product_certifications')
            .select('id, master_product_id, item_id, cert_type, cert_number')
            .in('master_product_id', idChunk);
          if (lastCertId !== null) {
            query = query.gt('id', lastCertId);
          }
          const { raw } = await awaitQueryResult(query.order('id').limit(DB_FETCH_PAGE_SIZE));
          const existingRows = unwrapPostgrestArrayResponse<Record<string, unknown>>(
            raw,
            'Failed to pre-check rate.product_certifications',
            { allowNoContent: false, maxRows: DB_FETCH_PAGE_SIZE }
          );
          if (existingRows.length === 0) {
            exhausted = true;
            break;
          }
          const tailId = extractMonotonicUuidCursor(
            existingRows[existingRows.length - 1]!,
            lastCertId,
            'rate.product_certifications pre-check'
          );
          for (const existing of existingRows) {
            for (const key of certificationKeysFromExistingRow(existing)) {
              existingKeys.add(key);
            }
          }
          lastCertId = tailId;
          if (existingRows.length < DB_FETCH_PAGE_SIZE) {
            exhausted = true;
            break;
          }
        }
        if (!exhausted) {
          throw new Error(
            `rate.product_certifications pre-check exceeded MAX_PAGES (${maxKeysetPages})`
          );
        }
      }

      const itemOnlyIds = [
        ...new Set(
          sanitizedRows
            .filter(row => row.master_product_id === null && row.item_id !== null)
            .map(row => row.item_id!)
        ),
      ].sort();
      for (let i = 0; i < itemOnlyIds.length; i += 100) {
        const idChunk = itemOnlyIds.slice(i, i + 100);
        let lastCertId: string | null = null;
        let exhausted = false;
        for (let pageIndex = 0; pageIndex < maxKeysetPages; pageIndex += 1) {
          let query = rateClient
            .from('product_certifications')
            .select('id, master_product_id, item_id, cert_type, cert_number')
            .is('master_product_id', null)
            .in('item_id', idChunk);
          if (lastCertId !== null) {
            query = query.gt('id', lastCertId);
          }
          const { raw } = await awaitQueryResult(query.order('id').limit(DB_FETCH_PAGE_SIZE));
          const existingRows = unwrapPostgrestArrayResponse<Record<string, unknown>>(
            raw,
            'Failed to pre-check item-anchored rate.product_certifications',
            { allowNoContent: false, maxRows: DB_FETCH_PAGE_SIZE }
          );
          if (existingRows.length === 0) {
            exhausted = true;
            break;
          }
          const tailId = extractMonotonicUuidCursor(
            existingRows[existingRows.length - 1]!,
            lastCertId,
            'item-anchored rate.product_certifications pre-check'
          );
          for (const existing of existingRows) {
            for (const key of certificationKeysFromExistingRow(existing)) {
              existingKeys.add(key);
            }
          }
          lastCertId = tailId;
          if (existingRows.length < DB_FETCH_PAGE_SIZE) {
            exhausted = true;
            break;
          }
        }
        if (!exhausted) {
          throw new Error(
            `item-anchored rate.product_certifications pre-check exceeded MAX_PAGES (${maxKeysetPages})`
          );
        }
      }

      // 3. Filter out pre-existing and within-chunk duplicates (both exact anchor and master-level).
      const missingRows: ProductCertificationBackfillRow[] = [];
      const seenBatchKeys = new Set<string>();
      for (const row of sanitizedRows) {
        const exactKey = certificationConflictKey(row);
        const masterKey = certificationMasterDedupKey(row);
        if (
          existingKeys.has(exactKey) ||
          existingKeys.has(masterKey) ||
          seenBatchKeys.has(exactKey) ||
          seenBatchKeys.has(masterKey)
        ) {
          continue;
        }
        seenBatchKeys.add(exactKey);
        seenBatchKeys.add(masterKey);
        missingRows.push(row);
      }

      if (missingRows.length === 0) {
        return {
          attempted: rows.length,
          inserted: 0,
          skippedDuplicates: sanitizedRows.length,
          skippedOrphaned,
        };
      }

      // 4. Bulk insert missing rows; fall back to row-by-row inserts on 23505 concurrent race.
      const bulkFailurePrefix = `Failed to insert rate.product_certifications chunk (${rows.length} row(s))`;
      const { raw: bulkRaw } = await awaitQueryResult(
        rateClient
          .from('product_certifications')
          .insert([...missingRows])
          .select('id')
      );
      const bulkRes = validatePostgrestArrayResponse<Record<string, unknown>>(bulkRaw, {
        allowNoContent: false,
        allowCreated: true,
        maxRows: missingRows.length,
      });
      if (bulkRes.ok) {
        const inserted = validateReturnedWriteRows(bulkRes.rows, {
          maxCount: missingRows.length,
          keyField: 'id',
          requireUuid: false,
          context: bulkFailurePrefix,
        });
        return {
          attempted: rows.length,
          inserted,
          skippedDuplicates: Math.max(0, sanitizedRows.length - inserted),
          skippedOrphaned,
        };
      }

      if (bulkRes.isProtocolError || !isUniqueViolationError(bulkRes.error)) {
        throw new Error(`${bulkFailurePrefix}: ${bulkRes.redactedMessage}`);
      }

      const fallbackFailurePrefix =
        'Failed to insert rate.product_certifications row during 23505 fallback';
      let inserted = 0;
      for (const row of missingRows) {
        const { raw: rowRaw } = await awaitQueryResult(
          rateClient.from('product_certifications').insert([row]).select('id')
        );
        const rowRes = validatePostgrestArrayResponse<Record<string, unknown>>(rowRaw, {
          allowNoContent: false,
          allowCreated: true,
          maxRows: 1,
        });
        if (rowRes.ok) {
          inserted += validateReturnedWriteRows(rowRes.rows, {
            maxCount: 1,
            keyField: 'id',
            requireUuid: false,
            context: fallbackFailurePrefix,
          });
          continue;
        }
        if (!rowRes.isProtocolError && isUniqueViolationError(rowRes.error)) {
          continue;
        }
        throw new Error(`${fallbackFailurePrefix}: ${rowRes.redactedMessage}`);
      }

      return {
        attempted: rows.length,
        inserted,
        skippedDuplicates: Math.max(0, sanitizedRows.length - inserted),
        skippedOrphaned,
      };
    },

    async upsertOriginProfiles(
      rows: readonly ProductOriginProfileBackfillRow[]
    ): Promise<OriginBackfillUpsertResult> {
      if (rows.length === 0) {
        return { attempted: 0, inserted: 0, skippedDuplicates: 0, skippedOrphaned: 0 };
      }

      const validMasterIds = await resolveValidMasterProductIds(
        rateClient,
        rows.map(row => row.master_product_id),
        { physicalOnly: true }
      );
      const sanitizedRows = rows.filter(row =>
        validMasterIds.has(row.master_product_id.toLowerCase())
      );
      const skippedOrphaned = rows.length - sanitizedRows.length;
      if (sanitizedRows.length === 0) {
        return {
          attempted: rows.length,
          inserted: 0,
          skippedDuplicates: 0,
          skippedOrphaned,
        };
      }

      const failurePrefix = `Failed to upsert rate.product_origin_profiles chunk (${rows.length} row(s))`;
      const { raw: upsertRaw } = await awaitQueryResult(
        rateClient
          .from('product_origin_profiles')
          .upsert([...sanitizedRows], {
            onConflict: PRODUCT_ORIGIN_PROFILES_CONFLICT_TARGET,
            ignoreDuplicates: true,
          })
          .select('master_product_id')
      );
      const upsertRes = validatePostgrestArrayResponse<Record<string, unknown>>(upsertRaw, {
        allowNoContent: false,
        allowCreated: true,
        maxRows: sanitizedRows.length,
      });
      if (!upsertRes.ok) {
        if (!upsertRes.isProtocolError) {
          const missingCode = getMissingRelationErrorCode(upsertRes.error);
          if (missingCode !== null) {
            throw new Error(
              `Table rate.product_origin_profiles is unavailable (${missingCode}): deploy migration DOS/DOS.Me#3059 (rate_product_origin_profiles) before running --apply`
            );
          }
        }
        throw new Error(`${failurePrefix}: ${upsertRes.redactedMessage}`);
      }

      const sanitizedMasterIdSet = new Set(
        sanitizedRows.map(row => row.master_product_id.toLowerCase())
      );
      const inserted = validateReturnedWriteRows(upsertRes.rows, {
        maxCount: sanitizedRows.length,
        keyField: 'master_product_id',
        requireUuid: true,
        allowedUuids: sanitizedMasterIdSet,
        context: failurePrefix,
      });
      return {
        attempted: rows.length,
        inserted,
        skippedDuplicates: Math.max(0, sanitizedRows.length - inserted),
        skippedOrphaned,
      };
    },
  };
}

/**
 * Creates an `OriginBackfillRepository` backed by Supabase `schema('rate')`.
 * Accepts either a root `SupabaseClient` (auto-scoped to `rate`) or an already
 * `rate`-scoped `RateSupabaseClient`.
 */
export function createSupabaseOriginBackfillRepository(
  client: SupabaseClient | RateSupabaseClient,
  options?: SupabaseOriginBackfillRepositoryOptions
): OriginBackfillRepository {
  validateClientObjectShape(client, 'createSupabaseOriginBackfillRepository');

  let maxKeysetPages = DEFAULT_ORIGIN_BACKFILL_MAX_KEYSET_PAGES;
  if (options !== undefined) {
    if (!isPlainAccessibleRecord(options)) {
      throw new TypeError('createSupabaseOriginBackfillRepository options must be a plain object');
    }
    const rawMaxPages = readOwnPropStrict(options, 'maxKeysetPages');
    if (rawMaxPages === OWN_PROP_THREW || rawMaxPages === OWN_PROP_WRITE_ONLY) {
      throw new TypeError('createSupabaseOriginBackfillRepository maxKeysetPages getter failed');
    }
    maxKeysetPages = parseMaxKeysetPagesOption(rawMaxPages);
  }

  const schemaRes = resolveObjectMethod<(name: 'rate') => unknown>(client, 'schema');
  if (schemaRes.threw) {
    throw new Error('Invalid Supabase client: schema property getter threw');
  }
  let rateClient: RateSupabaseClient;
  if (schemaRes.ok) {
    try {
      rateClient = schemaRes.fn('rate') as RateSupabaseClient;
    } catch (err) {
      throw new Error(
        `Failed to scope Supabase client to rate schema: ${redactSupabaseErrorMessage(err)}`
      );
    }
  } else if (schemaRes.found) {
    throw new Error('Invalid Supabase client: schema property must be a function');
  } else {
    rateClient = client as RateSupabaseClient;
  }

  return createRepositoryFromScopedRateClient(rateClient, maxKeysetPages);
}

function readValidatedEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  varName: string
): string | null {
  const raw = readOwnPropStrict(env, varName);
  if (raw === OWN_PROP_THREW) {
    throw new Error(`Invalid ${varName}: environment property getter threw`);
  }
  if (raw === OWN_PROP_WRITE_ONLY) {
    throw new Error(`Invalid ${varName}: environment property is a write-only accessor`);
  }
  if (raw === undefined || raw === '') {
    return null;
  }
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${varName}: expected string value`);
  }
  if (
    raw.length > MAX_PATH_LENGTH ||
    CONTROL_CHAR_RE.test(raw) ||
    ANY_WHITESPACE_RE.test(raw) ||
    hasLoneSurrogate(raw)
  ) {
    throw new Error(
      `Invalid ${varName}: must not contain control characters, whitespace, or lone surrogates`
    );
  }
  return raw;
}

export async function createDefaultSupabaseRepository(
  options: DefaultSupabaseRepositoryOptions
): Promise<OriginBackfillRepository> {
  if (!isPlainAccessibleRecord(options)) {
    throw new TypeError('createDefaultSupabaseRepository options must be a plain object');
  }
  const rawApply = readOwnPropStrict(options, 'apply');
  if (rawApply === OWN_PROP_THREW || rawApply === OWN_PROP_WRITE_ONLY) {
    throw new TypeError('createDefaultSupabaseRepository apply option getter failed');
  }
  if (typeof rawApply !== 'boolean') {
    throw new TypeError('createDefaultSupabaseRepository requires a boolean apply option');
  }
  const apply = rawApply;

  const rawEnv = readOwnPropStrict(options, 'env');
  if (rawEnv === OWN_PROP_THREW || rawEnv === OWN_PROP_WRITE_ONLY) {
    throw new TypeError('createDefaultSupabaseRepository env option getter failed');
  }
  const env: Readonly<Record<string, string | undefined>> =
    rawEnv === undefined ? process.env : (rawEnv as Readonly<Record<string, string | undefined>>);
  if (!isProcessEnvOrPlainRecord(env)) {
    throw new TypeError('createDefaultSupabaseRepository env must be a plain object');
  }

  const rawCreateClientImpl = readOwnPropStrict(options, 'createClientImpl');
  if (rawCreateClientImpl === OWN_PROP_THREW || rawCreateClientImpl === OWN_PROP_WRITE_ONLY) {
    throw new TypeError('createDefaultSupabaseRepository createClientImpl option getter failed');
  }
  if (rawCreateClientImpl !== undefined && typeof rawCreateClientImpl !== 'function') {
    throw new TypeError('createDefaultSupabaseRepository createClientImpl must be a function');
  }

  const rawMaxPages = readOwnPropStrict(options, 'maxKeysetPages');
  if (rawMaxPages === OWN_PROP_THREW || rawMaxPages === OWN_PROP_WRITE_ONLY) {
    throw new TypeError('createDefaultSupabaseRepository maxKeysetPages option getter failed');
  }
  const maxKeysetPages = parseMaxKeysetPagesOption(rawMaxPages);

  const rawUrl =
    readValidatedEnvValue(env, 'SUPABASE_URL') ??
    readValidatedEnvValue(env, 'NEXT_PUBLIC_SUPABASE_URL');
  const secretKey =
    readValidatedEnvValue(env, 'SUPABASE_SECRET_KEY') ??
    readValidatedEnvValue(env, 'SUPABASE_SERVICE_ROLE_KEY');
  const key = apply
    ? secretKey
    : (secretKey ??
      readValidatedEnvValue(env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY') ??
      readValidatedEnvValue(env, 'SUPABASE_ANON_KEY'));

  if (!rawUrl || !key) {
    throw new Error(
      apply
        ? 'Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment (required for --apply)'
        : 'Missing SUPABASE_URL or Supabase key in environment (required for --from-db)'
    );
  }

  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const createClientFn =
    (rawCreateClientImpl as DefaultSupabaseRepositoryOptions['createClientImpl']) ??
    (await import('@supabase/supabase-js')).createClient;

  let client: unknown;
  try {
    client = createClientFn(url, key, { auth: { persistSession: false } });
  } catch (err) {
    const redacted = redactSupabaseErrorMessage(err, [key]);
    throw new Error(`Failed to create Supabase client: ${redacted}`);
  }

  validateClientObjectShape(client, 'createDefaultSupabaseRepository');
  const schemaRes = resolveObjectMethod<(name: 'rate') => unknown>(client, 'schema');
  if (schemaRes.threw) {
    throw new Error('Invalid Supabase client: schema property getter threw');
  }
  if (!schemaRes.ok) {
    throw new Error('Invalid Supabase client: missing .schema() method');
  }

  let rateClient: unknown;
  try {
    rateClient = schemaRes.fn('rate');
  } catch (err) {
    const redacted = redactSupabaseErrorMessage(err, [key]);
    throw new Error(`Failed to scope Supabase client to rate schema: ${redacted}`);
  }

  return createRepositoryFromScopedRateClient(rateClient as RateSupabaseClient, maxKeysetPages);
}

// ---------------------------------------------------------------------------
// CLI argument parsing & execution
// ---------------------------------------------------------------------------

function looksLikeCliFlag(value: string): boolean {
  if (KNOWN_CLI_FLAGS.has(value)) return true;
  return KNOWN_CLI_FLAG_PREFIXES.some(prefix => value.startsWith(prefix));
}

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
  let afterProductId: string | null = null;
  let afterMasterId: string | null = null;
  let apply = false;
  let jsonOutPath: string | null = null;
  let compact = false;

  let seenInput = false;
  let seenFromDb = false;
  let seenLimit = false;
  let seenBatchSize = false;
  let seenAfterProductId = false;
  let seenAfterMasterId = false;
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
      if (looksLikeCliFlag(nextVal)) {
        return { ok: false, error: `${flagName} requires a value (got CLI flag ${nextVal})` };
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
    if (arg === '--after-product-id' || arg.startsWith('--after-product-id=')) {
      if (seenAfterProductId) {
        return { ok: false, error: '--after-product-id must not be repeated' };
      }
      const parsed = readFlagValue(arg, '--after-product-id', i);
      if (!parsed.ok) return parsed;
      const normalizedUuid = normalizeOptionalUuid(parsed.value);
      if (normalizedUuid === null) {
        return { ok: false, error: '--after-product-id must be a valid UUID' };
      }
      seenAfterProductId = true;
      afterProductId = normalizedUuid;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--after-master-id' || arg.startsWith('--after-master-id=')) {
      if (seenAfterMasterId) {
        return { ok: false, error: '--after-master-id must not be repeated' };
      }
      const parsed = readFlagValue(arg, '--after-master-id', i);
      if (!parsed.ok) return parsed;
      const normalizedUuid = normalizeOptionalUuid(parsed.value);
      if (normalizedUuid === null) {
        return { ok: false, error: '--after-master-id must be a valid UUID' };
      }
      seenAfterMasterId = true;
      afterMasterId = normalizedUuid;
      i = parsed.nextIndex;
      continue;
    }

    return { ok: false, error: `Unknown CLI argument: ${arg.slice(0, 64)}` };
  }

  if (!help) {
    if (inputPath !== null && fromDb) {
      return { ok: false, error: '--input and --from-db cannot be combined' };
    }
    if ((afterProductId !== null || afterMasterId !== null) && !fromDb) {
      return {
        ok: false,
        error: '--after-product-id and --after-master-id require --from-db',
      };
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
    afterProductId,
    afterMasterId,
    apply,
    jsonOutPath,
    compact,
  };
}

const CLI_HELP_TEXT = [
  'Usage: origin:backfill [options]',
  '',
  'Dry-run-by-default idempotent Phase 2.5 backfill writer for',
  'rate.product_identifiers, rate.product_certifications, and',
  'rate.product_origin_profiles (Zero-PII enforced).',
  '',
  'Options:',
  '  --input <path>             Read product listing records from a JSON snapshot/fixture file',
  '  --from-db                  Read crawled listings from rate.products / rate.master_products',
  '  --after-product-id <uuid>  Resume --from-db keyset scan after rate.products.id',
  '  --after-master-id <uuid>   Resume --from-db top-up scan after rate.master_products.id',
  `  --limit <n>                Cap number of records processed (1..${MAX_ORIGIN_BACKFILL_RECORDS}, default ${DEFAULT_ORIGIN_BACKFILL_DB_LIMIT} for --from-db)`,
  `  --batch-size <n>           Rows per upsert chunk (1..${MAX_ORIGIN_BACKFILL_BATCH_SIZE}, default ${DEFAULT_ORIGIN_BACKFILL_BATCH_SIZE})`,
  '  --apply                    Explicit opt-in to perform chunked database writes (default: dry-run)',
  '  --json-out <path>          Write the Zero-PII-audited summary JSON report to a file',
  '  --compact                  Emit single-line JSON on stdout',
  '  -h, --help                 Show this help text',
  '',
  'Concurrency:',
  '  Single-writer operation only: run at most one --apply writer at a time',
  '  against the same database (cross-master GTIN conflict pre-checks are not',
  '  serialized across concurrent --apply processes).',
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
  let nextAfterProductId: string | null = null;
  let nextAfterMasterId: string | null = null;
  let productsExhausted: boolean | null = null;
  let mastersExhausted: boolean | null = null;

  if (parsed.fromDb) {
    repository = await createRepository({ apply: parsed.apply });
    if (!repository.fetchListingRecords) {
      throw new Error('Configured OriginBackfillRepository does not support --from-db reads');
    }
    const dbLimit = parsed.limit ?? DEFAULT_ORIGIN_BACKFILL_DB_LIMIT;
    const fetched = await repository.fetchListingRecords({
      limit: dbLimit,
      afterProductId: parsed.afterProductId,
      afterMasterId: parsed.afterMasterId,
    });
    records = fetched.records;
    nextAfterProductId = fetched.nextAfterProductId;
    nextAfterMasterId = fetched.nextAfterMasterId;
    productsExhausted = fetched.productsExhausted;
    mastersExhausted = fetched.mastersExhausted;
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
  const slicedForProbes =
    !parsed.fromDb && effectiveLimit !== null
      ? sliceRecordsAtMasterClusterBoundary(records, effectiveLimit)
      : records;
  const rawPiiProbes = collectExtraRecordPiiProbes(slicedForProbes);

  const emitAuditedReport = (report: OriginBackfillPartialReport): void => {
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
  };

  try {
    const report = await runOriginBackfill(records, {
      apply: parsed.apply,
      batchSize: parsed.batchSize,
      limit: effectiveLimit,
      skipPlanLimitSlice: parsed.fromDb,
      afterProductId: parsed.afterProductId,
      afterMasterId: parsed.afterMasterId,
      nextAfterProductId,
      nextAfterMasterId,
      productsExhausted,
      mastersExhausted,
      inputSource,
      repository,
    });
    emitAuditedReport(report);
    return report;
  } catch (err) {
    if (err instanceof OriginBackfillExecutionError) {
      try {
        emitAuditedReport(err.partialReport);
      } catch {
        // Keep fail-closed stdout/file suppression while preserving OriginBackfillExecutionError.
      }
    }
    throw err;
  }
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
