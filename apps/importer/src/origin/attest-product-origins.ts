/**
 * Guarded DOS Chain product-origin attestation CLI and revocation outbox worker
 * (DOS/Rate#4699, consuming `@repo/shared-data/origin` from DOS/Rate#4696).
 *
 * Safety, Zero-PII, and determinism invariants:
 * - Dry-run by default (`apply = false`): never submits on-chain transactions
 *   and never writes to `rate.product_attestations` or
 *   `rate.product_attestation_revocation_outbox`.
 * - Guarded `--apply`: requires explicit `--expect <n>` matching the exact
 *   planned write count (attestations/supersedes in attest mode, or due jobs in
 *   `--drain-revocations` mode). Any mismatch aborts BEFORE any chain tx or DB
 *   write.
 * - Default network is DOS Chain Testnet (`testnet` / chainId `3939`); Mainnet
 *   (`mainnet` / chainId `7979`) requires an explicit `--chain mainnet` and a
 *   pinned/configured `schemaUid` before `--apply`.
 * - Deterministic certification deduplication & UTF-16 sorting prior to
 *   `buildOriginAttestationPayload` so `activeCertCount` and
 *   `evidence_bundle_hash` (`certBundleHash`) are 100% independent of DB row
 *   order.
 * - Fail-closed Zero-PII & Circular 86/2024/TT-BTC personal MST guard via
 *   `@repo/shared-data/origin`.
 * - Zero hardcoded private keys: reads signer credentials strictly from env
 *   only when `--apply` is active and never logs or emits secrets.
 * - Safe on import: CLI execution runs ONLY when this module is invoked
 *   directly.
 *
 * Usage:
 *   pnpm --filter @repo/crawlers origin:attest
 *   pnpm --filter @repo/crawlers origin:attest -- --chain testnet --limit 50
 *   pnpm --filter @repo/crawlers origin:attest -- --chain testnet --only slug-a,slug-b --apply --expect 2
 *   pnpm --filter @repo/crawlers origin:attest -- --chain testnet --category smartphones --limit 100
 *   pnpm --filter @repo/crawlers origin:attest -- --chain testnet --drain-revocations --apply --expect 3
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import {
  OriginAttestationValidationError,
  RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
  assertZeroPiiEvidence,
  buildOriginAttestationPayload,
  getDosChainConfig,
  keccak256Utf8,
  normalizeGtinQuery,
  normalizeHex32,
  type BuildOriginAttestationInput,
  type BuiltOriginAttestation,
  type DosChainId,
  type DosChainNetworkName,
  type Hex32,
  type HexAddress,
  type HexBytes2,
  type OriginAttestationCertificationInput,
  type OriginAttestationEasPayload,
  type ProductCertificationType,
  type ProductCertificationVerificationStatus,
  type ProductOriginProvenance,
} from '@repo/shared-data/origin';
import { STRICT_UUID_REGEX, resolveBackfillSupabaseTarget } from '../shopee/paging.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../shopee/types.js';

export const DEFAULT_ATTEST_CHAIN: DosChainNetworkName = 'testnet';
export const DEFAULT_ATTEST_LIMIT = 500;
export const MAX_ATTEST_LIMIT = 10_000;
export const MAX_ONLY_SLUGS = 500;
export const DEFAULT_REVOCATION_MAX_ATTEMPTS = 10;
export const DEFAULT_REVOCATION_BASE_BACKOFF_SECONDS = 60;
export const MAX_REVOCATION_BACKOFF_SECONDS = 3600;
export const MAX_LAST_ERROR_LENGTH = 1000;
export const DEFAULT_ATTESTATION_TTL_SECONDS = 365 * 24 * 60 * 60;

export const ZERO_ADDRESS: HexAddress = '0x0000000000000000000000000000000000000000';
export const ZERO_BYTES32: Hex32 =
  '0x0000000000000000000000000000000000000000000000000000000000000000';

export const EAS_ATTEST_SIGNATURE =
  'attest((bytes32,(address,uint64,bool,bytes32,bytes,uint256)))' as const;
export const EAS_REVOKE_SIGNATURE = 'revoke((bytes32,(bytes32,uint256)))' as const;

const MAX_CLI_ARGS = 64;
const MAX_PATH_LENGTH = 4096;
const MAX_SLUG_LENGTH = 200;
const DB_IN_CHUNK_SIZE = 200;

const utf8Encoder = new TextEncoder();

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]+/g;
const UNSIGNED_INT_RE = /^[0-9]+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,199}$/;
const ISO2_COUNTRY_RE = /^[A-Za-z]{2}$/;
const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES2_RE = /^0x[0-9a-fA-F]{4}$/;
const PRIVATE_KEY_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const URL_CREDENTIALS_RE = /https?:\/\/[^/\s@]{1,128}@/gi;
const EMAIL_REDACT_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g;

const PII_ERROR_CODES: ReadonlySet<string> = new Set([
  'PII_FIELD_NOT_ALLOWED',
  'PII_VALUE_NOT_ALLOWED',
  'PERSONAL_MST_CCCD_NOT_ALLOWED',
]);

const ELIGIBLE_PROVENANCES: ReadonlySet<string> = new Set<ProductOriginProvenance>([
  'brand_official',
  'authorized_distributor',
  'regulatory_registry',
]);

const ELIGIBLE_CERT_STATUSES: ReadonlySet<string> = new Set<ProductCertificationVerificationStatus>(
  ['authority_matched', 'brand_attested']
);

const CERT_STATUS_TRUST_RANK: Readonly<Record<string, number>> = {
  authority_matched: 4,
  brand_attested: 3,
  format_valid: 2,
  expired: 1,
  revoked: 0,
};

const PROVENANCE_TRUST_RANK: Readonly<Record<string, number>> = {
  regulatory_registry: 4,
  brand_official: 3,
  authorized_distributor: 2,
  community_verified: 1,
  open_catalog: 0,
};

const IDENTIFIER_TYPE_PRIORITY: Readonly<Record<string, number>> = {
  gtin14: 5,
  ean13: 4,
  jan: 3,
  upc_a: 2,
  ean8: 1,
};

const KNOWN_CLI_FLAGS: ReadonlySet<string> = new Set([
  '--help',
  '-h',
  '--apply',
  '--drain-revocations',
  '--compact',
  '--chain',
  '--expect',
  '--only',
  '--limit',
  '--category',
  '--dos-org-id',
  '--schema-uid',
  '--json-out',
]);

const KNOWN_CLI_FLAG_PREFIXES: readonly string[] = [
  '--chain=',
  '--expect=',
  '--only=',
  '--limit=',
  '--category=',
  '--dos-org-id=',
  '--schema-uid=',
  '--json-out=',
];

// =============================================================================
// Public Data Contracts
// =============================================================================

export interface ProductOriginProfileInput {
  readonly countryOfOrigin: string | null;
  readonly originStatus: string;
  readonly provenance: string;
  readonly verifiedAt?: string | null;
}

export interface ProductIdentifierInput {
  readonly identifierType: string;
  readonly identifierValue: string;
  readonly normalizedValue: string;
  readonly provenance: string;
  readonly countryOfOrigin?: string | null;
  readonly verifiedAt?: string | null;
}

export interface ProductCertificationInput {
  readonly certType: string;
  readonly certNumber: string;
  readonly issuingAuthority: string;
  readonly verificationStatus: string;
  readonly provenance: string;
  readonly holderName?: string | null;
  readonly issuedAt?: string | null;
  readonly expiresAt?: string | null;
  readonly officialLookupUrl?: string | null;
}

export interface ExistingActiveAttestation {
  readonly id: string;
  readonly attestationUid: Hex32;
  readonly chainId: DosChainId;
  readonly schemaUid: Hex32;
  readonly evidenceBundleHash: Hex32;
  readonly status: string;
  readonly expiresAt: string | null;
}

export interface ProductAttestationCandidate {
  readonly masterProductId: string;
  readonly slug: string;
  readonly categorySlug?: string | null;
  readonly entityType?: string | null;
  readonly status?: string | null;
  readonly dosOrgId?: string | null;
  readonly enterpriseTaxId?: string | null;
  readonly originProfile: ProductOriginProfileInput | null;
  readonly identifiers: readonly ProductIdentifierInput[];
  readonly certifications: readonly ProductCertificationInput[];
  readonly existingActiveAttestation?: ExistingActiveAttestation | null;
  readonly verifiedAt?: number | Date;
  readonly expirationTime?: number | Date;
}

export type AttestationSkipReason =
  | 'not_published'
  | 'non_physical_entity'
  | 'zero_pii_rejected'
  | 'unresolved_origin_profile'
  | 'missing_valid_gtin'
  | 'no_eligible_certifications'
  | 'missing_dos_org_id'
  | 'validation_failed'
  | 'already_attested_unchanged';

export interface PlannedAttestationSupersedeMeta {
  readonly attestationId: string;
  readonly attestationUid: Hex32;
  readonly previousEvidenceBundleHash: Hex32;
}

export interface PlannedAttestationAction {
  readonly kind: 'attest' | 'supersede';
  readonly masterProductId: string;
  readonly slug: string;
  readonly built: BuiltOriginAttestation;
  readonly encodedData: `0x${string}`;
  readonly calldata: `0x${string}` | null;
  readonly supersedes?: PlannedAttestationSupersedeMeta;
}

export interface PlannedAttestationSkip {
  readonly masterProductId: string;
  readonly slug: string;
  readonly reason: AttestationSkipReason;
  readonly errorCode?: string;
}

export interface ProductAttestationPlan {
  readonly chain: DosChainNetworkName;
  readonly chainId: DosChainId;
  readonly contractAddress: HexAddress;
  readonly schemaUid: Hex32 | null;
  readonly totalCandidates: number;
  readonly actions: readonly PlannedAttestationAction[];
  readonly skips: readonly PlannedAttestationSkip[];
  readonly counts: {
    readonly total: number;
    readonly attest: number;
    readonly supersede: number;
    readonly executable: number;
    readonly skip_unchanged: number;
    readonly skip_zero_pii: number;
    readonly skip_ineligible: number;
    readonly skip_validation: number;
  };
}

export interface EasAttestTxRequest {
  readonly chainId: DosChainId;
  readonly contractAddress: HexAddress;
  readonly schemaUid: Hex32;
  readonly recipient: HexAddress;
  readonly expirationTime: number;
  readonly revocable: true;
  readonly refUid: Hex32;
  readonly encodedData: `0x${string}`;
  readonly calldata: `0x${string}`;
  readonly payload: OriginAttestationEasPayload;
}

export interface EasAttestTxReceipt {
  readonly attestationUid: Hex32;
  readonly txHash: Hex32;
  readonly blockNumber?: number;
}

export interface EasRevokeTxRequest {
  readonly chainId: DosChainId;
  readonly contractAddress: HexAddress;
  readonly schemaUid: Hex32;
  readonly attestationUid: Hex32;
  readonly calldata: `0x${string}`;
}

export interface EasRevokeTxReceipt {
  readonly txHash: Hex32;
  readonly blockNumber?: number;
}

export interface DosChainAttestationTransport {
  readonly attest: (request: EasAttestTxRequest) => Promise<EasAttestTxReceipt>;
  readonly revoke: (request: EasRevokeTxRequest) => Promise<EasRevokeTxReceipt>;
}

export interface ProductAttestationDbInsertRow {
  readonly master_product_id: string;
  readonly chain_id: DosChainId;
  readonly schema_uid: Hex32;
  readonly attestation_uid: Hex32;
  readonly evidence_bundle_hash: Hex32;
  readonly canonical_jcs_bytes: string;
  readonly tx_hash: Hex32;
  readonly verifier_tier: 1 | 2 | 3;
  readonly active_cert_count: number;
  readonly status: 'active';
  readonly expires_at: string | null;
}

export interface RevocationOutboxJob {
  readonly id: string;
  readonly attestationId: string;
  readonly chainId: DosChainId;
  readonly schemaUid: Hex32;
  readonly attestationUid: Hex32;
  readonly revocationReason: 'superseded' | 'regulatory_revoked';
  readonly evidenceHash: Hex32 | null;
  readonly status: 'pending' | 'processing' | 'completed' | 'failed';
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
}

export interface FetchAttestationCandidatesOptions {
  readonly chainId: DosChainId;
  readonly limit: number;
  readonly onlySlugs?: readonly string[];
  readonly categorySlug?: string | null;
}

export interface FetchPendingRevocationsOptions {
  readonly chainId: DosChainId;
  readonly limit: number;
  readonly nowIso: string;
}

export interface OriginAttestationRepository {
  readonly fetchCandidates: (
    options: FetchAttestationCandidatesOptions
  ) => Promise<readonly ProductAttestationCandidate[]>;
  readonly insertAttestation: (
    row: ProductAttestationDbInsertRow
  ) => Promise<{ readonly id: string }>;
  readonly markAttestationSuperseded: (params: {
    readonly attestationId: string;
    readonly supersededByUid: Hex32;
    readonly revokedAt: string;
  }) => Promise<void>;
  readonly enqueueRevocationOutbox: (params: {
    readonly attestationId: string;
    readonly chainId: DosChainId;
    readonly schemaUid: Hex32;
    readonly attestationUid: Hex32;
    readonly revocationReason: 'superseded' | 'regulatory_revoked';
    readonly evidenceHash: Hex32 | null;
  }) => Promise<void>;
  readonly fetchPendingRevocations: (
    options: FetchPendingRevocationsOptions
  ) => Promise<readonly RevocationOutboxJob[]>;
  readonly markRevocationCompleted: (params: {
    readonly id: string;
    readonly revocationTxHash: Hex32;
    readonly processedAt: string;
    readonly attemptCount: number;
  }) => Promise<void>;
  readonly recordRevocationFailure: (params: {
    readonly id: string;
    readonly status: 'pending' | 'failed';
    readonly attemptCount: number;
    readonly nextAttemptAt: string;
    readonly lastError: string;
  }) => Promise<void>;
}

export interface PlanProductAttestationsOptions {
  readonly chain?: DosChainNetworkName;
  readonly schemaUid?: Hex32 | null;
  readonly dosOrgId?: string | null;
  readonly recipient?: HexAddress;
  readonly now?: number | Date;
  readonly defaultTtlSeconds?: number;
}

export interface RunProductAttestationsOptions extends PlanProductAttestationsOptions {
  readonly apply?: boolean;
  readonly expect?: number | null;
  readonly limit?: number;
  readonly onlySlugs?: readonly string[];
  readonly categorySlug?: string | null;
}

export interface RunRevocationDrainOptions {
  readonly chain?: DosChainNetworkName;
  readonly apply?: boolean;
  readonly expect?: number | null;
  readonly limit?: number;
  readonly now?: number | Date;
  readonly maxAttempts?: number;
  readonly baseBackoffSeconds?: number;
}

export interface AttestationExecutionRecord {
  readonly kind: 'attest' | 'supersede';
  readonly masterProductId: string;
  readonly slug: string;
  readonly attestationUid: Hex32;
  readonly txHash: Hex32;
  readonly evidenceBundleHash: Hex32;
  readonly supersededUid?: Hex32;
}

export interface AttestationExecutionFailure {
  readonly masterProductId: string;
  readonly slug: string;
  readonly message: string;
}

export interface ProductAttestationRunReport {
  readonly workflow: 'attest';
  readonly status: 'ok' | 'partial_failure';
  readonly mode: 'dry_run' | 'apply';
  readonly apply: boolean;
  readonly chain: DosChainNetworkName;
  readonly chain_id: DosChainId;
  readonly schema_uid: Hex32 | null;
  readonly expect: number | null;
  readonly filters: {
    readonly only_slugs: readonly string[];
    readonly category_slug: string | null;
    readonly limit: number;
  };
  readonly counts: ProductAttestationPlan['counts'];
  readonly writes: {
    readonly chain_tx_submitted: number;
    readonly attestations_inserted: number;
    readonly attestations_superseded: number;
    readonly revocations_enqueued: number;
    readonly failures: number;
  };
  readonly executed: readonly AttestationExecutionRecord[];
  readonly failures: readonly AttestationExecutionFailure[];
  readonly skips: readonly PlannedAttestationSkip[];
}

export interface RevocationDrainExecutionRecord {
  readonly outboxId: string;
  readonly attestationUid: Hex32;
  readonly revocationReason: 'superseded' | 'regulatory_revoked';
  readonly revocationTxHash: Hex32;
  readonly attemptCount: number;
}

export interface RevocationDrainFailureRecord {
  readonly outboxId: string;
  readonly attestationUid: Hex32;
  readonly status: 'pending' | 'failed';
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
  readonly lastError: string;
}

export interface RevocationDrainRunReport {
  readonly workflow: 'drain_revocations';
  readonly status: 'ok' | 'partial_failure';
  readonly mode: 'dry_run' | 'apply';
  readonly apply: boolean;
  readonly chain: DosChainNetworkName;
  readonly chain_id: DosChainId;
  readonly expect: number | null;
  readonly limit: number;
  readonly counts: {
    readonly due_jobs: number;
    readonly completed: number;
    readonly retried: number;
    readonly failed_terminal: number;
  };
  readonly writes: {
    readonly chain_tx_submitted: number;
    readonly outbox_completed: number;
    readonly outbox_failed_updates: number;
  };
  readonly completed: readonly RevocationDrainExecutionRecord[];
  readonly failures: readonly RevocationDrainFailureRecord[];
}

export type AttestOriginWorkerReport = ProductAttestationRunReport | RevocationDrainRunReport;

export class AttestationExpectMismatchError extends Error {
  public readonly expected: number | null;
  public readonly actual: number;
  public readonly workflow: 'attest' | 'drain_revocations';

  constructor(
    workflow: 'attest' | 'drain_revocations',
    expected: number | null,
    actual: number,
    message?: string
  ) {
    super(
      message ??
        (expected === null
          ? `--apply requires explicit --expect <n> (planned ${workflow} operations: ${actual})`
          : `--expect mismatch for ${workflow}: expected ${expected}, but planned ${actual}; aborting before any chain tx or DB write`)
    );
    this.name = 'AttestationExpectMismatchError';
    this.expected = expected;
    this.actual = actual;
    this.workflow = workflow;
  }
}

export type AttestCliArgsResult =
  | {
      readonly ok: true;
      readonly help: boolean;
      readonly chain: DosChainNetworkName;
      readonly apply: boolean;
      readonly expect: number | null;
      readonly onlySlugs: readonly string[];
      readonly limit: number;
      readonly categorySlug: string | null;
      readonly drainRevocations: boolean;
      readonly dosOrgId: string | null;
      readonly schemaUid: Hex32 | null;
      readonly jsonOutPath: string | null;
      readonly compact: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface AttestOriginCliDependencies {
  readonly createRepository?: (options: {
    readonly apply: boolean;
  }) => Promise<OriginAttestationRepository>;
  readonly createTransport?: (options: {
    readonly chain: DosChainNetworkName;
    readonly apply: boolean;
  }) => Promise<DosChainAttestationTransport>;
  readonly writeStdout?: (chunk: string) => void;
  readonly writeFileSync?: (filePath: string, data: string, encoding: BufferEncoding) => void;
  readonly mkdirSync?: (dirPath: string, options: { recursive: boolean }) => void;
  readonly statSync?: (filePath: string) => { isDirectory(): boolean };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}

// =============================================================================
// Safety & Sanitization Helpers
// =============================================================================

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

function compareUtf16(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i += 1) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function normalizeOptionalUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_UUID_REGEX.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function parseBoundedInt(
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

function resolveNowUnixSeconds(now?: number | Date): number {
  if (now === undefined) return Math.floor(Date.now() / 1000);
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new RangeError('now must be a valid positive Date');
    }
    return Math.floor(ms / 1000);
  }
  if (typeof now !== 'number' || !Number.isSafeInteger(now) || now <= 0) {
    throw new RangeError('now must be a positive integer Unix timestamp in seconds');
  }
  return now;
}

/**
 * Sanitizes an error message before storing in `last_error` or printing to
 * logs/reports: strips control chars, redacts URL credentials, emails, and any
 * explicit secret strings, and caps length to `MAX_LAST_ERROR_LENGTH` (1000).
 */
export function sanitizeAttestationErrorMessage(
  err: unknown,
  secretsToRedact: readonly string[] = []
): string {
  let raw = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  for (const secret of secretsToRedact) {
    if (secret && secret.length >= 8) {
      raw = raw.split(secret).join('[REDACTED]');
    }
  }
  let cleaned = raw
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .replace(URL_CREDENTIALS_RE, 'https://[REDACTED]@')
    .replace(EMAIL_REDACT_RE, '[REDACTED_EMAIL]')
    .trim();

  if (!cleaned) cleaned = 'Unknown error';
  if (cleaned.length > MAX_LAST_ERROR_LENGTH) {
    cleaned = cleaned.slice(0, MAX_LAST_ERROR_LENGTH);
  }
  return cleaned;
}

// =============================================================================
// Pure TypeScript Solidity ABI Encoders for EAS `attest` / `revoke`
// =============================================================================

function padLeftHex64(hexNoPrefix: string): string {
  if (hexNoPrefix.length > 64) {
    throw new RangeError(`ABI word overflow: ${hexNoPrefix.length} hex chars`);
  }
  return hexNoPrefix.padStart(64, '0');
}

function padRightHex64(hexNoPrefix: string): string {
  if (hexNoPrefix.length > 64) {
    throw new RangeError(`ABI word overflow: ${hexNoPrefix.length} hex chars`);
  }
  return hexNoPrefix.padEnd(64, '0');
}

function encodeUint256Word(value: bigint | number): string {
  const big = typeof value === 'bigint' ? value : BigInt(value);
  if (big < 0n) {
    throw new RangeError('ABI uint256 value must be non-negative');
  }
  return padLeftHex64(big.toString(16));
}

function encodeBytes32Word(hex32: Hex32): string {
  const normalized = normalizeHex32(hex32);
  if (!normalized) {
    throw new RangeError('ABI bytes32 value must be a valid 32-byte 0x-prefixed hex string');
  }
  return normalized.slice(2);
}

function encodeAddressWord(address: HexAddress): string {
  if (typeof address !== 'string' || !HEX_ADDRESS_RE.test(address)) {
    throw new RangeError('ABI address value must be a valid 20-byte 0x-prefixed hex string');
  }
  return padLeftHex64(address.slice(2).toLowerCase());
}

function encodeBytes2Word(hexBytes2: HexBytes2): string {
  if (typeof hexBytes2 !== 'string' || !HEX_BYTES2_RE.test(hexBytes2)) {
    throw new RangeError('ABI bytes2 value must be a valid 2-byte 0x-prefixed hex string');
  }
  return padRightHex64(hexBytes2.slice(2).toLowerCase());
}

function bytesToHexNoPrefix(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: `0x${string}`): Uint8Array {
  const raw = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (raw.length % 2 !== 0) {
    throw new RangeError('Hex string must have even length');
  }
  const out = new Uint8Array(raw.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new RangeError('Invalid hex byte');
    }
    out[i] = byte;
  }
  return out;
}

function encodeDynamicBytes(bytes: Uint8Array): string {
  const lenWord = encodeUint256Word(bytes.length);
  if (bytes.length === 0) return lenWord;
  const hex = bytesToHexNoPrefix(bytes);
  const paddedHexLen = Math.ceil(hex.length / 64) * 64;
  return lenWord + hex.padEnd(paddedHexLen, '0');
}

/**
 * Computes the 4-byte Solidity function selector (`0x` + 8 lowercase hex chars)
 * using `@repo/shared-data/origin`'s pure Keccak-256 implementation.
 */
export function computeFunctionSelector(signature: string): `0x${string}` {
  return keccak256Utf8(signature).slice(0, 10) as `0x${string}`;
}

/**
 * ABI-encodes the `rate.product.origin.v1` EAS schema payload:
 * `(bytes32 masterProductHash, string gtin14, bytes2 originCountry,
 *   bytes32 certBundleHash, bytes32 issuerOrgHash, uint8 verifierTier,
 *   uint8 activeCertCount, uint64 verifiedAt)`.
 */
export function encodeOriginAttestationSchemaData(
  payload: OriginAttestationEasPayload
): `0x${string}` {
  const gtinBytes = utf8Encoder.encode(payload.gtin14);
  const headSizeBytes = 8 * 32; // 256 bytes = 0x100
  const words = [
    encodeBytes32Word(payload.masterProductHash),
    encodeUint256Word(headSizeBytes),
    encodeBytes2Word(payload.originCountryBytes2),
    encodeBytes32Word(payload.certBundleHash),
    encodeBytes32Word(payload.issuerOrgHash),
    encodeUint256Word(payload.verifierTier),
    encodeUint256Word(payload.activeCertCount),
    encodeUint256Word(payload.verifiedAt),
    encodeDynamicBytes(gtinBytes),
  ];
  return `0x${words.join('')}` as `0x${string}`;
}

/**
 * ABI-encodes an EAS `attest((bytes32,(address,uint64,bool,bytes32,bytes,uint256)))`
 * call payload.
 */
export function encodeEasAttestCalldata(params: {
  readonly schemaUid: Hex32;
  readonly recipient: HexAddress;
  readonly expirationTime: number;
  readonly revocable: boolean;
  readonly refUid: Hex32;
  readonly encodedData: `0x${string}`;
  readonly value?: bigint;
}): `0x${string}` {
  const selector = computeFunctionSelector(EAS_ATTEST_SIGNATURE);
  const dataBytes = hexToBytes(params.encodedData);

  // Outer tuple `AttestationRequest(bytes32 schema, AttestationRequestData data)`:
  // Dynamic because `data` contains dynamic `bytes`.
  const outerOffset = encodeUint256Word(32);
  const schemaWord = encodeBytes32Word(params.schemaUid);
  const innerTupleOffset = encodeUint256Word(64);

  // Inner tuple `AttestationRequestData`:
  // (address recipient, uint64 expirationTime, bool revocable, bytes32 refUID, bytes data, uint256 value)
  const recipientWord = encodeAddressWord(params.recipient);
  const expirationWord = encodeUint256Word(params.expirationTime);
  const revocableWord = encodeUint256Word(params.revocable ? 1 : 0);
  const refUidWord = encodeBytes32Word(params.refUid);
  const dataOffsetWord = encodeUint256Word(6 * 32); // 192 bytes = 0xc0
  const valueWord = encodeUint256Word(params.value ?? 0n);
  const dataTail = encodeDynamicBytes(dataBytes);

  return `${selector}${outerOffset}${schemaWord}${innerTupleOffset}${recipientWord}${expirationWord}${revocableWord}${refUidWord}${dataOffsetWord}${valueWord}${dataTail}` as `0x${string}`;
}

/**
 * ABI-encodes an EAS `revoke((bytes32,(bytes32,uint256)))` call payload.
 */
export function encodeEasRevokeCalldata(params: {
  readonly schemaUid: Hex32;
  readonly attestationUid: Hex32;
  readonly value?: bigint;
}): `0x${string}` {
  const selector = computeFunctionSelector(EAS_REVOKE_SIGNATURE);
  const schemaWord = encodeBytes32Word(params.schemaUid);
  const uidWord = encodeBytes32Word(params.attestationUid);
  const valueWord = encodeUint256Word(params.value ?? 0n);
  return `${selector}${schemaWord}${uidWord}${valueWord}` as `0x${string}`;
}

// =============================================================================
// Deterministic Certification Deduplication & GTIN Selection
// =============================================================================

function parseIsoTimeMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareCertificationPriority(
  a: ProductCertificationInput,
  b: ProductCertificationInput
): number {
  const statusDiff =
    (CERT_STATUS_TRUST_RANK[b.verificationStatus] ?? -1) -
    (CERT_STATUS_TRUST_RANK[a.verificationStatus] ?? -1);
  if (statusDiff !== 0) return statusDiff;

  const provDiff =
    (PROVENANCE_TRUST_RANK[b.provenance] ?? -1) - (PROVENANCE_TRUST_RANK[a.provenance] ?? -1);
  if (provDiff !== 0) return provDiff;

  const aExp = parseIsoTimeMs(a.expiresAt);
  const bExp = parseIsoTimeMs(b.expiresAt);
  if (aExp !== null && bExp !== null && aExp !== bExp) {
    return bExp - aExp;
  }
  if (aExp !== null && bExp === null) return -1;
  if (aExp === null && bExp !== null) return 1;

  const numDiff = compareUtf16(a.certNumber.trim(), b.certNumber.trim());
  if (numDiff !== 0) return numDiff;

  const authDiff = compareUtf16(a.issuingAuthority.trim(), b.issuingAuthority.trim());
  if (authDiff !== 0) return authDiff;

  const holderDiff = compareUtf16((a.holderName ?? '').trim(), (b.holderName ?? '').trim());
  if (holderDiff !== 0) return holderDiff;

  return compareUtf16((a.officialLookupUrl ?? '').trim(), (b.officialLookupUrl ?? '').trim());
}

/**
 * Deduplicates certifications by canonical `(certType, certNumber, issuingAuthority)`
 * preferring higher-trust `verificationStatus` (and `provenance` / later expiry
 * as tie-breakers) and sorts the result deterministically in UTF-16 code-unit
 * order so `activeCertCount` and `evidence_bundle_hash` are 100% independent of
 * DB row order.
 */
export function deduplicateAndSortCertifications(
  certifications: readonly ProductCertificationInput[]
): readonly OriginAttestationCertificationInput[] {
  const byKey = new Map<string, ProductCertificationInput>();

  for (const cert of certifications) {
    if (!cert || typeof cert !== 'object') continue;
    const certType = typeof cert.certType === 'string' ? cert.certType.trim() : '';
    const certNumber = typeof cert.certNumber === 'string' ? cert.certNumber.trim() : '';
    const issuingAuthority =
      typeof cert.issuingAuthority === 'string' ? cert.issuingAuthority.trim() : '';
    const key = `${certType}|${certNumber.toUpperCase()}|${issuingAuthority.toUpperCase()}`;

    const existing = byKey.get(key);
    if (!existing || compareCertificationPriority(cert, existing) < 0) {
      byKey.set(key, cert);
    }
  }

  const deduped = [...byKey.values()];
  deduped.sort((a, b) => {
    const typeDiff = compareUtf16(a.certType.trim(), b.certType.trim());
    if (typeDiff !== 0) return typeDiff;
    const numDiff = compareUtf16(a.certNumber.trim(), b.certNumber.trim());
    if (numDiff !== 0) return numDiff;
    return compareUtf16(a.issuingAuthority.trim(), b.issuingAuthority.trim());
  });

  return deduped.map(cert => ({
    certType: cert.certType.trim() as ProductCertificationType,
    certNumber: cert.certNumber.trim(),
    issuingAuthority: cert.issuingAuthority.trim(),
    verificationStatus: cert.verificationStatus.trim() as ProductCertificationVerificationStatus,
    provenance: cert.provenance.trim() as ProductOriginProvenance,
    holderName: cert.holderName ?? null,
    issuedAt: cert.issuedAt ?? null,
    expiresAt: cert.expiresAt ?? null,
    officialLookupUrl: cert.officialLookupUrl ?? null,
  }));
}

function selectBestGtin14(identifiers: readonly ProductIdentifierInput[]): string | null {
  const candidates: Array<{
    readonly gtin14: string;
    readonly provRank: number;
    readonly typeRank: number;
  }> = [];

  for (const id of identifiers) {
    if (!id || typeof id !== 'object') continue;
    const raw = id.normalizedValue || id.identifierValue;
    const check = normalizeGtinQuery(raw);
    if (!check.ok) continue;
    candidates.push({
      gtin14: check.normalized.padStart(14, '0'),
      provRank: PROVENANCE_TRUST_RANK[id.provenance] ?? 0,
      typeRank: IDENTIFIER_TYPE_PRIORITY[id.identifierType] ?? 0,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (b.provRank !== a.provRank) return b.provRank - a.provRank;
    if (b.typeRank !== a.typeRank) return b.typeRank - a.typeRank;
    return compareUtf16(a.gtin14, b.gtin14);
  });

  return candidates[0]!.gtin14;
}

// =============================================================================
// Pure Deterministic Attestation Planner
// =============================================================================

/**
 * Pure, deterministic planner that transforms fetched product candidates into
 * validated EAS attestation/supersede actions and fail-closed skip records
 * without performing any network or database writes.
 */
export function planProductOriginAttestations(
  candidates: readonly ProductAttestationCandidate[],
  options: PlanProductAttestationsOptions = {}
): ProductAttestationPlan {
  const chain: DosChainNetworkName = options.chain ?? DEFAULT_ATTEST_CHAIN;
  const config = getDosChainConfig(chain);
  const schemaUid =
    options.schemaUid !== undefined ? options.schemaUid : config.registeredSchemaUid;
  const recipient: HexAddress = options.recipient ?? ZERO_ADDRESS;
  const nowSec = resolveNowUnixSeconds(options.now);
  const defaultTtlSeconds = options.defaultTtlSeconds ?? DEFAULT_ATTESTATION_TTL_SECONDS;

  const actions: PlannedAttestationAction[] = [];
  const skips: PlannedAttestationSkip[] = [];

  let attestCount = 0;
  let supersedeCount = 0;
  let skipUnchanged = 0;
  let skipZeroPii = 0;
  let skipIneligible = 0;
  let skipValidation = 0;

  // Deterministic ordering by masterProductId so planner output never depends on input order.
  const sortedCandidates = [...candidates].sort((a, b) =>
    compareUtf16(a.masterProductId.toLowerCase(), b.masterProductId.toLowerCase())
  );

  for (const candidate of sortedCandidates) {
    const masterId = candidate.masterProductId.trim().toLowerCase();
    const slug = candidate.slug.trim();

    if (candidate.status && candidate.status !== 'published') {
      skips.push({ masterProductId: masterId, slug, reason: 'not_published' });
      skipIneligible += 1;
      continue;
    }

    if (
      candidate.entityType &&
      candidate.entityType.trim().toLowerCase() !== '' &&
      candidate.entityType.trim().toLowerCase() !== 'product'
    ) {
      skips.push({ masterProductId: masterId, slug, reason: 'non_physical_entity' });
      skipIneligible += 1;
      continue;
    }

    // Fail-closed Zero-PII & Circular 86/2024 personal MST scan across all raw
    // candidate evidence fields before any filtering occurs.
    try {
      assertZeroPiiEvidence({
        originProfile: candidate.originProfile,
        identifiers: candidate.identifiers,
        certifications: candidate.certifications,
        ...(candidate.enterpriseTaxId !== undefined
          ? { enterpriseTaxId: candidate.enterpriseTaxId }
          : {}),
      });
    } catch (err) {
      if (err instanceof OriginAttestationValidationError && PII_ERROR_CODES.has(err.code)) {
        skips.push({
          masterProductId: masterId,
          slug,
          reason: 'zero_pii_rejected',
          errorCode: err.code,
        });
        skipZeroPii += 1;
        continue;
      }
      skips.push({
        masterProductId: masterId,
        slug,
        reason: 'validation_failed',
        errorCode: err instanceof OriginAttestationValidationError ? err.code : 'INVALID_INPUT',
      });
      skipValidation += 1;
      continue;
    }

    const originCountry = candidate.originProfile?.countryOfOrigin?.trim().toUpperCase() ?? null;
    if (
      !candidate.originProfile ||
      candidate.originProfile.originStatus !== 'resolved' ||
      !originCountry ||
      !ISO2_COUNTRY_RE.test(originCountry)
    ) {
      skips.push({ masterProductId: masterId, slug, reason: 'unresolved_origin_profile' });
      skipIneligible += 1;
      continue;
    }

    const gtin14 = selectBestGtin14(candidate.identifiers);
    if (!gtin14) {
      skips.push({ masterProductId: masterId, slug, reason: 'missing_valid_gtin' });
      skipIneligible += 1;
      continue;
    }

    const dedupedCerts = deduplicateAndSortCertifications(candidate.certifications);
    const eligibleCerts = dedupedCerts.filter(
      cert =>
        ELIGIBLE_CERT_STATUSES.has(cert.verificationStatus) &&
        ELIGIBLE_PROVENANCES.has(cert.provenance)
    );

    if (eligibleCerts.length === 0) {
      skips.push({ masterProductId: masterId, slug, reason: 'no_eligible_certifications' });
      skipIneligible += 1;
      continue;
    }

    const dosOrgId = candidate.dosOrgId ?? options.dosOrgId ?? null;
    if (!dosOrgId) {
      skips.push({ masterProductId: masterId, slug, reason: 'missing_dos_org_id' });
      skipIneligible += 1;
      continue;
    }

    const hasCertExpiry = eligibleCerts.some(
      cert => typeof cert.expiresAt === 'string' && cert.expiresAt.trim().length > 0
    );
    const fallbackExpirationTime =
      candidate.expirationTime !== undefined
        ? candidate.expirationTime
        : hasCertExpiry
          ? undefined
          : nowSec + defaultTtlSeconds;

    const payloadInput: BuildOriginAttestationInput = {
      masterProductId: masterId,
      gtin14,
      originCountry,
      dosOrgId,
      ...(candidate.enterpriseTaxId !== undefined
        ? { enterpriseTaxId: candidate.enterpriseTaxId }
        : {}),
      certifications: eligibleCerts,
      ...(candidate.verifiedAt !== undefined ? { verifiedAt: candidate.verifiedAt } : {}),
      ...(fallbackExpirationTime !== undefined ? { expirationTime: fallbackExpirationTime } : {}),
      now: nowSec,
    };

    let built: BuiltOriginAttestation;
    try {
      built = buildOriginAttestationPayload(payloadInput);
    } catch (err) {
      if (err instanceof OriginAttestationValidationError) {
        if (PII_ERROR_CODES.has(err.code)) {
          skips.push({
            masterProductId: masterId,
            slug,
            reason: 'zero_pii_rejected',
            errorCode: err.code,
          });
          skipZeroPii += 1;
        } else {
          skips.push({
            masterProductId: masterId,
            slug,
            reason: 'validation_failed',
            errorCode: err.code,
          });
          skipValidation += 1;
        }
        continue;
      }
      skips.push({
        masterProductId: masterId,
        slug,
        reason: 'validation_failed',
        errorCode: 'UNKNOWN_VALIDATION_ERROR',
      });
      skipValidation += 1;
      continue;
    }

    const existing = candidate.existingActiveAttestation;
    const matchesSameChainActive =
      existing !== null &&
      existing !== undefined &&
      existing.status === 'active' &&
      existing.chainId === config.chainId;

    if (
      matchesSameChainActive &&
      existing.evidenceBundleHash.toLowerCase() === built.payload.certBundleHash.toLowerCase()
    ) {
      skips.push({
        masterProductId: masterId,
        slug,
        reason: 'already_attested_unchanged',
      });
      skipUnchanged += 1;
      continue;
    }

    const encodedData = encodeOriginAttestationSchemaData(built.payload);
    const calldata =
      schemaUid !== null
        ? encodeEasAttestCalldata({
            schemaUid,
            recipient,
            expirationTime: built.easHeader.expirationTime,
            revocable: true,
            refUid: matchesSameChainActive ? existing.attestationUid : ZERO_BYTES32,
            encodedData,
          })
        : null;

    if (matchesSameChainActive) {
      actions.push({
        kind: 'supersede',
        masterProductId: masterId,
        slug,
        built,
        encodedData,
        calldata,
        supersedes: {
          attestationId: existing.id,
          attestationUid: existing.attestationUid,
          previousEvidenceBundleHash: existing.evidenceBundleHash,
        },
      });
      supersedeCount += 1;
    } else {
      actions.push({
        kind: 'attest',
        masterProductId: masterId,
        slug,
        built,
        encodedData,
        calldata,
      });
      attestCount += 1;
    }
  }

  return {
    chain,
    chainId: config.chainId,
    contractAddress: config.contracts.DOSAttester,
    schemaUid,
    totalCandidates: sortedCandidates.length,
    actions,
    skips,
    counts: {
      total: sortedCandidates.length,
      attest: attestCount,
      supersede: supersedeCount,
      executable: actions.length,
      skip_unchanged: skipUnchanged,
      skip_zero_pii: skipZeroPii,
      skip_ineligible: skipIneligible,
      skip_validation: skipValidation,
    },
  };
}

// =============================================================================
// Attestation Runner & Revocation Outbox Worker
// =============================================================================

export async function runProductOriginAttestations(
  options: RunProductAttestationsOptions,
  deps: {
    readonly repository: OriginAttestationRepository;
    readonly transport?: DosChainAttestationTransport;
    readonly secretsToRedact?: readonly string[];
  }
): Promise<ProductAttestationRunReport> {
  const apply = options.apply === true;
  const chain: DosChainNetworkName = options.chain ?? DEFAULT_ATTEST_CHAIN;
  const config = getDosChainConfig(chain);
  const limit = options.limit ?? DEFAULT_ATTEST_LIMIT;
  const onlySlugs = options.onlySlugs ?? [];
  const categorySlug = options.categorySlug ?? null;
  const recipient: HexAddress = options.recipient ?? ZERO_ADDRESS;
  const nowSec = resolveNowUnixSeconds(options.now);
  const nowIso = new Date(nowSec * 1000).toISOString();

  const candidates = await deps.repository.fetchCandidates({
    chainId: config.chainId,
    limit,
    onlySlugs: onlySlugs.length > 0 ? onlySlugs : undefined,
    categorySlug,
  });

  const plan = planProductOriginAttestations(candidates, {
    chain,
    schemaUid: options.schemaUid,
    dosOrgId: options.dosOrgId,
    recipient,
    now: nowSec,
    defaultTtlSeconds: options.defaultTtlSeconds,
  });

  if (!apply) {
    return {
      workflow: 'attest',
      status: 'ok',
      mode: 'dry_run',
      apply: false,
      chain,
      chain_id: config.chainId,
      schema_uid: plan.schemaUid,
      expect: options.expect ?? null,
      filters: {
        only_slugs: onlySlugs,
        category_slug: categorySlug,
        limit,
      },
      counts: plan.counts,
      writes: {
        chain_tx_submitted: 0,
        attestations_inserted: 0,
        attestations_superseded: 0,
        revocations_enqueued: 0,
        failures: 0,
      },
      executed: [],
      failures: [],
      skips: plan.skips,
    };
  }

  // Guard 1: --expect <n> is mandatory and must match exact planned executable count.
  if (options.expect === undefined || options.expect === null) {
    throw new AttestationExpectMismatchError('attest', null, plan.actions.length);
  }
  if (options.expect !== plan.actions.length) {
    throw new AttestationExpectMismatchError('attest', options.expect, plan.actions.length);
  }

  // Guard 2: Schema UID must be pinned/configured before submitting any on-chain tx.
  const schemaUid = plan.schemaUid;
  if (!schemaUid || !normalizeHex32(schemaUid)) {
    throw new Error(
      `Cannot --apply on DOS Chain ${chain} (${config.chainId}) without a registered 32-byte schemaUid`
    );
  }

  if (!deps.transport) {
    throw new Error('DosChainAttestationTransport is required when --apply is enabled');
  }

  const executed: AttestationExecutionRecord[] = [];
  const failures: AttestationExecutionFailure[] = [];
  let chainTxSubmitted = 0;
  let attestationsInserted = 0;
  let attestationsSuperseded = 0;
  let revocationsEnqueued = 0;

  for (const action of plan.actions) {
    const refUid = action.supersedes ? action.supersedes.attestationUid : ZERO_BYTES32;
    const calldata =
      action.calldata ??
      encodeEasAttestCalldata({
        schemaUid,
        recipient,
        expirationTime: action.built.easHeader.expirationTime,
        revocable: true,
        refUid,
        encodedData: action.encodedData,
      });

    try {
      const receipt = await deps.transport.attest({
        chainId: config.chainId,
        contractAddress: config.contracts.DOSAttester,
        schemaUid,
        recipient,
        expirationTime: action.built.easHeader.expirationTime,
        revocable: true,
        refUid,
        encodedData: action.encodedData,
        calldata,
        payload: action.built.payload,
      });
      chainTxSubmitted += 1;

      const attestationUid = normalizeHex32(receipt.attestationUid);
      const txHash = normalizeHex32(receipt.txHash);
      if (!attestationUid || !txHash) {
        throw new Error('Chain transport returned invalid 32-byte attestationUid or txHash');
      }

      const expiresAtIso = new Date(action.built.easHeader.expirationTime * 1000).toISOString();

      await deps.repository.insertAttestation({
        master_product_id: action.masterProductId,
        chain_id: config.chainId,
        schema_uid: schemaUid,
        attestation_uid: attestationUid,
        evidence_bundle_hash: action.built.payload.certBundleHash,
        canonical_jcs_bytes: action.built.canonicalJcsJson,
        tx_hash: txHash,
        verifier_tier: action.built.payload.verifierTier,
        active_cert_count: action.built.payload.activeCertCount,
        status: 'active',
        expires_at: expiresAtIso,
      });
      attestationsInserted += 1;

      if (action.kind === 'supersede' && action.supersedes) {
        await deps.repository.markAttestationSuperseded({
          attestationId: action.supersedes.attestationId,
          supersededByUid: attestationUid,
          revokedAt: nowIso,
        });
        attestationsSuperseded += 1;

        await deps.repository.enqueueRevocationOutbox({
          attestationId: action.supersedes.attestationId,
          chainId: config.chainId,
          schemaUid,
          attestationUid: action.supersedes.attestationUid,
          revocationReason: 'superseded',
          evidenceHash: action.built.payload.certBundleHash,
        });
        revocationsEnqueued += 1;
      }

      executed.push({
        kind: action.kind,
        masterProductId: action.masterProductId,
        slug: action.slug,
        attestationUid,
        txHash,
        evidenceBundleHash: action.built.payload.certBundleHash,
        ...(action.supersedes ? { supersededUid: action.supersedes.attestationUid } : {}),
      });
    } catch (err) {
      failures.push({
        masterProductId: action.masterProductId,
        slug: action.slug,
        message: sanitizeAttestationErrorMessage(err, deps.secretsToRedact),
      });
    }
  }

  return {
    workflow: 'attest',
    status: failures.length > 0 ? 'partial_failure' : 'ok',
    mode: 'apply',
    apply: true,
    chain,
    chain_id: config.chainId,
    schema_uid: schemaUid,
    expect: options.expect,
    filters: {
      only_slugs: onlySlugs,
      category_slug: categorySlug,
      limit,
    },
    counts: plan.counts,
    writes: {
      chain_tx_submitted: chainTxSubmitted,
      attestations_inserted: attestationsInserted,
      attestations_superseded: attestationsSuperseded,
      revocations_enqueued: revocationsEnqueued,
      failures: failures.length,
    },
    executed,
    failures,
    skips: plan.skips,
  };
}

/**
 * Drains pending due jobs from `rate.product_attestation_revocation_outbox`.
 * Dry-run by default; requires `--apply --expect <n>` before any chain revoke
 * tx or outbox status update.
 */
export async function runRevocationOutboxDrain(
  options: RunRevocationDrainOptions,
  deps: {
    readonly repository: OriginAttestationRepository;
    readonly transport?: DosChainAttestationTransport;
    readonly secretsToRedact?: readonly string[];
  }
): Promise<RevocationDrainRunReport> {
  const apply = options.apply === true;
  const chain: DosChainNetworkName = options.chain ?? DEFAULT_ATTEST_CHAIN;
  const config = getDosChainConfig(chain);
  const limit = options.limit ?? DEFAULT_ATTEST_LIMIT;
  const nowSec = resolveNowUnixSeconds(options.now);
  const nowIso = new Date(nowSec * 1000).toISOString();
  const maxAttempts = options.maxAttempts ?? DEFAULT_REVOCATION_MAX_ATTEMPTS;
  const baseBackoffSeconds = options.baseBackoffSeconds ?? DEFAULT_REVOCATION_BASE_BACKOFF_SECONDS;

  const dueJobs = await deps.repository.fetchPendingRevocations({
    chainId: config.chainId,
    limit,
    nowIso,
  });

  if (!apply) {
    return {
      workflow: 'drain_revocations',
      status: 'ok',
      mode: 'dry_run',
      apply: false,
      chain,
      chain_id: config.chainId,
      expect: options.expect ?? null,
      limit,
      counts: {
        due_jobs: dueJobs.length,
        completed: 0,
        retried: 0,
        failed_terminal: 0,
      },
      writes: {
        chain_tx_submitted: 0,
        outbox_completed: 0,
        outbox_failed_updates: 0,
      },
      completed: [],
      failures: [],
    };
  }

  if (options.expect === undefined || options.expect === null) {
    throw new AttestationExpectMismatchError('drain_revocations', null, dueJobs.length);
  }
  if (options.expect !== dueJobs.length) {
    throw new AttestationExpectMismatchError('drain_revocations', options.expect, dueJobs.length);
  }
  if (!deps.transport) {
    throw new Error('DosChainAttestationTransport is required when --apply is enabled');
  }

  const completed: RevocationDrainExecutionRecord[] = [];
  const failures: RevocationDrainFailureRecord[] = [];
  let chainTxSubmitted = 0;
  let outboxCompleted = 0;
  let outboxFailedUpdates = 0;
  let retriedCount = 0;
  let failedTerminalCount = 0;

  for (const job of dueJobs) {
    const nextAttemptCount = job.attemptCount + 1;
    const calldata = encodeEasRevokeCalldata({
      schemaUid: job.schemaUid,
      attestationUid: job.attestationUid,
    });

    try {
      const receipt = await deps.transport.revoke({
        chainId: config.chainId,
        contractAddress: config.contracts.DOSAttester,
        schemaUid: job.schemaUid,
        attestationUid: job.attestationUid,
        calldata,
      });
      chainTxSubmitted += 1;

      const revocationTxHash = normalizeHex32(receipt.txHash);
      if (!revocationTxHash) {
        throw new Error('Chain transport returned invalid 32-byte revocation txHash');
      }

      await deps.repository.markRevocationCompleted({
        id: job.id,
        revocationTxHash,
        processedAt: nowIso,
        attemptCount: nextAttemptCount,
      });
      outboxCompleted += 1;

      completed.push({
        outboxId: job.id,
        attestationUid: job.attestationUid,
        revocationReason: job.revocationReason,
        revocationTxHash,
        attemptCount: nextAttemptCount,
      });
    } catch (err) {
      const lastError = sanitizeAttestationErrorMessage(err, deps.secretsToRedact);
      const isTerminal = nextAttemptCount >= maxAttempts;
      const nextStatus: 'pending' | 'failed' = isTerminal ? 'failed' : 'pending';
      const backoffSeconds = Math.min(
        baseBackoffSeconds * 2 ** Math.min(job.attemptCount, 10),
        MAX_REVOCATION_BACKOFF_SECONDS
      );
      const nextAttemptAt = new Date((nowSec + backoffSeconds) * 1000).toISOString();

      await deps.repository.recordRevocationFailure({
        id: job.id,
        status: nextStatus,
        attemptCount: nextAttemptCount,
        nextAttemptAt,
        lastError,
      });
      outboxFailedUpdates += 1;
      if (isTerminal) {
        failedTerminalCount += 1;
      } else {
        retriedCount += 1;
      }

      failures.push({
        outboxId: job.id,
        attestationUid: job.attestationUid,
        status: nextStatus,
        attemptCount: nextAttemptCount,
        nextAttemptAt,
        lastError,
      });
    }
  }

  return {
    workflow: 'drain_revocations',
    status: failures.length > 0 ? 'partial_failure' : 'ok',
    mode: 'apply',
    apply: true,
    chain,
    chain_id: config.chainId,
    expect: options.expect,
    limit,
    counts: {
      due_jobs: dueJobs.length,
      completed: completed.length,
      retried: retriedCount,
      failed_terminal: failedTerminalCount,
    },
    writes: {
      chain_tx_submitted: chainTxSubmitted,
      outbox_completed: outboxCompleted,
      outbox_failed_updates: outboxFailedUpdates,
    },
    completed,
    failures,
  };
}

// =============================================================================
// Supabase Repository Adapter (`rate.*`)
// =============================================================================

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

export function createSupabaseOriginAttestationRepository(
  client: SupabaseClient
): OriginAttestationRepository {
  const rateDb: RateSupabaseClient = scopeSupabaseToRate(client);

  return {
    async fetchCandidates(options) {
      let categoryId: string | null = null;
      if (options.categorySlug) {
        const { data: catRow, error: catErr } = await rateDb
          .from('categories')
          .select('id,slug')
          .eq('slug', options.categorySlug)
          .maybeSingle();
        if (catErr) {
          throw new Error(
            `Failed to resolve category "${options.categorySlug}": ${catErr.message}`
          );
        }
        if (!catRow || typeof catRow.id !== 'string') {
          return [];
        }
        categoryId = catRow.id;
      }

      let masterQuery = rateDb
        .from('master_products')
        .select('id,slug,entity_type,status,category_id')
        .eq('status', 'published')
        .order('id', { ascending: true })
        .limit(options.limit);

      if (categoryId) {
        masterQuery = masterQuery.eq('category_id', categoryId);
      }
      if (options.onlySlugs && options.onlySlugs.length > 0) {
        masterQuery = masterQuery.in('slug', [...options.onlySlugs]);
      }

      const { data: masters, error: masterErr } = await masterQuery;
      if (masterErr) {
        throw new Error(`Failed to fetch published master_products: ${masterErr.message}`);
      }
      if (!masters || masters.length === 0) {
        return [];
      }

      const masterIds = masters.map(m => String(m.id));
      const profilesByMaster = new Map<string, ProductOriginProfileInput>();
      const identifiersByMaster = new Map<string, ProductIdentifierInput[]>();
      const certsByMaster = new Map<string, ProductCertificationInput[]>();
      const activeAttestByMaster = new Map<string, ExistingActiveAttestation>();

      for (const idChunk of chunkArray(masterIds, DB_IN_CHUNK_SIZE)) {
        const [profilesRes, identifiersRes, certsRes, attestRes] = await Promise.all([
          rateDb
            .from('product_origin_profiles')
            .select('master_product_id,country_of_origin,origin_status,provenance,verified_at')
            .in('master_product_id', idChunk),
          rateDb
            .from('product_identifiers')
            .select(
              'master_product_id,identifier_type,identifier_value,normalized_value,provenance,country_of_origin,verified_at'
            )
            .in('master_product_id', idChunk),
          rateDb
            .from('product_certifications')
            .select(
              'master_product_id,cert_type,cert_number,issuing_authority,verification_status,provenance,holder_name,issued_at,expires_at,official_lookup_url'
            )
            .in('master_product_id', idChunk),
          rateDb
            .from('product_attestations')
            .select(
              'id,master_product_id,chain_id,schema_uid,attestation_uid,evidence_bundle_hash,status,expires_at,created_at'
            )
            .in('master_product_id', idChunk)
            .eq('chain_id', options.chainId)
            .eq('status', 'active')
            .order('created_at', { ascending: false }),
        ]);

        if (profilesRes.error) {
          throw new Error(`Failed to fetch product_origin_profiles: ${profilesRes.error.message}`);
        }
        if (identifiersRes.error) {
          throw new Error(`Failed to fetch product_identifiers: ${identifiersRes.error.message}`);
        }
        if (certsRes.error) {
          throw new Error(`Failed to fetch product_certifications: ${certsRes.error.message}`);
        }
        if (attestRes.error) {
          throw new Error(`Failed to fetch product_attestations: ${attestRes.error.message}`);
        }

        for (const row of profilesRes.data ?? []) {
          const mid = String(row.master_product_id);
          profilesByMaster.set(mid, {
            countryOfOrigin:
              typeof row.country_of_origin === 'string' ? row.country_of_origin : null,
            originStatus: String(row.origin_status ?? 'unknown'),
            provenance: String(row.provenance ?? 'open_catalog'),
            verifiedAt: typeof row.verified_at === 'string' ? row.verified_at : null,
          });
        }

        for (const row of identifiersRes.data ?? []) {
          const mid = String(row.master_product_id);
          const list = identifiersByMaster.get(mid) ?? [];
          list.push({
            identifierType: String(row.identifier_type ?? ''),
            identifierValue: String(row.identifier_value ?? ''),
            normalizedValue: String(row.normalized_value ?? ''),
            provenance: String(row.provenance ?? 'open_catalog'),
            countryOfOrigin:
              typeof row.country_of_origin === 'string' ? row.country_of_origin : null,
            verifiedAt: typeof row.verified_at === 'string' ? row.verified_at : null,
          });
          identifiersByMaster.set(mid, list);
        }

        for (const row of certsRes.data ?? []) {
          if (typeof row.master_product_id !== 'string') continue;
          const mid = row.master_product_id;
          const list = certsByMaster.get(mid) ?? [];
          list.push({
            certType: String(row.cert_type ?? ''),
            certNumber: String(row.cert_number ?? ''),
            issuingAuthority: String(row.issuing_authority ?? ''),
            verificationStatus: String(row.verification_status ?? 'format_valid'),
            provenance: String(row.provenance ?? 'open_catalog'),
            holderName: typeof row.holder_name === 'string' ? row.holder_name : null,
            issuedAt: typeof row.issued_at === 'string' ? row.issued_at : null,
            expiresAt: typeof row.expires_at === 'string' ? row.expires_at : null,
            officialLookupUrl:
              typeof row.official_lookup_url === 'string' ? row.official_lookup_url : null,
          });
          certsByMaster.set(mid, list);
        }

        for (const row of attestRes.data ?? []) {
          const mid = String(row.master_product_id);
          if (activeAttestByMaster.has(mid)) continue;
          const uid = normalizeHex32(row.attestation_uid);
          const schemaUid = normalizeHex32(row.schema_uid);
          const bundleHash = normalizeHex32(row.evidence_bundle_hash);
          if (!uid || !schemaUid || !bundleHash) continue;
          activeAttestByMaster.set(mid, {
            id: String(row.id),
            attestationUid: uid,
            chainId: Number(row.chain_id) as DosChainId,
            schemaUid,
            evidenceBundleHash: bundleHash,
            status: String(row.status),
            expiresAt: typeof row.expires_at === 'string' ? row.expires_at : null,
          });
        }
      }

      return masters.map(master => {
        const mid = String(master.id);
        return {
          masterProductId: mid,
          slug: String(master.slug ?? ''),
          categorySlug: options.categorySlug ?? null,
          entityType: typeof master.entity_type === 'string' ? master.entity_type : null,
          status: typeof master.status === 'string' ? master.status : null,
          originProfile: profilesByMaster.get(mid) ?? null,
          identifiers: identifiersByMaster.get(mid) ?? [],
          certifications: certsByMaster.get(mid) ?? [],
          existingActiveAttestation: activeAttestByMaster.get(mid) ?? null,
        };
      });
    },

    async insertAttestation(row) {
      const { data, error } = await rateDb
        .from('product_attestations')
        .insert(row)
        .select('id')
        .single();
      if (error || !data) {
        throw new Error(`Failed to insert product_attestations row: ${error?.message ?? 'no row'}`);
      }
      return { id: String(data.id) };
    },

    async markAttestationSuperseded(params) {
      const { error } = await rateDb
        .from('product_attestations')
        .update({
          status: 'superseded',
          revocation_reason: 'superseded',
          revoked_at: params.revokedAt,
          superseded_by_uid: params.supersededByUid,
        })
        .eq('id', params.attestationId);
      if (error) {
        throw new Error(
          `Failed to mark attestation ${params.attestationId} superseded: ${error.message}`
        );
      }
    },

    async enqueueRevocationOutbox(params) {
      const { error } = await rateDb.from('product_attestation_revocation_outbox').insert({
        attestation_id: params.attestationId,
        chain_id: params.chainId,
        schema_uid: params.schemaUid,
        attestation_uid: params.attestationUid,
        revocation_reason: params.revocationReason,
        evidence_hash: params.evidenceHash,
        status: 'pending',
      });
      if (error) {
        throw new Error(
          `Failed to enqueue revocation outbox for ${params.attestationUid}: ${error.message}`
        );
      }
    },

    async fetchPendingRevocations(options) {
      const { data, error } = await rateDb
        .from('product_attestation_revocation_outbox')
        .select(
          'id,attestation_id,chain_id,schema_uid,attestation_uid,revocation_reason,evidence_hash,status,attempt_count,next_attempt_at,last_error'
        )
        .eq('chain_id', options.chainId)
        .eq('status', 'pending')
        .lte('next_attempt_at', options.nowIso)
        .order('next_attempt_at', { ascending: true })
        .order('created_at', { ascending: true })
        .limit(options.limit);

      if (error) {
        throw new Error(`Failed to fetch pending revocation outbox jobs: ${error.message}`);
      }

      const jobs: RevocationOutboxJob[] = [];
      for (const row of data ?? []) {
        const schemaUid = normalizeHex32(row.schema_uid);
        const attestationUid = normalizeHex32(row.attestation_uid);
        if (!schemaUid || !attestationUid) continue;
        const evidenceHash = row.evidence_hash ? normalizeHex32(row.evidence_hash) : null;
        jobs.push({
          id: String(row.id),
          attestationId: String(row.attestation_id),
          chainId: Number(row.chain_id) as DosChainId,
          schemaUid,
          attestationUid,
          revocationReason:
            row.revocation_reason === 'regulatory_revoked' ? 'regulatory_revoked' : 'superseded',
          evidenceHash,
          status: 'pending',
          attemptCount: Number(row.attempt_count ?? 0),
          nextAttemptAt: String(row.next_attempt_at),
          lastError: typeof row.last_error === 'string' ? row.last_error : null,
        });
      }
      return jobs;
    },

    async markRevocationCompleted(params) {
      const { error } = await rateDb
        .from('product_attestation_revocation_outbox')
        .update({
          status: 'completed',
          revocation_tx_hash: params.revocationTxHash,
          processed_at: params.processedAt,
          attempt_count: params.attemptCount,
          last_error: null,
        })
        .eq('id', params.id);
      if (error) {
        throw new Error(
          `Failed to mark revocation outbox ${params.id} completed: ${error.message}`
        );
      }
    },

    async recordRevocationFailure(params) {
      const { error } = await rateDb
        .from('product_attestation_revocation_outbox')
        .update({
          status: params.status,
          attempt_count: params.attemptCount,
          next_attempt_at: params.nextAttemptAt,
          last_error: params.lastError,
        })
        .eq('id', params.id);
      if (error) {
        throw new Error(
          `Failed to record failure on revocation outbox ${params.id}: ${error.message}`
        );
      }
    },
  };
}

async function createDefaultSupabaseRepository(options: {
  readonly apply: boolean;
}): Promise<OriginAttestationRepository> {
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
        : 'Missing SUPABASE_URL or Supabase key in environment'
    );
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const { createClient } = await import('@supabase/supabase-js');
  const client = createClient(url, key, { auth: { persistSession: false } });
  return createSupabaseOriginAttestationRepository(client);
}

/**
 * Default chain transport factory. Strictly reads `DOS_CHAIN_SIGNER_PRIVATE_KEY`
 * and `DOS_CHAIN_RELAYER_URL` from environment ONLY when `apply === true`, and
 * never logs or serializes private key material.
 */
async function createDefaultChainTransport(options: {
  readonly chain: DosChainNetworkName;
  readonly apply: boolean;
}): Promise<DosChainAttestationTransport> {
  if (!options.apply) {
    throw new Error('Chain transport must never be instantiated during dry-run');
  }
  const signerKey = process.env.DOS_CHAIN_SIGNER_PRIVATE_KEY?.trim() ?? '';
  if (!PRIVATE_KEY_HEX_RE.test(signerKey)) {
    throw new Error(
      'Missing or invalid DOS_CHAIN_SIGNER_PRIVATE_KEY environment variable (required only for --apply)'
    );
  }
  const relayerUrl = process.env.DOS_CHAIN_RELAYER_URL?.trim() ?? '';
  if (!relayerUrl) {
    throw new Error(
      'Missing DOS_CHAIN_RELAYER_URL environment variable for default live transport (or inject a custom DosChainAttestationTransport)'
    );
  }
  let parsedRelayer: URL;
  try {
    parsedRelayer = new URL(relayerUrl);
  } catch {
    throw new Error('DOS_CHAIN_RELAYER_URL must be a valid https:// URL');
  }
  if (parsedRelayer.protocol !== 'https:') {
    throw new Error('DOS_CHAIN_RELAYER_URL must use https://');
  }

  const submitRelayerRequest = async <T>(
    action: 'attest' | 'revoke',
    body: Record<string, unknown>
  ): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(parsedRelayer.toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-dos-chain-action': action,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`DOS Chain relayer HTTP ${response.status} on ${action}`);
      }
      return (await response.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async attest(request) {
      return submitRelayerRequest<EasAttestTxReceipt>('attest', {
        chainId: request.chainId,
        to: request.contractAddress,
        schemaUid: request.schemaUid,
        calldata: request.calldata,
      });
    },
    async revoke(request) {
      return submitRelayerRequest<EasRevokeTxReceipt>('revoke', {
        chainId: request.chainId,
        to: request.contractAddress,
        schemaUid: request.schemaUid,
        attestationUid: request.attestationUid,
        calldata: request.calldata,
      });
    },
  };
}

// =============================================================================
// CLI Argument Parser & Entrypoint
// =============================================================================

function looksLikeCliFlag(value: string): boolean {
  if (KNOWN_CLI_FLAGS.has(value)) return true;
  for (const prefix of KNOWN_CLI_FLAG_PREFIXES) {
    if (value.startsWith(prefix)) return true;
  }
  return false;
}

function parseOnlySlugs(
  raw: string
):
  | { readonly ok: true; readonly slugs: readonly string[] }
  | { readonly ok: false; readonly error: string } {
  const parts = raw.split(',');
  if (parts.length > MAX_ONLY_SLUGS) {
    return { ok: false, error: `--only accepts at most ${MAX_ONLY_SLUGS} slugs` };
  }
  const seen = new Set<string>();
  const slugs: string[] = [];
  for (const part of parts) {
    const slug = part.trim().toLowerCase();
    if (!slug || slug.length > MAX_SLUG_LENGTH || !SLUG_RE.test(slug)) {
      return { ok: false, error: `Invalid slug in --only: "${part.slice(0, 48)}"` };
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      slugs.push(slug);
    }
  }
  if (slugs.length === 0) {
    return { ok: false, error: '--only requires at least one valid slug' };
  }
  return { ok: true, slugs };
}

export function parseOriginAttestCliArgs(argv: readonly string[]): AttestCliArgsResult {
  if (!Array.isArray(argv) || argv.length > MAX_CLI_ARGS) {
    return {
      ok: false,
      error: `CLI arguments must be an array of at most ${MAX_CLI_ARGS} entries`,
    };
  }
  for (const key of Reflect.ownKeys(argv)) {
    if (typeof key === 'string' && FORBIDDEN_KEYS.has(key)) {
      return { ok: false, error: 'CLI arguments contain forbidden property key' };
    }
  }

  let help = false;
  let chain: DosChainNetworkName = DEFAULT_ATTEST_CHAIN;
  let apply = false;
  let expect: number | null = null;
  let onlySlugs: readonly string[] = [];
  let limit = DEFAULT_ATTEST_LIMIT;
  let categorySlug: string | null = null;
  let drainRevocations = false;
  let dosOrgId: string | null = null;
  let schemaUid: Hex32 | null = null;
  let jsonOutPath: string | null = null;
  let compact = false;

  const seen = new Set<string>();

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

    if (arg === '--' && i === 0) continue;
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--apply') {
      if (seen.has('--apply')) return { ok: false, error: '--apply must not be repeated' };
      seen.add('--apply');
      apply = true;
      continue;
    }
    if (arg === '--drain-revocations') {
      if (seen.has('--drain-revocations')) {
        return { ok: false, error: '--drain-revocations must not be repeated' };
      }
      seen.add('--drain-revocations');
      drainRevocations = true;
      continue;
    }
    if (arg === '--compact') {
      compact = true;
      continue;
    }
    if (arg === '--chain' || arg.startsWith('--chain=')) {
      if (seen.has('--chain')) return { ok: false, error: '--chain must not be repeated' };
      const parsed = readFlagValue(arg, '--chain', i);
      if (!parsed.ok) return parsed;
      const normalized = parsed.value.trim().toLowerCase();
      if (normalized !== 'testnet' && normalized !== 'mainnet') {
        return { ok: false, error: '--chain must be "testnet" or "mainnet"' };
      }
      seen.add('--chain');
      chain = normalized;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--expect' || arg.startsWith('--expect=')) {
      if (seen.has('--expect')) return { ok: false, error: '--expect must not be repeated' };
      const parsed = readFlagValue(arg, '--expect', i);
      if (!parsed.ok) return parsed;
      const bound = parseBoundedInt(parsed.value, '--expect', 0, MAX_ATTEST_LIMIT);
      if (!bound.ok) return bound;
      seen.add('--expect');
      expect = bound.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--limit' || arg.startsWith('--limit=')) {
      if (seen.has('--limit')) return { ok: false, error: '--limit must not be repeated' };
      const parsed = readFlagValue(arg, '--limit', i);
      if (!parsed.ok) return parsed;
      const bound = parseBoundedInt(parsed.value, '--limit', 1, MAX_ATTEST_LIMIT);
      if (!bound.ok) return bound;
      seen.add('--limit');
      limit = bound.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--only' || arg.startsWith('--only=')) {
      if (seen.has('--only')) return { ok: false, error: '--only must not be repeated' };
      const parsed = readFlagValue(arg, '--only', i);
      if (!parsed.ok) return parsed;
      const slugCheck = parseOnlySlugs(parsed.value);
      if (!slugCheck.ok) return slugCheck;
      seen.add('--only');
      onlySlugs = slugCheck.slugs;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--category' || arg.startsWith('--category=')) {
      if (seen.has('--category')) return { ok: false, error: '--category must not be repeated' };
      const parsed = readFlagValue(arg, '--category', i);
      if (!parsed.ok) return parsed;
      const normalized = parsed.value.trim().toLowerCase();
      if (!SLUG_RE.test(normalized)) {
        return { ok: false, error: '--category must be a valid category slug' };
      }
      seen.add('--category');
      categorySlug = normalized;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--dos-org-id' || arg.startsWith('--dos-org-id=')) {
      if (seen.has('--dos-org-id'))
        return { ok: false, error: '--dos-org-id must not be repeated' };
      const parsed = readFlagValue(arg, '--dos-org-id', i);
      if (!parsed.ok) return parsed;
      const normalized = normalizeOptionalUuid(parsed.value);
      if (!normalized) {
        return { ok: false, error: '--dos-org-id must be a valid opaque UUID' };
      }
      seen.add('--dos-org-id');
      dosOrgId = normalized;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--schema-uid' || arg.startsWith('--schema-uid=')) {
      if (seen.has('--schema-uid'))
        return { ok: false, error: '--schema-uid must not be repeated' };
      const parsed = readFlagValue(arg, '--schema-uid', i);
      if (!parsed.ok) return parsed;
      const normalized = normalizeHex32(parsed.value);
      if (!normalized) {
        return { ok: false, error: '--schema-uid must be a 32-byte 0x-prefixed hex string' };
      }
      seen.add('--schema-uid');
      schemaUid = normalized;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--json-out' || arg.startsWith('--json-out=')) {
      if (seen.has('--json-out')) return { ok: false, error: '--json-out must not be repeated' };
      const parsed = readFlagValue(arg, '--json-out', i);
      if (!parsed.ok) return parsed;
      seen.add('--json-out');
      jsonOutPath = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    return { ok: false, error: `Unknown CLI argument: ${arg.slice(0, 64)}` };
  }

  if (!help) {
    if (apply && expect === null) {
      return {
        ok: false,
        error: '--apply requires explicit --expect <n> matching the exact planned write count',
      };
    }
    if (drainRevocations && (onlySlugs.length > 0 || categorySlug !== null)) {
      return {
        ok: false,
        error: '--drain-revocations cannot be combined with --only or --category',
      };
    }
  }

  return {
    ok: true,
    help,
    chain,
    apply,
    expect,
    onlySlugs,
    limit,
    categorySlug,
    drainRevocations,
    dosOrgId,
    schemaUid,
    jsonOutPath,
    compact,
  };
}

const CLI_HELP_TEXT = [
  'Usage: origin:attest [options]',
  '',
  'Guarded DOS Chain product-origin attestation CLI and revocation outbox worker',
  `(EAS schema ${RATE_PRODUCT_ORIGIN_SCHEMA_NAME}, Zero-PII enforced).`,
  '',
  'Options:',
  '  --chain <testnet|mainnet>  Target DOS Chain network (default: testnet / 3939)',
  '  --only <slugs>             Comma-separated master_products.slug allowlist',
  '  --category <slug>          Filter published master_products by category slug',
  `  --limit <n>                Cap candidates or outbox jobs (1..${MAX_ATTEST_LIMIT}, default ${DEFAULT_ATTEST_LIMIT})`,
  '  --drain-revocations        Process due rate.product_attestation_revocation_outbox jobs',
  '  --apply                    Execute on-chain transactions & DB writes (default: dry-run)',
  '  --expect <n>               Required with --apply: abort unless planned writes === <n>',
  '  --dos-org-id <uuid>        Opaque DOS.Me OrgVerify UUID (or env DOS_CHAIN_ORG_ID)',
  '  --schema-uid <0x64hex>     Override registered EAS schema UID',
  '  --json-out <path>          Write JSON summary report to a file',
  '  --compact                  Emit single-line JSON on stdout',
  '  -h, --help                 Show this help text',
  '',
].join('\n');

export async function runOriginAttestCli(
  argv: readonly string[],
  deps: AttestOriginCliDependencies = {}
): Promise<AttestOriginWorkerReport | null> {
  const writeStdout = deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeFile =
    deps.writeFileSync ??
    ((filePath: string, data: string, encoding: BufferEncoding) =>
      fs.writeFileSync(filePath, data, encoding));
  const makeDir =
    deps.mkdirSync ??
    ((dirPath: string, options: { recursive: boolean }) => fs.mkdirSync(dirPath, options));
  const statFile = deps.statSync ?? ((filePath: string) => fs.statSync(filePath));
  const createRepository = deps.createRepository ?? createDefaultSupabaseRepository;
  const createTransport = deps.createTransport ?? createDefaultChainTransport;
  const env = deps.env ?? process.env;
  const now = deps.now ? deps.now() : new Date();

  const parsed = parseOriginAttestCliArgs(argv);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }

  if (parsed.help) {
    writeStdout(CLI_HELP_TEXT);
    return null;
  }

  const repository = await createRepository({ apply: parsed.apply });
  const transport = parsed.apply
    ? await createTransport({ chain: parsed.chain, apply: true })
    : undefined;

  const secretsToRedact = parsed.apply
    ? [env.DOS_CHAIN_SIGNER_PRIVATE_KEY ?? ''].filter(s => s.length >= 8)
    : [];

  let report: AttestOriginWorkerReport;
  if (parsed.drainRevocations) {
    report = await runRevocationOutboxDrain(
      {
        chain: parsed.chain,
        apply: parsed.apply,
        expect: parsed.expect,
        limit: parsed.limit,
        now,
      },
      { repository, transport, secretsToRedact }
    );
  } else {
    const resolvedDosOrgId =
      parsed.dosOrgId ??
      normalizeOptionalUuid(env.DOS_CHAIN_ORG_ID) ??
      normalizeOptionalUuid(env.RATE_DOS_ORG_ID);

    const envSchemaUid =
      parsed.chain === 'mainnet'
        ? normalizeHex32(env.DOS_CHAIN_MAINNET_SCHEMA_UID)
        : normalizeHex32(env.DOS_CHAIN_TESTNET_SCHEMA_UID);

    report = await runProductOriginAttestations(
      {
        chain: parsed.chain,
        apply: parsed.apply,
        expect: parsed.expect,
        limit: parsed.limit,
        onlySlugs: parsed.onlySlugs,
        categorySlug: parsed.categorySlug,
        dosOrgId: resolvedDosOrgId,
        schemaUid: parsed.schemaUid ?? envSchemaUid ?? undefined,
        now,
      },
      { repository, transport, secretsToRedact }
    );
  }

  const serialized = parsed.compact ? JSON.stringify(report) : JSON.stringify(report, null, 2);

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
export function isOriginAttestDirectExecution(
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

if (isOriginAttestDirectExecution()) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void runOriginAttestCli(process.argv.slice(2)).catch((err: unknown) => {
    const secrets = [process.env.DOS_CHAIN_SIGNER_PRIVATE_KEY ?? ''].filter(s => s.length >= 8);
    const message = sanitizeAttestationErrorMessage(err, secrets);
    process.stderr.write(`origin:attest failed: ${message}\n`);
    process.exitCode = 1;
  });
}
