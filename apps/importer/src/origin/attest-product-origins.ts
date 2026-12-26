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
 * - Strict verified provenance on origin profile, GTIN, AND certifications:
 *   `open_catalog` and `community_verified` records are never attested on-chain.
 * - Deterministic certification deduplication with `revoked` veto & UTF-16
 *   sorting prior to `buildOriginAttestationPayload` so `activeCertCount` and
 *   `evidence_bundle_hash` (`certBundleHash`) are 100% independent of DB row
 *   order and a stale active row can never resurrect a revoked certification.
 * - Stable idempotency across runs at different timestamps: reuses stored
 *   `verifiedAt` / `expirationTime` from active `canonical_jcs_bytes` to verify
 *   unchanged evidence hashes without spurious re-attestations, while renewing
 *   attestations entering the near-expiry renewal window.
 * - Fail-closed Zero-PII & Circular 86/2024/TT-BTC personal MST guard via
 *   `@repo/shared-data/origin`, with valid 12-digit UPC-A normalized to GTIN-14
 *   before scanning.
 * - Single-runner shared `--intent-store <path>` invariant: both `--apply`
 *   (attest mode) and `--reconcile` (including dry-run previews) require an
 *   explicit persistent `--intent-store <path>`. The file-backed store uses an
 *   exclusive local lockfile (`<path>.lock` via `O_CREAT | O_EXCL`) to prevent
 *   overlapping processes on the same host from interleaving reads/writes or
 *   double-minting. Concurrent `--apply` runs on separate hosts or separate
 *   `--intent-store` paths are unsupported until a DB-backed intent/lock table
 *   exists, because isolated lockfiles and intent ledgers cannot coordinate
 *   across hosts or paths.
 * - Zero private keys in Rate: default live transport authenticates to the
 *   DOS.Me relayer endpoint with a scoped bearer token read strictly from env
 *   only when `--apply` is active, and never logs or emits secrets.
 * - Safe on import: CLI execution runs ONLY when this module is invoked
 *   directly.
 *
 * Usage:
 *   pnpm --filter @repo/crawlers origin:attest
 *   pnpm --filter @repo/crawlers origin:attest -- --chain testnet --limit 50
 *   pnpm --filter @repo/crawlers origin:attest -- --chain testnet --only slug-a,slug-b --apply --expect 2 --intent-store /var/lib/rate/attest-intents.json
 *   pnpm --filter @repo/crawlers origin:attest -- --chain testnet --category smartphones --limit 100
 *   pnpm --filter @repo/crawlers origin:attest -- --chain testnet --reconcile --intent-store /var/lib/rate/attest-intents.json
 *   pnpm --filter @repo/crawlers origin:attest -- --chain testnet --drain-revocations --apply --expect 3
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import {
  MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS,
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
import {
  STRICT_UUID_REGEX,
  fetchAllPages,
  resolveBackfillSupabaseTarget,
} from '../shopee/paging.js';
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
export const DEFAULT_RENEWAL_LEAD_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_PROCESSING_LEASE_SECONDS = 600;
export const DEFAULT_RELAYER_TIMEOUT_MS = 30_000;
export const MAX_RELAYER_RESPONSE_BYTES = 256 * 1024;

export const ZERO_ADDRESS: HexAddress = '0x0000000000000000000000000000000000000000';
export const ZERO_BYTES32: Hex32 =
  '0x0000000000000000000000000000000000000000000000000000000000000000';

export const EAS_ATTEST_SIGNATURE =
  'attest((bytes32,(address,uint64,bool,bytes32,bytes,uint256)))' as const;
export const EAS_REVOKE_SIGNATURE = 'revoke((bytes32,(bytes32,uint256)))' as const;

const MAX_CLI_ARGS = 64;
const MAX_PATH_LENGTH = 4096;
const MAX_SLUG_LENGTH = 200;
const DB_IN_CHUNK_SIZE = 100;
const DB_PAGE_SIZE = 500;
const MAX_DB_PAGES_PER_SCAN = 200;
const MAX_POSTGREST_PAGE_ROWS = 100_000;
const POSTGREST_OWN_PROP_THREW = Symbol('POSTGREST_OWN_PROP_THREW');

class PostgrestProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PostgrestProtocolError';
  }
}

const utf8Encoder = new TextEncoder();

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]+/g;
const UNSIGNED_INT_RE = /^[0-9]+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,199}$/;
const ISO2_COUNTRY_RE = /^[A-Za-z]{2}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES2_RE = /^0x[0-9a-fA-F]{4}$/;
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

const GTIN_IDENTIFIER_TYPES: ReadonlySet<string> = new Set(Object.keys(IDENTIFIER_TYPE_PRIORITY));

const KNOWN_CLI_FLAGS: ReadonlySet<string> = new Set([
  '--help',
  '-h',
  '--apply',
  '--drain-revocations',
  '--reconcile',
  '--compact',
  '--chain',
  '--expect',
  '--only',
  '--limit',
  '--after-id',
  '--category',
  '--dos-org-id',
  '--schema-uid',
  '--intent-store',
  '--json-out',
]);

const KNOWN_CLI_FLAG_PREFIXES: readonly string[] = [
  '--chain=',
  '--expect=',
  '--only=',
  '--limit=',
  '--after-id=',
  '--category=',
  '--dos-org-id=',
  '--schema-uid=',
  '--intent-store=',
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
  readonly canonicalJcsBytes?: string | null;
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
  /** Most recent attestation UID in any status on the target chain (for deterministic idempotency keys). */
  readonly latestAttestationUid?: Hex32 | null;
  readonly verifiedAt?: number | Date;
  readonly expirationTime?: number | Date;
}

export type AttestationSkipReason =
  | 'not_published'
  | 'non_physical_entity'
  | 'zero_pii_rejected'
  | 'unresolved_origin_profile'
  | 'disallowed_origin_provenance'
  | 'missing_valid_gtin'
  | 'disallowed_gtin_provenance'
  | 'no_eligible_certifications'
  | 'active_attestation_lost_eligibility'
  | 'missing_dos_org_id'
  | 'schema_uid_mismatch'
  | 'validation_failed'
  | 'already_attested_unchanged';

export interface PlannedAttestationSupersedeMeta {
  readonly attestationId: string;
  readonly attestationUid: Hex32;
  readonly schemaUid: Hex32;
  readonly previousEvidenceBundleHash: Hex32;
}

export interface PlannedAttestationAction {
  readonly kind: 'attest' | 'supersede';
  readonly masterProductId: string;
  readonly slug: string;
  readonly built: BuiltOriginAttestation;
  readonly encodedData: `0x${string}`;
  readonly calldata: `0x${string}` | null;
  readonly contentFingerprint: Hex32;
  readonly latestAttestationUid: Hex32;
  readonly idempotencyKey: Hex32;
  readonly supersedes?: PlannedAttestationSupersedeMeta;
}

export interface PersistedAttestationIntent {
  readonly chainId: DosChainId;
  readonly schemaUid: Hex32;
  readonly masterProductId: string;
  readonly refUid: Hex32;
  readonly supersedesAttestationId?: string;
  readonly latestAttestationUid: Hex32;
  readonly contentFingerprint: Hex32;
  readonly idempotencyKey: Hex32;
  readonly evidenceBundleHash: Hex32;
  readonly canonicalJcsJson: string;
  readonly expirationTime: number;
  readonly encodedData: `0x${string}`;
  readonly calldata: `0x${string}`;
  readonly payload: OriginAttestationEasPayload;
}

export interface PlannedAttestationSkip {
  readonly masterProductId: string;
  readonly slug: string;
  readonly reason: AttestationSkipReason;
  readonly errorCode?: string;
}

export interface PlannedAttestationRevokeAction {
  readonly kind: 'revoke';
  readonly masterProductId: string;
  readonly slug: string;
  readonly revocationReason: 'regulatory_revoked';
  readonly target: {
    readonly attestationId: string;
    readonly attestationUid: Hex32;
    readonly schemaUid: Hex32;
  };
}

export interface ProductAttestationPlan {
  readonly chain: DosChainNetworkName;
  readonly chainId: DosChainId;
  readonly contractAddress: HexAddress;
  readonly schemaUid: Hex32 | null;
  readonly totalCandidates: number;
  readonly actions: readonly PlannedAttestationAction[];
  readonly revocations: readonly PlannedAttestationRevokeAction[];
  readonly skips: readonly PlannedAttestationSkip[];
  readonly counts: {
    readonly total: number;
    readonly attest: number;
    readonly supersede: number;
    readonly revoke: number;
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
  readonly idempotencyKey: Hex32;
  readonly payload: OriginAttestationEasPayload;
}

export interface EasAttestTxReceipt {
  readonly attestationUid: Hex32;
  readonly txHash: Hex32;
  readonly blockNumber?: number;
  /** Optional on-chain certBundleHash returned by relayer/indexer for pre-insert integrity verification. */
  readonly certBundleHash?: Hex32;
}

export interface EasRevokeTxRequest {
  readonly chainId: DosChainId;
  readonly contractAddress: HexAddress;
  readonly schemaUid: Hex32;
  readonly attestationUid: Hex32;
  readonly calldata: `0x${string}`;
  readonly idempotencyKey: Hex32;
}

export interface EasRevokeTxReceipt {
  readonly txHash: Hex32;
  readonly blockNumber?: number;
}

export interface DosChainAttestationTransport {
  readonly attest: (request: EasAttestTxRequest) => Promise<EasAttestTxReceipt>;
  readonly revoke: (request: EasRevokeTxRequest) => Promise<EasRevokeTxReceipt>;
  /**
   * Read-only lookup by `idempotencyKey` used by `--reconcile` to recover an
   * open intent without ever re-submitting stale calldata. Returns `null` when
   * the relayer confirms no transaction was submitted for that key.
   */
  readonly lookupAttestationByIdempotencyKey?: (params: {
    readonly chainId: DosChainId;
    readonly idempotencyKey: Hex32;
  }) => Promise<EasAttestTxReceipt | null>;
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
  readonly afterId?: string | null;
  readonly onlySlugs?: readonly string[];
  readonly categorySlug?: string | null;
}

export interface FetchPendingRevocationsOptions {
  readonly chainId: DosChainId;
  readonly limit: number;
  readonly nowIso: string;
  readonly staleProcessingBeforeIso?: string;
}

export interface SupersedeReconciliationPlan {
  readonly duplicateActiveCount: number;
  readonly missingOutboxCount: number;
}

export interface SupersedeReconciliationResult {
  readonly duplicateActiveSuperseded: number;
  readonly missingOutboxEnqueued: number;
}

export interface OriginAttestationRepository {
  readonly fetchCandidates: (
    options: FetchAttestationCandidatesOptions
  ) => Promise<readonly ProductAttestationCandidate[]>;
  readonly acquireRunLock?: () => Promise<() => void>;
  readonly listOpenIntents?: (params: {
    readonly chainId: DosChainId;
    readonly schemaUid: Hex32;
  }) => Promise<readonly PersistedAttestationIntent[]>;
  readonly loadOpenIntent?: (params: {
    readonly chainId: DosChainId;
    readonly schemaUid: Hex32;
    readonly masterProductId: string;
  }) => Promise<PersistedAttestationIntent | null>;
  readonly saveOpenIntent?: (intent: PersistedAttestationIntent) => Promise<void>;
  readonly clearOpenIntent?: (params: {
    readonly chainId: DosChainId;
    readonly schemaUid: Hex32;
    readonly masterProductId: string;
  }) => Promise<void>;
  readonly planSupersedeReconciliation?: (params: {
    readonly chainId: DosChainId;
  }) => Promise<SupersedeReconciliationPlan>;
  readonly reconcileSupersedeArtifacts?: (params: {
    readonly chainId: DosChainId;
    readonly nowIso: string;
  }) => Promise<SupersedeReconciliationResult>;
  readonly insertAttestation: (
    row: ProductAttestationDbInsertRow
  ) => Promise<{ readonly id: string }>;
  readonly markAttestationSuperseded: (params: {
    readonly attestationId: string;
    readonly supersededByUid: Hex32;
    readonly revokedAt: string;
  }) => Promise<void>;
  readonly markAttestationRegulatoryRevoked?: (params: {
    readonly attestationId: string;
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
  /**
   * Optional atomic claim guard (`pending -> processing` or stale `processing`
   * lease reclaim) so overlapping drain workers never submit duplicate `revoke()`
   * transactions and crashed workers cannot strand jobs in `processing`.
   */
  readonly claimPendingRevocation?: (params: {
    readonly id: string;
    readonly expectedStatus: 'pending' | 'processing';
    readonly expectedAttemptCount: number;
    readonly nowIso: string;
    readonly staleProcessingBeforeIso: string;
  }) => Promise<boolean>;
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
  /** Renew active attestations when remaining lifetime is <= this lead window (default 7 days). */
  readonly renewalLeadSeconds?: number;
}

export interface RunProductAttestationsOptions extends PlanProductAttestationsOptions {
  readonly apply?: boolean;
  readonly expect?: number | null;
  readonly reconcile?: boolean;
  readonly limit?: number;
  readonly afterId?: string | null;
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
  readonly processingLeaseSeconds?: number;
}

export interface AttestationExecutionRecord {
  readonly kind: 'attest' | 'supersede' | 'revoke';
  readonly masterProductId: string;
  readonly slug: string;
  readonly attestationUid: Hex32;
  readonly txHash?: Hex32;
  readonly evidenceBundleHash?: Hex32;
  readonly supersededUid?: Hex32;
}

export type AttestationExecutionFailureStage =
  | 'intent_store'
  | 'chain_tx'
  | 'insert_attestation'
  | 'mark_superseded'
  | 'mark_regulatory_revoked'
  | 'enqueue_revocation';

export interface AttestationExecutionFailure {
  readonly masterProductId: string;
  readonly slug: string;
  readonly stage: AttestationExecutionFailureStage;
  readonly message: string;
  readonly attestationUid?: Hex32;
  readonly txHash?: Hex32;
}

export interface OpenIntentOutsideScopeRecord {
  readonly master_product_id: string;
  readonly idempotency_key: Hex32;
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
    readonly after_id: string | null;
    readonly next_after_id: string | null;
  };
  readonly counts: ProductAttestationPlan['counts'] & {
    readonly reconcile_planned?: number;
    readonly open_intents_outside_scope: number;
  };
  readonly writes: {
    readonly chain_tx_submitted: number;
    readonly attestations_inserted: number;
    readonly attestations_superseded: number;
    readonly revocations_enqueued: number;
    readonly reconciled_duplicate_active: number;
    readonly reconciled_missing_outbox: number;
    readonly failures: number;
  };
  readonly warnings: readonly string[];
  readonly open_intents_outside_scope: readonly OpenIntentOutsideScopeRecord[];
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
  readonly status: 'pending' | 'processing' | 'failed';
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
  readonly lastError: string;
  readonly revocationTxHash?: Hex32;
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
    readonly claimed: number;
    readonly skipped_already_claimed: number;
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
      readonly afterId: string | null;
      readonly categorySlug: string | null;
      readonly drainRevocations: boolean;
      readonly reconcile: boolean;
      readonly dosOrgId: string | null;
      readonly schemaUid: Hex32 | null;
      readonly intentStorePath: string | null;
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
    readonly intentStorePath?: string | null;
  }) => Promise<OriginAttestationRepository>;
  readonly createTransport?: (options: {
    readonly chain: DosChainNetworkName;
    readonly apply: boolean;
  }) => Promise<DosChainAttestationTransport>;
  readonly writeStdout?: (chunk: string) => void;
  readonly writeStderr?: (chunk: string) => void;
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

function parseCertificationExpiryUnixSec(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (ISO_DATE_RE.test(trimmed)) {
    const parsed = Date.parse(`${trimmed}T23:59:59Z`);
    if (
      !Number.isFinite(parsed) ||
      parsed <= 0 ||
      new Date(parsed).toISOString().slice(0, 10) !== trimmed
    ) {
      return null;
    }
    return Math.floor(parsed / 1000);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed / 1000);
}

function parseStoredActiveBundleTimestamps(
  canonicalJcsBytes: string | null | undefined
): { readonly verifiedAt: number; readonly expirationTime: number } | null {
  if (typeof canonicalJcsBytes !== 'string' || !canonicalJcsBytes.trim()) return null;
  try {
    const parsed = JSON.parse(canonicalJcsBytes) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const verifiedAt = parsed.verifiedAt;
    const expirationTime = parsed.expirationTime;
    if (
      typeof verifiedAt === 'number' &&
      Number.isSafeInteger(verifiedAt) &&
      verifiedAt > 0 &&
      typeof expirationTime === 'number' &&
      Number.isSafeInteger(expirationTime) &&
      expirationTime > 0
    ) {
      return { verifiedAt, expirationTime };
    }
    return null;
  } catch {
    return null;
  }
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

  const outerOffset = encodeUint256Word(32);
  const schemaWord = encodeBytes32Word(params.schemaUid);
  const innerTupleOffset = encodeUint256Word(64);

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
  const aEligible =
    ELIGIBLE_CERT_STATUSES.has(a.verificationStatus) && ELIGIBLE_PROVENANCES.has(a.provenance)
      ? 1
      : 0;
  const bEligible =
    ELIGIBLE_CERT_STATUSES.has(b.verificationStatus) && ELIGIBLE_PROVENANCES.has(b.provenance)
      ? 1
      : 0;
  if (bEligible !== aEligible) return bEligible - aEligible;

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
 * Deduplicates certifications by canonical `(certType, certNumber, issuingAuthority)`:
 * - Any row with `verificationStatus === 'revoked'` vetoes the entire dedup key
 *   so a stale `authority_matched` / `brand_attested` row can NEVER resurrect a
 *   revoked certificate.
 * - Otherwise prefers higher-trust `verificationStatus` (`authority_matched` >
 *   `brand_attested` > `format_valid` > `expired`) and sorts deterministically
 *   in UTF-16 code-unit order so `activeCertCount` and `evidence_bundle_hash`
 *   are 100% independent of DB row order.
 */
export function deduplicateAndSortCertifications(
  certifications: readonly ProductCertificationInput[],
  nowSec?: number
): readonly OriginAttestationCertificationInput[] {
  // First pass: collect `(certType, upper(certNumber))` keys with ANY revoked row
  // (matches DB unique index `(anchor, cert_type, upper(trim(cert_number)))` so
  // different authority spellings on master vs item rows cannot bypass revocation).
  const revokedVetoKeys = new Set<string>();
  for (const cert of certifications) {
    if (!cert || typeof cert !== 'object') continue;
    const status =
      typeof cert.verificationStatus === 'string' ? cert.verificationStatus.trim() : '';
    if (status !== 'revoked') continue;
    const certType = typeof cert.certType === 'string' ? cert.certType.trim() : '';
    const certNumber = typeof cert.certNumber === 'string' ? cert.certNumber.trim() : '';
    revokedVetoKeys.add(`${certType}|${certNumber.toUpperCase()}`);
  }

  const byKey = new Map<string, ProductCertificationInput>();

  for (const cert of certifications) {
    if (!cert || typeof cert !== 'object') continue;
    const certType = typeof cert.certType === 'string' ? cert.certType.trim() : '';
    const certNumber = typeof cert.certNumber === 'string' ? cert.certNumber.trim() : '';
    const status =
      typeof cert.verificationStatus === 'string' ? cert.verificationStatus.trim() : '';
    const vetoKey = `${certType}|${certNumber.toUpperCase()}`;

    if (revokedVetoKeys.has(vetoKey)) {
      if (status === 'revoked') {
        byKey.set(vetoKey, cert);
      }
      continue;
    }

    // When `nowSec` is provided, skip already-expired rows before picking the
    // best duplicate so an expired `authority_matched` row never shadows a
    // still-valid `brand_attested` row for the same cert number.
    if (
      nowSec !== undefined &&
      typeof cert.expiresAt === 'string' &&
      cert.expiresAt.trim().length > 0
    ) {
      const expSec = parseCertificationExpiryUnixSec(cert.expiresAt);
      if (expSec !== null && expSec <= nowSec + MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS) {
        continue;
      }
    }

    // Dedupe on `(certType, upper(certNumber))` matching the DB unique index so
    // two different authority spellings under one master product never inflate activeCertCount.
    const existing = byKey.get(vetoKey);
    if (!existing || compareCertificationPriority(cert, existing) < 0) {
      byKey.set(vetoKey, cert);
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

type GtinSelectionResult =
  | { readonly ok: true; readonly gtin14: string }
  | { readonly ok: false; readonly reason: 'missing_valid_gtin' | 'disallowed_gtin_provenance' };

function selectBestEligibleGtin14(
  identifiers: readonly ProductIdentifierInput[]
): GtinSelectionResult {
  const eligibleCandidates: Array<{
    readonly gtin14: string;
    readonly provRank: number;
    readonly typeRank: number;
  }> = [];
  let sawIneligibleValidGtin = false;

  for (const id of identifiers) {
    if (!id || typeof id !== 'object') continue;
    if (!GTIN_IDENTIFIER_TYPES.has(id.identifierType)) continue;
    const raw = id.normalizedValue || id.identifierValue;
    const check = normalizeGtinQuery(raw);
    if (!check.ok) continue;

    if (!ELIGIBLE_PROVENANCES.has(id.provenance)) {
      sawIneligibleValidGtin = true;
      continue;
    }

    eligibleCandidates.push({
      gtin14: check.normalized.padStart(14, '0'),
      provRank: PROVENANCE_TRUST_RANK[id.provenance] ?? 0,
      typeRank: IDENTIFIER_TYPE_PRIORITY[id.identifierType] ?? 0,
    });
  }

  if (eligibleCandidates.length === 0) {
    return {
      ok: false,
      reason: sawIneligibleValidGtin ? 'disallowed_gtin_provenance' : 'missing_valid_gtin',
    };
  }

  eligibleCandidates.sort((a, b) => {
    if (b.provRank !== a.provRank) return b.provRank - a.provRank;
    if (b.typeRank !== a.typeRank) return b.typeRank - a.typeRank;
    return compareUtf16(a.gtin14, b.gtin14);
  });

  return { ok: true, gtin14: eligibleCandidates[0]!.gtin14 };
}

/**
 * Normalizes valid checksum-verified GTIN identifiers (including 12-digit UPC-A)
 * into `{ gtin14 }` before Zero-PII scanning so valid UPC-A codes do not trigger
 * the bare 12-digit personal MST/CCCD heuristic while invalid/non-GTIN values
 * (IMEIs, emails, CCCDs) are still scanned raw fail-closed.
 */
function sanitizeIdentifiersForZeroPiiScan(
  identifiers: readonly ProductIdentifierInput[]
): readonly Record<string, unknown>[] {
  return identifiers.map(id => {
    const raw = id.normalizedValue || id.identifierValue;
    if (GTIN_IDENTIFIER_TYPES.has(id.identifierType)) {
      const check = normalizeGtinQuery(raw);
      if (check.ok) {
        return {
          identifierType: id.identifierType,
          gtin14: check.normalized.padStart(14, '0'),
          provenance: id.provenance,
          ...(id.countryOfOrigin ? { countryOfOrigin: id.countryOfOrigin } : {}),
        };
      }
    }
    return {
      identifierType: id.identifierType,
      identifierValue: id.identifierValue,
      normalizedValue: id.normalizedValue,
      provenance: id.provenance,
      ...(id.countryOfOrigin ? { countryOfOrigin: id.countryOfOrigin } : {}),
    };
  });
}

// =============================================================================
// Pure Deterministic Attestation Planner
// =============================================================================

function activeAttestationCitesRevokedCert(
  existing: ExistingActiveAttestation,
  revokedVetoKeys: ReadonlySet<string>
): boolean {
  if (revokedVetoKeys.size === 0 || !existing.canonicalJcsBytes) return false;
  try {
    const parsed = JSON.parse(existing.canonicalJcsBytes) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.certifications)) {
      return false;
    }
    for (const cert of parsed.certifications) {
      if (!cert || typeof cert !== 'object') continue;
      const rec = cert as Record<string, unknown>;
      const ct = typeof rec.certType === 'string' ? rec.certType.trim() : '';
      const cn = typeof rec.certNumber === 'string' ? rec.certNumber.trim().toUpperCase() : '';
      if (ct && cn && revokedVetoKeys.has(`${ct}|${cn}`)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Pure, deterministic planner that transforms fetched product candidates into
 * validated EAS attestation/supersede/revoke actions and fail-closed skip
 * records without performing any network or database writes.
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
  const renewalLeadSeconds = options.renewalLeadSeconds ?? DEFAULT_RENEWAL_LEAD_SECONDS;

  const actions: PlannedAttestationAction[] = [];
  const revocations: PlannedAttestationRevokeAction[] = [];
  const skips: PlannedAttestationSkip[] = [];

  let attestCount = 0;
  let supersedeCount = 0;
  let revokeCount = 0;
  let skipUnchanged = 0;
  let skipZeroPii = 0;
  let skipIneligible = 0;
  let skipValidation = 0;

  const sortedCandidates = [...candidates].sort((a, b) =>
    compareUtf16(a.masterProductId.toLowerCase(), b.masterProductId.toLowerCase())
  );

  for (const candidate of sortedCandidates) {
    const masterId = candidate.masterProductId.trim().toLowerCase();
    const slug = candidate.slug.trim();

    // Evaluate regulatory revocation for active attestations BEFORE attest-eligibility
    // skips so unpublished products or products with conflicted origin/GTIN still
    // revoke cleanly when all certifications become revoked.
    const existingPreCheck = candidate.existingActiveAttestation;
    const hasActiveOnChainPreCheck =
      existingPreCheck !== null &&
      existingPreCheck !== undefined &&
      existingPreCheck.status === 'active' &&
      existingPreCheck.chainId === config.chainId;

    const candidateRevokedVetoKeys = new Set<string>();
    for (const cert of candidate.certifications) {
      if (!cert || typeof cert !== 'object') continue;
      if (
        typeof cert.verificationStatus === 'string' &&
        cert.verificationStatus.trim() === 'revoked'
      ) {
        const ct = typeof cert.certType === 'string' ? cert.certType.trim() : '';
        const cn = typeof cert.certNumber === 'string' ? cert.certNumber.trim().toUpperCase() : '';
        if (ct && cn) candidateRevokedVetoKeys.add(`${ct}|${cn}`);
      }
    }

    const activeCitesRevoked =
      hasActiveOnChainPreCheck &&
      activeAttestationCitesRevokedCert(existingPreCheck, candidateRevokedVetoKeys);
    const hasParsedStoredBundle =
      hasActiveOnChainPreCheck && Boolean(existingPreCheck.canonicalJcsBytes?.trim());

    const pushSkipOrRevoke = (reason: AttestationSkipReason, errorCode?: string): void => {
      if (hasActiveOnChainPreCheck && activeCitesRevoked) {
        revocations.push({
          kind: 'revoke',
          masterProductId: masterId,
          slug,
          revocationReason: 'regulatory_revoked',
          target: {
            attestationId: existingPreCheck.id,
            attestationUid: existingPreCheck.attestationUid,
            schemaUid: existingPreCheck.schemaUid,
          },
        });
        revokeCount += 1;
        return;
      }
      skips.push({
        masterProductId: masterId,
        slug,
        reason,
        ...(errorCode !== undefined ? { errorCode } : {}),
      });
      if (reason === 'zero_pii_rejected') {
        skipZeroPii += 1;
      } else if (reason === 'validation_failed') {
        skipValidation += 1;
      } else {
        skipIneligible += 1;
      }
    };

    if (hasActiveOnChainPreCheck) {
      const preDedupedCerts = deduplicateAndSortCertifications(candidate.certifications, nowSec);
      const preHasRevoked = preDedupedCerts.some(c => c.verificationStatus === 'revoked');
      const preHasEligible = preDedupedCerts.some(cert => {
        if (!ELIGIBLE_CERT_STATUSES.has(cert.verificationStatus)) return false;
        if (!ELIGIBLE_PROVENANCES.has(cert.provenance)) return false;
        if (typeof cert.expiresAt === 'string' && cert.expiresAt.trim().length > 0) {
          const expSec = parseCertificationExpiryUnixSec(cert.expiresAt);
          if (expSec !== null && expSec <= nowSec + MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS) {
            return false;
          }
        }
        return true;
      });
      // When stored JCS bytes are available, only trigger regulatory_revoked if the
      // active attestation actually cited a revoked cert; fall back to preHasRevoked
      // only when stored JCS bytes are absent.
      const shouldRevokePreCheck =
        !preHasEligible && (hasParsedStoredBundle ? activeCitesRevoked : preHasRevoked);
      if (shouldRevokePreCheck) {
        revocations.push({
          kind: 'revoke',
          masterProductId: masterId,
          slug,
          revocationReason: 'regulatory_revoked',
          target: {
            attestationId: existingPreCheck.id,
            attestationUid: existingPreCheck.attestationUid,
            schemaUid: existingPreCheck.schemaUid,
          },
        });
        revokeCount += 1;
        continue;
      }
    }

    if (candidate.status && candidate.status !== 'published') {
      pushSkipOrRevoke('not_published');
      continue;
    }

    if (
      candidate.entityType &&
      candidate.entityType.trim().toLowerCase() !== '' &&
      candidate.entityType.trim().toLowerCase() !== 'product'
    ) {
      pushSkipOrRevoke('non_physical_entity');
      continue;
    }

    // Fail-closed Zero-PII & Circular 86/2024 personal MST scan across all raw
    // candidate evidence fields before any filtering occurs.
    try {
      assertZeroPiiEvidence({
        originProfile: candidate.originProfile,
        identifiers: sanitizeIdentifiersForZeroPiiScan(candidate.identifiers),
        certifications: candidate.certifications,
        ...(candidate.enterpriseTaxId !== undefined
          ? { enterpriseTaxId: candidate.enterpriseTaxId }
          : {}),
      });
    } catch (err) {
      if (err instanceof OriginAttestationValidationError && PII_ERROR_CODES.has(err.code)) {
        pushSkipOrRevoke('zero_pii_rejected', err.code);
        continue;
      }
      pushSkipOrRevoke(
        'validation_failed',
        err instanceof OriginAttestationValidationError ? err.code : 'INVALID_INPUT'
      );
      continue;
    }

    const originCountry = candidate.originProfile?.countryOfOrigin?.trim().toUpperCase() ?? null;
    if (
      !candidate.originProfile ||
      candidate.originProfile.originStatus !== 'resolved' ||
      !originCountry ||
      !ISO2_COUNTRY_RE.test(originCountry)
    ) {
      pushSkipOrRevoke('unresolved_origin_profile');
      continue;
    }

    if (!ELIGIBLE_PROVENANCES.has(candidate.originProfile.provenance)) {
      pushSkipOrRevoke('disallowed_origin_provenance');
      continue;
    }

    const gtinSelection = selectBestEligibleGtin14(candidate.identifiers);
    if (!gtinSelection.ok) {
      pushSkipOrRevoke(gtinSelection.reason);
      continue;
    }
    const gtin14 = gtinSelection.gtin14;

    const dedupedCerts = deduplicateAndSortCertifications(candidate.certifications, nowSec);
    // Filter to verified, eligible-provenance certs that are not already expired
    // or expiring within the safety lead window (so one expired cert does not
    // block a product that has other valid active certifications).
    const eligibleCerts = dedupedCerts.filter(cert => {
      if (!ELIGIBLE_CERT_STATUSES.has(cert.verificationStatus)) return false;
      if (!ELIGIBLE_PROVENANCES.has(cert.provenance)) return false;
      if (typeof cert.expiresAt === 'string' && cert.expiresAt.trim().length > 0) {
        const expSec = parseCertificationExpiryUnixSec(cert.expiresAt);
        if (expSec !== null && expSec <= nowSec + MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS) {
          return false;
        }
      }
      return true;
    });

    if (eligibleCerts.length === 0) {
      const existingActive = candidate.existingActiveAttestation;
      const hasSameChainActive =
        existingActive !== null &&
        existingActive !== undefined &&
        existingActive.status === 'active' &&
        existingActive.chainId === config.chainId;
      const hasRevokedCert = dedupedCerts.some(c => c.verificationStatus === 'revoked');
      const shouldRevokeFallback = hasParsedStoredBundle ? activeCitesRevoked : hasRevokedCert;

      if (hasSameChainActive && shouldRevokeFallback) {
        revocations.push({
          kind: 'revoke',
          masterProductId: masterId,
          slug,
          revocationReason: 'regulatory_revoked',
          target: {
            attestationId: existingActive.id,
            attestationUid: existingActive.attestationUid,
            schemaUid: existingActive.schemaUid,
          },
        });
        revokeCount += 1;
        continue;
      }

      skips.push({
        masterProductId: masterId,
        slug,
        reason: hasSameChainActive
          ? 'active_attestation_lost_eligibility'
          : 'no_eligible_certifications',
      });
      skipIneligible += 1;
      continue;
    }

    const dosOrgId = candidate.dosOrgId ?? options.dosOrgId ?? null;
    if (!dosOrgId) {
      pushSkipOrRevoke('missing_dos_org_id');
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

    const basePayloadInput: BuildOriginAttestationInput = {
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
      built = buildOriginAttestationPayload(basePayloadInput);
    } catch (err) {
      if (err instanceof OriginAttestationValidationError) {
        if (PII_ERROR_CODES.has(err.code)) {
          pushSkipOrRevoke('zero_pii_rejected', err.code);
        } else {
          pushSkipOrRevoke('validation_failed', err.code);
        }
        continue;
      }
      pushSkipOrRevoke('validation_failed', 'UNKNOWN_VALIDATION_ERROR');
      continue;
    }

    const existing = candidate.existingActiveAttestation;
    const matchesSameChainActive =
      existing !== null &&
      existing !== undefined &&
      existing.status === 'active' &&
      existing.chainId === config.chainId;

    if (matchesSameChainActive) {
      // Fail-closed before any on-chain tx if target schemaUid differs from the
      // active attestation's schema_uid (trg_product_attestations_guard requires
      // same schema_uid for superseded_by_uid).
      if (schemaUid !== null && existing.schemaUid.toLowerCase() !== schemaUid.toLowerCase()) {
        pushSkipOrRevoke('schema_uid_mismatch');
        continue;
      }

      // Check near-expiry renewal window: only renew when the newly built
      // attestation actually extends expiration beyond the existing expiry
      // (prevents infinite renewal loops when expiry is capped by a soon-expiring cert).
      const existingExpiresAtSec = existing.expiresAt
        ? Math.floor(Date.parse(existing.expiresAt) / 1000)
        : null;
      const isRenewalGain =
        existingExpiresAtSec !== null &&
        Number.isFinite(existingExpiresAtSec) &&
        existingExpiresAtSec <= nowSec + renewalLeadSeconds &&
        built.easHeader.expirationTime > existingExpiresAtSec;

      if (!isRenewalGain) {
        let isUnchanged =
          existing.evidenceBundleHash.toLowerCase() === built.payload.certBundleHash.toLowerCase();

        // Cross-run idempotency: when `now` advances between runs, rebuild with
        // the stored `verifiedAt` and `expirationTime` from `canonical_jcs_bytes`
        // so identical underlying evidence produces the exact stored digest.
        if (!isUnchanged && existing.canonicalJcsBytes) {
          const storedTs = parseStoredActiveBundleTimestamps(existing.canonicalJcsBytes);
          if (
            storedTs &&
            storedTs.expirationTime > nowSec + MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS
          ) {
            try {
              const probeBuilt = buildOriginAttestationPayload({
                ...basePayloadInput,
                verifiedAt: storedTs.verifiedAt,
                expirationTime: storedTs.expirationTime,
                now: nowSec,
              });
              if (
                probeBuilt.payload.certBundleHash.toLowerCase() ===
                existing.evidenceBundleHash.toLowerCase()
              ) {
                isUnchanged = true;
              }
            } catch {
              // If stored timestamps violate new cert expiry bounds, proceed to supersede.
            }
          }
        }

        if (isUnchanged) {
          skips.push({
            masterProductId: masterId,
            slug,
            reason: 'already_attested_unchanged',
          });
          skipUnchanged += 1;
          continue;
        }
      }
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
    // Stable content fingerprint excluding `verifiedAt` and `expirationTime` so
    // persisted intents can be matched and replayed verbatim across retries.
    const stableBundle = {
      schema: built.evidenceBundle.schema,
      masterProductId: built.evidenceBundle.masterProductId,
      masterProductHash: built.evidenceBundle.masterProductHash,
      gtin14: built.evidenceBundle.gtin14,
      originCountry: built.evidenceBundle.originCountry,
      dosOrgId: built.evidenceBundle.dosOrgId,
      issuerOrgHash: built.evidenceBundle.issuerOrgHash,
      ...(built.evidenceBundle.enterpriseTaxId !== undefined
        ? { enterpriseTaxId: built.evidenceBundle.enterpriseTaxId }
        : {}),
      verifierTier: built.evidenceBundle.verifierTier,
      activeCertCount: built.evidenceBundle.activeCertCount,
      certifications: built.evidenceBundle.certifications,
    };
    const contentFingerprint = keccak256Utf8(JSON.stringify(stableBundle));
    const plannedRefUid = matchesSameChainActive ? existing.attestationUid : ZERO_BYTES32;
    const latestAttestationUid: Hex32 =
      normalizeHex32(candidate.latestAttestationUid) ??
      (matchesSameChainActive ? existing.attestationUid : ZERO_BYTES32);
    // Bind idempotencyKey strictly to exact `certBundleHash` (which commits to
    // exact JCS bytes, verifiedAt, and expirationTime) + `latestAttestationUid`
    // so two different canonical_jcs_bytes payloads can NEVER collide on one key.
    const idempotencyKey = keccak256Utf8(
      `RATE_ATTEST_IDEMPOTENCY_V1:${config.chainId}:${schemaUid ?? 'unpinned'}:${masterId}:${plannedRefUid}:${latestAttestationUid}:${built.payload.certBundleHash}`
    );

    if (matchesSameChainActive) {
      actions.push({
        kind: 'supersede',
        masterProductId: masterId,
        slug,
        built,
        encodedData,
        calldata,
        contentFingerprint,
        latestAttestationUid,
        idempotencyKey,
        supersedes: {
          attestationId: existing.id,
          attestationUid: existing.attestationUid,
          schemaUid: existing.schemaUid,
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
        contentFingerprint,
        latestAttestationUid,
        idempotencyKey,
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
    revocations,
    skips,
    counts: {
      total: sortedCandidates.length,
      attest: attestCount,
      supersede: supersedeCount,
      revoke: revokeCount,
      executable: actions.length + revocations.length,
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

/**
 * Plans and optionally executes DOS Chain product-origin attestations,
 * supersedes, regulatory revocations, and `--reconcile` recovery.
 *
 * Single-runner shared intent-store invariant: `--apply` and `--reconcile`
 * assume a single designated runner sharing one persistent intent store per
 * chain/environment. Concurrent `--apply` runs on separate hosts or separate
 * store paths are unsupported until a DB-backed intent/lock table exists.
 */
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
  const afterId = options.afterId ?? null;
  const onlySlugs = options.onlySlugs ?? [];
  const categorySlug = options.categorySlug ?? null;
  const recipient: HexAddress = options.recipient ?? ZERO_ADDRESS;
  const nowSec = resolveNowUnixSeconds(options.now);
  const nowIso = new Date(nowSec * 1000).toISOString();

  // Acquire exclusive run lock BEFORE fetchCandidates when --apply is set so
  // concurrent runs can never plan from stale pre-apply DB state.
  const releaseLock =
    apply && deps.repository.acquireRunLock
      ? await deps.repository.acquireRunLock()
      : () => undefined;

  try {
    const candidates = await deps.repository.fetchCandidates({
      chainId: config.chainId,
      limit,
      afterId,
      onlySlugs: onlySlugs.length > 0 ? onlySlugs : undefined,
      categorySlug,
    });

    const nextAfterId =
      candidates.length > 0
        ? ([...candidates]
            .map(c => c.masterProductId.trim().toLowerCase())
            .sort(compareUtf16)
            .at(-1) ?? null)
        : null;

    const plan = planProductOriginAttestations(candidates, {
      chain,
      schemaUid: options.schemaUid,
      dosOrgId: options.dosOrgId,
      recipient,
      now: nowSec,
      defaultTtlSeconds: options.defaultTtlSeconds,
      renewalLeadSeconds: options.renewalLeadSeconds,
    });

    if (options.reconcile === true && (!plan.schemaUid || !normalizeHex32(plan.schemaUid))) {
      throw new Error(
        `Cannot --reconcile on DOS Chain ${chain} (${config.chainId}) without a registered 32-byte schemaUid`
      );
    }
    if (options.reconcile === true && !deps.repository.listOpenIntents) {
      throw new Error(
        'Durable intent store (listOpenIntents) is required when --reconcile is enabled'
      );
    }
    if (options.reconcile === true && apply && !deps.repository.clearOpenIntent) {
      throw new Error(
        'Durable intent store (clearOpenIntent) is required when --reconcile --apply is enabled'
      );
    }

    const reconcilePlan: SupersedeReconciliationPlan =
      options.reconcile === true && deps.repository.planSupersedeReconciliation
        ? await deps.repository.planSupersedeReconciliation({ chainId: config.chainId })
        : { duplicateActiveCount: 0, missingOutboxCount: 0 };

    const openIntentsForReconcile: readonly PersistedAttestationIntent[] =
      options.reconcile === true && plan.schemaUid && deps.repository.listOpenIntents
        ? await deps.repository.listOpenIntents({
            chainId: config.chainId,
            schemaUid: plan.schemaUid,
          })
        : [];
    const reconciledIntentMasterIds = new Set(
      openIntentsForReconcile.map(i => i.masterProductId.trim().toLowerCase())
    );

    const candidateMasterIds = new Set(candidates.map(c => c.masterProductId.trim().toLowerCase()));
    const nonReconcileOpenIntents: readonly PersistedAttestationIntent[] =
      options.reconcile !== true && plan.schemaUid && deps.repository.listOpenIntents
        ? await deps.repository.listOpenIntents({
            chainId: config.chainId,
            schemaUid: plan.schemaUid,
          })
        : [];
    const openIntentsOutsideScope: OpenIntentOutsideScopeRecord[] = [];
    for (const openIntent of nonReconcileOpenIntents) {
      const normalizedMasterId = openIntent.masterProductId.trim().toLowerCase();
      if (!candidateMasterIds.has(normalizedMasterId)) {
        openIntentsOutsideScope.push({
          master_product_id: normalizedMasterId,
          idempotency_key: openIntent.idempotencyKey,
        });
      }
    }
    openIntentsOutsideScope.sort(
      (a, b) =>
        compareUtf16(a.master_product_id, b.master_product_id) ||
        compareUtf16(a.idempotency_key, b.idempotency_key)
    );

    const warnings: string[] = [];
    if (options.reconcile !== true && !plan.schemaUid && deps.repository.listOpenIntents) {
      warnings.push(
        `Cannot inspect open intents on DOS Chain ${chain} (${config.chainId}) because schemaUid is not configured; pass --schema-uid or set the chain schema env var to verify unresolved intents.`
      );
    }
    if (openIntentsOutsideScope.length > 0) {
      warnings.push(
        `Found ${openIntentsOutsideScope.length} unresolved open intent(s) outside the current filtered batch; an on-chain attestation may already exist without a DB row. Re-run with --reconcile --intent-store <path> to inspect and resolve.`
      );
    }

    // When --reconcile resolves open intents, skip planning new actions for those
    // products in the same run so the next run re-plans cleanly against recovered DB state.
    const effectiveActions =
      reconciledIntentMasterIds.size > 0
        ? plan.actions.filter(a => !reconciledIntentMasterIds.has(a.masterProductId))
        : plan.actions;
    const effectiveRevocations =
      reconciledIntentMasterIds.size > 0
        ? plan.revocations.filter(r => !reconciledIntentMasterIds.has(r.masterProductId))
        : plan.revocations;

    const reconcilePlannedCount =
      reconcilePlan.duplicateActiveCount +
      reconcilePlan.missingOutboxCount +
      openIntentsForReconcile.length;
    const totalExecutableCount =
      effectiveActions.length + effectiveRevocations.length + reconcilePlannedCount;
    const reportCounts = {
      ...plan.counts,
      reconcile_planned: reconcilePlannedCount,
      open_intents_outside_scope: openIntentsOutsideScope.length,
      executable: totalExecutableCount,
    };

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
          after_id: afterId,
          next_after_id: nextAfterId,
        },
        counts: reportCounts,
        writes: {
          chain_tx_submitted: 0,
          attestations_inserted: 0,
          attestations_superseded: 0,
          revocations_enqueued: 0,
          reconciled_duplicate_active: 0,
          reconciled_missing_outbox: 0,
          failures: 0,
        },
        warnings,
        open_intents_outside_scope: openIntentsOutsideScope,
        executed: [],
        failures: [],
        skips: plan.skips,
      };
    }

    // Guard 1: --expect <n> is mandatory and must match exact planned executable count (including reconcile).
    if (options.expect === undefined || options.expect === null) {
      throw new AttestationExpectMismatchError('attest', null, totalExecutableCount);
    }
    if (options.expect !== totalExecutableCount) {
      throw new AttestationExpectMismatchError('attest', options.expect, totalExecutableCount);
    }

    // Guard 2: Schema UID must be pinned/configured before submitting any on-chain tx.
    const schemaUid = plan.schemaUid;
    if (!schemaUid || !normalizeHex32(schemaUid)) {
      throw new Error(
        `Cannot --apply on DOS Chain ${chain} (${config.chainId}) without a registered 32-byte schemaUid`
      );
    }

    if (effectiveActions.length > 0 && !deps.transport) {
      throw new Error('DosChainAttestationTransport is required when --apply is enabled');
    }

    // Guard 3: Durable intent store is mandatory when --apply will submit attestations.
    if (
      effectiveActions.length > 0 &&
      (!deps.repository.loadOpenIntent ||
        !deps.repository.saveOpenIntent ||
        !deps.repository.clearOpenIntent)
    ) {
      throw new Error(
        'Durable intent persistence (loadOpenIntent/saveOpenIntent/clearOpenIntent) is required when --apply submits attestations'
      );
    }

    const validateAttestReceipt = (
      receipt: EasAttestTxReceipt,
      expectedBundleHash: Hex32
    ): { readonly attestationUid: Hex32; readonly txHash: Hex32 } => {
      const attestationUid = normalizeHex32(receipt.attestationUid);
      const txHash = normalizeHex32(receipt.txHash);
      if (!attestationUid || !txHash) {
        throw new Error('Chain transport returned invalid 32-byte attestationUid or txHash');
      }
      if (receipt.certBundleHash !== undefined) {
        const receiptHash = normalizeHex32(receipt.certBundleHash);
        if (!receiptHash || receiptHash !== expectedBundleHash.toLowerCase()) {
          throw new Error(
            `Receipt certBundleHash (${String(receipt.certBundleHash)}) does not match intent evidenceBundleHash (${expectedBundleHash}); refusing immutable DB insert`
          );
        }
      }
      return { attestationUid, txHash };
    };

    let reconciledDuplicateActive = 0;
    let reconciledMissingOutbox = 0;

    const executed: AttestationExecutionRecord[] = [];
    const failures: AttestationExecutionFailure[] = [];
    let chainTxSubmitted = 0;
    let attestationsInserted = 0;
    let attestationsSuperseded = 0;
    let revocationsEnqueued = 0;

    // 1. Resolve all open intents via read-only relayer lookup BEFORE running
    //    `reconcileSupersedeArtifacts` so any newly recovered active row is
    //    also healed by duplicate-active reconciliation (and if refUid != 0,
    //    supersedes + enqueues revocation for the prior row before clearing).
    const slugByMaster = new Map(
      candidates.map(c => [c.masterProductId.trim().toLowerCase(), c.slug.trim()])
    );
    if (options.reconcile === true && openIntentsForReconcile.length > 0) {
      for (const openIntent of openIntentsForReconcile) {
        let stage: AttestationExecutionFailureStage = 'intent_store';
        let confirmedUid: Hex32 | undefined;
        let confirmedTxHash: Hex32 | undefined;
        const slug = slugByMaster.get(openIntent.masterProductId) ?? openIntent.masterProductId;
        try {
          if (!deps.transport?.lookupAttestationByIdempotencyKey) {
            throw new Error(
              'Transport does not implement read-only lookupAttestationByIdempotencyKey required for --reconcile intent recovery'
            );
          }
          const receipt = await deps.transport.lookupAttestationByIdempotencyKey({
            chainId: config.chainId,
            idempotencyKey: openIntent.idempotencyKey,
          });
          if (receipt !== null) {
            const validated = validateAttestReceipt(receipt, openIntent.evidenceBundleHash);
            confirmedUid = validated.attestationUid;
            confirmedTxHash = validated.txHash;
            stage = 'insert_attestation';
            try {
              await deps.repository.insertAttestation({
                master_product_id: openIntent.masterProductId,
                chain_id: config.chainId,
                schema_uid: openIntent.schemaUid,
                attestation_uid: validated.attestationUid,
                evidence_bundle_hash: openIntent.evidenceBundleHash,
                canonical_jcs_bytes: openIntent.canonicalJcsJson,
                tx_hash: validated.txHash,
                verifier_tier: openIntent.payload.verifierTier,
                active_cert_count: openIntent.payload.activeCertCount,
                status: 'active',
                expires_at: new Date(openIntent.expirationTime * 1000).toISOString(),
              });
              attestationsInserted += 1;
            } catch (insErr) {
              const msg = insErr instanceof Error ? insErr.message : String(insErr);
              if (insErr instanceof PostgrestProtocolError || !msg.includes('duplicate key')) {
                throw insErr;
              }
            }

            if (openIntent.refUid !== ZERO_BYTES32 && openIntent.supersedesAttestationId) {
              stage = 'mark_superseded';
              await deps.repository.markAttestationSuperseded({
                attestationId: openIntent.supersedesAttestationId,
                supersededByUid: validated.attestationUid,
                revokedAt: nowIso,
              });
              attestationsSuperseded += 1;

              stage = 'enqueue_revocation';
              try {
                await deps.repository.enqueueRevocationOutbox({
                  attestationId: openIntent.supersedesAttestationId,
                  chainId: config.chainId,
                  schemaUid: openIntent.schemaUid,
                  attestationUid: openIntent.refUid,
                  revocationReason: 'superseded',
                  evidenceHash: openIntent.evidenceBundleHash,
                });
                revocationsEnqueued += 1;
              } catch (enqErr) {
                const msg = enqErr instanceof Error ? enqErr.message : String(enqErr);
                if (enqErr instanceof PostgrestProtocolError || !msg.includes('duplicate key')) {
                  throw enqErr;
                }
              }
            }

            executed.push({
              kind: openIntent.refUid !== ZERO_BYTES32 ? 'supersede' : 'attest',
              masterProductId: openIntent.masterProductId,
              slug,
              attestationUid: validated.attestationUid,
              txHash: validated.txHash,
              evidenceBundleHash: openIntent.evidenceBundleHash,
              ...(openIntent.refUid !== ZERO_BYTES32 ? { supersededUid: openIntent.refUid } : {}),
            });
          }
          if (deps.repository.clearOpenIntent) {
            await deps.repository.clearOpenIntent({
              chainId: config.chainId,
              schemaUid: openIntent.schemaUid,
              masterProductId: openIntent.masterProductId,
            });
          }
        } catch (err) {
          failures.push({
            masterProductId: openIntent.masterProductId,
            slug,
            stage,
            message: sanitizeAttestationErrorMessage(err, deps.secretsToRedact),
            ...(confirmedUid ? { attestationUid: confirmedUid } : {}),
            ...(confirmedTxHash ? { txHash: confirmedTxHash } : {}),
          });
        }
      }
    }

    // 2. Run supersede/outbox artifact reconciliation AFTER intent recovery so
    //    any newly recovered rows are included in duplicate-active healing.
    if (options.reconcile === true && deps.repository.reconcileSupersedeArtifacts) {
      const rec = await deps.repository.reconcileSupersedeArtifacts({
        chainId: config.chainId,
        nowIso,
      });
      reconciledDuplicateActive = rec.duplicateActiveSuperseded;
      reconciledMissingOutbox = rec.missingOutboxEnqueued;
    }

    // Surface unresolved open intents on skipped or revoked products when NOT reconciling.
    // When an open intent's hash already matches the active DB row, finish any pending
    // supersede/outbox step before clearing so a prior crash after insert never strands
    // an older active row on-chain.
    const activeByMaster = new Map<string, ExistingActiveAttestation>();
    for (const c of candidates) {
      const active = c.existingActiveAttestation;
      if (active && active.status === 'active' && active.chainId === config.chainId) {
        activeByMaster.set(c.masterProductId.trim().toLowerCase(), active);
      }
    }
    const finishPendingSupersedeForIntent = async (
      intent: PersistedAttestationIntent,
      activeRowUid: Hex32
    ): Promise<void> => {
      if (intent.refUid === ZERO_BYTES32 || !intent.supersedesAttestationId) return;
      await deps.repository.markAttestationSuperseded({
        attestationId: intent.supersedesAttestationId,
        supersededByUid: activeRowUid,
        revokedAt: nowIso,
      });
      attestationsSuperseded += 1;
      await deps.repository.enqueueRevocationOutbox({
        attestationId: intent.supersedesAttestationId,
        chainId: config.chainId,
        schemaUid: intent.schemaUid,
        attestationUid: intent.refUid,
        revocationReason: 'superseded',
        evidenceHash: intent.evidenceBundleHash,
      });
      revocationsEnqueued += 1;
    };

    if (options.reconcile !== true && nonReconcileOpenIntents.length > 0) {
      const plannedMasterIds = new Set(effectiveActions.map(a => a.masterProductId));
      const skippedByMaster = new Map(plan.skips.map(s => [s.masterProductId, s]));
      const revokedByMaster = new Map(effectiveRevocations.map(r => [r.masterProductId, r]));
      for (const openIntent of nonReconcileOpenIntents) {
        const normalizedMasterId = openIntent.masterProductId.trim().toLowerCase();
        if (!candidateMasterIds.has(normalizedMasterId)) continue;
        if (plannedMasterIds.has(normalizedMasterId)) continue;
        const activeRow = activeByMaster.get(normalizedMasterId);
        if (
          activeRow &&
          activeRow.evidenceBundleHash.toLowerCase() ===
            openIntent.evidenceBundleHash.toLowerCase() &&
          deps.repository.clearOpenIntent
        ) {
          try {
            await finishPendingSupersedeForIntent(openIntent, activeRow.attestationUid);
            await deps.repository.clearOpenIntent({
              chainId: config.chainId,
              schemaUid,
              masterProductId: openIntent.masterProductId,
            });
          } catch (err) {
            failures.push({
              masterProductId: normalizedMasterId,
              slug: slugByMaster.get(normalizedMasterId) ?? normalizedMasterId,
              stage: 'mark_superseded',
              message: sanitizeAttestationErrorMessage(err, deps.secretsToRedact),
              attestationUid: activeRow.attestationUid,
            });
          }
          continue;
        }
        const skipped = skippedByMaster.get(normalizedMasterId);
        if (skipped) {
          failures.push({
            masterProductId: normalizedMasterId,
            slug: skipped.slug,
            stage: 'intent_store',
            message: `Unresolved open intent exists for skipped product (${skipped.reason}, key ${openIntent.idempotencyKey}); re-run with --reconcile to resolve`,
          });
          continue;
        }
        const rev = revokedByMaster.get(normalizedMasterId);
        if (rev) {
          failures.push({
            masterProductId: normalizedMasterId,
            slug: rev.slug,
            stage: 'intent_store',
            message: `Unresolved open intent exists for revoked product (key ${openIntent.idempotencyKey}); re-run with --reconcile to resolve orphaned mint`,
          });
        }
      }
    }

    for (const action of effectiveActions) {
      const refUid = action.supersedes ? action.supersedes.attestationUid : ZERO_BYTES32;
      const defaultCalldata =
        action.calldata ??
        encodeEasAttestCalldata({
          schemaUid,
          recipient,
          expirationTime: action.built.easHeader.expirationTime,
          revocable: true,
          refUid,
          encodedData: action.encodedData,
        });

      let stage: AttestationExecutionFailureStage = 'intent_store';
      let confirmedUid: Hex32 | undefined;
      let confirmedTxHash: Hex32 | undefined;

      try {
        const existingIntent = await deps.repository.loadOpenIntent!({
          chainId: config.chainId,
          schemaUid,
          masterProductId: action.masterProductId,
        });

        const buildNewIntent = (): PersistedAttestationIntent => ({
          chainId: config.chainId,
          schemaUid,
          masterProductId: action.masterProductId,
          refUid,
          ...(action.supersedes
            ? { supersedesAttestationId: action.supersedes.attestationId }
            : {}),
          latestAttestationUid: action.latestAttestationUid,
          contentFingerprint: action.contentFingerprint,
          idempotencyKey: action.idempotencyKey,
          evidenceBundleHash: action.built.payload.certBundleHash,
          canonicalJcsJson: action.built.canonicalJcsJson,
          expirationTime: action.built.easHeader.expirationTime,
          encodedData: action.encodedData,
          calldata: defaultCalldata,
          payload: action.built.payload,
        });

        let activeIntent: PersistedAttestationIntent;
        if (existingIntent) {
          const alreadyRecordedInDb =
            action.supersedes !== undefined &&
            existingIntent.evidenceBundleHash.toLowerCase() ===
              action.supersedes.previousEvidenceBundleHash.toLowerCase();

          if (alreadyRecordedInDb && action.supersedes) {
            await finishPendingSupersedeForIntent(existingIntent, action.supersedes.attestationUid);
            await deps.repository.clearOpenIntent!({
              chainId: config.chainId,
              schemaUid,
              masterProductId: action.masterProductId,
            });
            activeIntent = buildNewIntent();
            await deps.repository.saveOpenIntent!(activeIntent);
          } else if (
            existingIntent.contentFingerprint === action.contentFingerprint &&
            existingIntent.refUid === refUid &&
            existingIntent.latestAttestationUid === action.latestAttestationUid &&
            existingIntent.expirationTime > nowSec + MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS
          ) {
            activeIntent = existingIntent;
          } else {
            throw new Error(
              `Unresolved open intent exists for ${action.masterProductId} (key ${existingIntent.idempotencyKey}, hash ${existingIntent.evidenceBundleHash}); re-run with --reconcile to resolve before submitting a new attestation`
            );
          }
        } else {
          activeIntent = buildNewIntent();
          await deps.repository.saveOpenIntent!(activeIntent);
        }

        stage = 'chain_tx';
        const receipt = await deps.transport!.attest({
          chainId: config.chainId,
          contractAddress: config.contracts.DOSAttester,
          schemaUid,
          recipient,
          expirationTime: activeIntent.expirationTime,
          revocable: true,
          refUid: activeIntent.refUid,
          encodedData: activeIntent.encodedData,
          calldata: activeIntent.calldata,
          idempotencyKey: activeIntent.idempotencyKey,
          payload: activeIntent.payload,
        });
        chainTxSubmitted += 1;

        const { attestationUid, txHash } = validateAttestReceipt(
          receipt,
          activeIntent.evidenceBundleHash
        );
        confirmedUid = attestationUid;
        confirmedTxHash = txHash;

        stage = 'insert_attestation';
        const expiresAtIso = new Date(activeIntent.expirationTime * 1000).toISOString();

        await deps.repository.insertAttestation({
          master_product_id: action.masterProductId,
          chain_id: config.chainId,
          schema_uid: schemaUid,
          attestation_uid: attestationUid,
          evidence_bundle_hash: activeIntent.evidenceBundleHash,
          canonical_jcs_bytes: activeIntent.canonicalJcsJson,
          tx_hash: txHash,
          verifier_tier: activeIntent.payload.verifierTier,
          active_cert_count: activeIntent.payload.activeCertCount,
          status: 'active',
          expires_at: expiresAtIso,
        });
        attestationsInserted += 1;

        if (action.kind === 'supersede' && action.supersedes) {
          stage = 'mark_superseded';
          await deps.repository.markAttestationSuperseded({
            attestationId: action.supersedes.attestationId,
            supersededByUid: attestationUid,
            revokedAt: nowIso,
          });
          attestationsSuperseded += 1;

          stage = 'enqueue_revocation';
          await deps.repository.enqueueRevocationOutbox({
            attestationId: action.supersedes.attestationId,
            chainId: config.chainId,
            schemaUid: action.supersedes.schemaUid,
            attestationUid: action.supersedes.attestationUid,
            revocationReason: 'superseded',
            evidenceHash: activeIntent.evidenceBundleHash,
          });
          revocationsEnqueued += 1;
        }

        // Clear intent ONLY after insert + supersede mark + outbox enqueue all succeed,
        // so a crash or error mid-supersede is finished cleanly on the next run.
        await deps.repository.clearOpenIntent!({
          chainId: config.chainId,
          schemaUid,
          masterProductId: action.masterProductId,
        });

        executed.push({
          kind: action.kind,
          masterProductId: action.masterProductId,
          slug: action.slug,
          attestationUid,
          txHash,
          evidenceBundleHash: activeIntent.evidenceBundleHash,
          ...(action.supersedes ? { supersededUid: action.supersedes.attestationUid } : {}),
        });
      } catch (err) {
        failures.push({
          masterProductId: action.masterProductId,
          slug: action.slug,
          stage,
          message: sanitizeAttestationErrorMessage(err, deps.secretsToRedact),
          ...(confirmedUid ? { attestationUid: confirmedUid } : {}),
          ...(confirmedTxHash ? { txHash: confirmedTxHash } : {}),
        });
      }
    }

    for (const rev of effectiveRevocations) {
      let stage: AttestationExecutionFailureStage = 'enqueue_revocation';
      try {
        try {
          await deps.repository.enqueueRevocationOutbox({
            attestationId: rev.target.attestationId,
            chainId: config.chainId,
            schemaUid: rev.target.schemaUid,
            attestationUid: rev.target.attestationUid,
            revocationReason: 'regulatory_revoked',
            evidenceHash: null,
          });
          revocationsEnqueued += 1;
        } catch (enqueueErr) {
          const msg = enqueueErr instanceof Error ? enqueueErr.message : String(enqueueErr);
          if (enqueueErr instanceof PostgrestProtocolError || !msg.includes('duplicate key')) {
            throw enqueueErr;
          }
        }

        stage = 'mark_regulatory_revoked';
        if (deps.repository.markAttestationRegulatoryRevoked) {
          await deps.repository.markAttestationRegulatoryRevoked({
            attestationId: rev.target.attestationId,
            revokedAt: nowIso,
          });
        }

        executed.push({
          kind: 'revoke',
          masterProductId: rev.masterProductId,
          slug: rev.slug,
          attestationUid: rev.target.attestationUid,
        });
      } catch (err) {
        failures.push({
          masterProductId: rev.masterProductId,
          slug: rev.slug,
          stage,
          message: sanitizeAttestationErrorMessage(err, deps.secretsToRedact),
          attestationUid: rev.target.attestationUid,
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
        after_id: afterId,
        next_after_id: nextAfterId,
      },
      counts: reportCounts,
      writes: {
        chain_tx_submitted: chainTxSubmitted,
        attestations_inserted: attestationsInserted,
        attestations_superseded: attestationsSuperseded,
        revocations_enqueued: revocationsEnqueued,
        reconciled_duplicate_active: reconciledDuplicateActive,
        reconciled_missing_outbox: reconciledMissingOutbox,
        failures: failures.length,
      },
      warnings,
      open_intents_outside_scope: openIntentsOutsideScope,
      executed,
      failures,
      skips: plan.skips,
    };
  } finally {
    releaseLock();
  }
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
  const processingLeaseSeconds = options.processingLeaseSeconds ?? DEFAULT_PROCESSING_LEASE_SECONDS;
  const staleProcessingBeforeIso = new Date((nowSec - processingLeaseSeconds) * 1000).toISOString();

  const dueJobs = await deps.repository.fetchPendingRevocations({
    chainId: config.chainId,
    limit,
    nowIso,
    staleProcessingBeforeIso,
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
        claimed: 0,
        skipped_already_claimed: 0,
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
  let claimedCount = 0;
  let skippedAlreadyClaimed = 0;
  let chainTxSubmitted = 0;
  let outboxCompleted = 0;
  let outboxFailedUpdates = 0;
  let retriedCount = 0;
  let failedTerminalCount = 0;

  for (const job of dueJobs) {
    if (deps.repository.claimPendingRevocation) {
      try {
        const expectedStatus = job.status === 'processing' ? 'processing' : 'pending';
        const claimed = await deps.repository.claimPendingRevocation({
          id: job.id,
          expectedStatus,
          expectedAttemptCount: job.attemptCount,
          nowIso,
          staleProcessingBeforeIso,
        });
        if (!claimed) {
          skippedAlreadyClaimed += 1;
          continue;
        }
      } catch (err) {
        const lastError = sanitizeAttestationErrorMessage(err, deps.secretsToRedact);
        failedTerminalCount += 1;
        failures.push({
          outboxId: job.id,
          attestationUid: job.attestationUid,
          status: job.status === 'processing' ? 'processing' : 'pending',
          attemptCount: job.attemptCount,
          nextAttemptAt: job.nextAttemptAt,
          lastError,
        });
        continue;
      }
    }
    claimedCount += 1;

    const nextAttemptCount = job.attemptCount + 1;
    const calldata = encodeEasRevokeCalldata({
      schemaUid: job.schemaUid,
      attestationUid: job.attestationUid,
    });
    const idempotencyKey = keccak256Utf8(
      `RATE_REVOKE_IDEMPOTENCY_V1:${config.chainId}:${job.schemaUid}:${job.attestationUid}`
    );

    let confirmedRevokeTxHash: Hex32 | null = null;
    try {
      const receipt = await deps.transport.revoke({
        chainId: config.chainId,
        contractAddress: config.contracts.DOSAttester,
        schemaUid: job.schemaUid,
        attestationUid: job.attestationUid,
        calldata,
        idempotencyKey,
      });
      chainTxSubmitted += 1;

      const revocationTxHash = normalizeHex32(receipt.txHash);
      if (!revocationTxHash) {
        throw new Error('Chain transport returned invalid 32-byte revocation txHash');
      }
      confirmedRevokeTxHash = revocationTxHash;
    } catch (err) {
      const lastError = sanitizeAttestationErrorMessage(err, deps.secretsToRedact);
      const isTerminal = nextAttemptCount >= maxAttempts;
      const desiredStatus: 'pending' | 'failed' = isTerminal ? 'failed' : 'pending';
      const backoffSeconds = Math.min(
        baseBackoffSeconds * 2 ** Math.min(job.attemptCount, 10),
        MAX_REVOCATION_BACKOFF_SECONDS
      );
      const nextAttemptAt = new Date((nowSec + backoffSeconds) * 1000).toISOString();

      let persistedStatus: 'pending' | 'processing' | 'failed' = desiredStatus;
      try {
        await deps.repository.recordRevocationFailure({
          id: job.id,
          status: desiredStatus,
          attemptCount: nextAttemptCount,
          nextAttemptAt,
          lastError,
        });
        outboxFailedUpdates += 1;
      } catch {
        // DB failure write failed: job remains in `processing` until lease reclaim.
        persistedStatus = 'processing';
      }

      if (persistedStatus === 'failed' || persistedStatus === 'processing') {
        failedTerminalCount += 1;
      } else {
        retriedCount += 1;
      }

      failures.push({
        outboxId: job.id,
        attestationUid: job.attestationUid,
        status: persistedStatus,
        attemptCount: nextAttemptCount,
        nextAttemptAt,
        lastError,
      });
      continue;
    }

    // Separate post-tx DB completion handling: retry DB write once with the
    // known confirmed txHash, and NEVER flip an already-revoked tx back to
    // `pending` (which would cause a duplicate on-chain revoke).
    let markedCompleted = false;
    let completionErr: unknown;
    for (let dbTry = 0; dbTry < 2; dbTry += 1) {
      try {
        await deps.repository.markRevocationCompleted({
          id: job.id,
          revocationTxHash: confirmedRevokeTxHash,
          processedAt: nowIso,
          attemptCount: nextAttemptCount,
        });
        markedCompleted = true;
        break;
      } catch (err) {
        completionErr = err;
      }
    }

    if (markedCompleted) {
      outboxCompleted += 1;
      completed.push({
        outboxId: job.id,
        attestationUid: job.attestationUid,
        revocationReason: job.revocationReason,
        revocationTxHash: confirmedRevokeTxHash,
        attemptCount: nextAttemptCount,
      });
    } else {
      failedTerminalCount += 1;
      failures.push({
        outboxId: job.id,
        attestationUid: job.attestationUid,
        status: 'processing',
        attemptCount: nextAttemptCount,
        nextAttemptAt: nowIso,
        lastError: sanitizeAttestationErrorMessage(completionErr, deps.secretsToRedact),
        revocationTxHash: confirmedRevokeTxHash,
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
      claimed: claimedCount,
      skipped_already_claimed: skippedAlreadyClaimed,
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

export interface AttestationIntentStore {
  readonly acquireRunLock?: () => Promise<() => void>;
  readonly listOpenIntents?: (params: {
    readonly chainId: DosChainId;
    readonly schemaUid: Hex32;
  }) => Promise<readonly PersistedAttestationIntent[]>;
  readonly loadOpenIntent: (params: {
    readonly chainId: DosChainId;
    readonly schemaUid: Hex32;
    readonly masterProductId: string;
  }) => Promise<PersistedAttestationIntent | null>;
  readonly saveOpenIntent: (intent: PersistedAttestationIntent) => Promise<void>;
  readonly clearOpenIntent: (params: {
    readonly chainId: DosChainId;
    readonly schemaUid: Hex32;
    readonly masterProductId: string;
  }) => Promise<void>;
}

/**
 * Durable local atomic-rename JSON intent store with an exclusive run lockfile
 * (`O_CREAT | O_EXCL`) so concurrent `--apply` processes on the same host and
 * store path cannot interleave reads/writes or double-mint, and post-tx DB
 * failures replay the exact same `idempotencyKey`, `calldata`, and
 * `canonicalJcsJson`.
 *
 * Single-runner shared `--intent-store` invariant: because the lockfile and
 * intent ledger live on the local filesystem, concurrent `--apply` runs on
 * separate hosts or against separate `--intent-store` paths are unsupported
 * until a DB-backed intent/lock table exists.
 */
export function createFileAttestationIntentStore(filePath: string): AttestationIntentStore {
  const resolved = path.resolve(filePath);
  const lockPath = `${resolved}.lock`;
  const keyOf = (chainId: DosChainId, schemaUid: Hex32, masterProductId: string): string =>
    `${chainId}:${schemaUid.toLowerCase()}:${masterProductId.toLowerCase()}`;

  const readAll = (): Record<string, PersistedAttestationIntent> => {
    let raw: string;
    try {
      raw = fs.readFileSync(resolved, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return {};
      }
      throw new Error(
        `Failed to read attestation intent store (${path.basename(resolved)}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!raw.trim()) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Corrupt attestation intent store (${path.basename(resolved)}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid attestation intent store format (${path.basename(resolved)})`);
    }
    return parsed as Record<string, PersistedAttestationIntent>;
  };

  const writeAll = (data: Record<string, PersistedAttestationIntent>): void => {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const tmpPath = `${resolved}.${process.pid}.tmp`;
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, resolved);
    try {
      const dirFd = fs.openSync(path.dirname(resolved), 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync is best-effort on platforms/filesystems that reject O_RDONLY dir fsync.
    }
  };

  return {
    async acquireRunLock() {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      let fd: number;
      try {
        fd = fs.openSync(lockPath, 'wx');
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw err;
        }
        let holderInfo = 'unknown PID';
        try {
          const firstLine = fs.readFileSync(lockPath, 'utf8').split('\n')[0]?.trim() ?? '';
          if (firstLine) holderInfo = `PID ${firstLine}`;
        } catch {
          // Keep default holderInfo.
        }
        throw new Error(
          `Intent store lock (${path.basename(lockPath)}, ${holderInfo}) already exists; refusing concurrent run (remove stale lock manually if holder crashed)`
        );
      }
      try {
        fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Ignore if already removed.
        }
      };
    },
    async listOpenIntents(params) {
      const all = readAll();
      const targetSchema = params.schemaUid.toLowerCase();
      return Object.values(all).filter(
        intent =>
          intent.chainId === params.chainId && intent.schemaUid.toLowerCase() === targetSchema
      );
    },
    async loadOpenIntent(params) {
      const all = readAll();
      return all[keyOf(params.chainId, params.schemaUid, params.masterProductId)] ?? null;
    },
    async saveOpenIntent(intent) {
      const all = readAll();
      all[keyOf(intent.chainId, intent.schemaUid, intent.masterProductId)] = intent;
      writeAll(all);
    },
    async clearOpenIntent(params) {
      const all = readAll();
      const k = keyOf(params.chainId, params.schemaUid, params.masterProductId);
      if (k in all) {
        delete all[k];
        writeAll(all);
      }
    },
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

type ParsedPostgrestStatus =
  | { readonly ok: true; readonly status: number | null }
  | { readonly ok: false; readonly reason: string };

interface InspectedPostgrestEnvelope {
  readonly obj: Record<string, unknown>;
  readonly hasOwnData: boolean;
  readonly rawError: unknown;
  readonly parsedStatus: ParsedPostgrestStatus;
}

function safeHasOwnPostgrestProp(
  obj: object,
  key: string
): boolean | typeof POSTGREST_OWN_PROP_THREW {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return POSTGREST_OWN_PROP_THREW;
  }
}

function readPostgrestOwnProp(obj: object, key: string): unknown {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return POSTGREST_OWN_PROP_THREW;
  }
}

function isPlainPostgrestObject(
  value: unknown
):
  | { readonly ok: true; readonly obj: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string } {
  if (typeof value !== 'object' || value === null) {
    return {
      ok: false,
      reason: `expected plain object, got ${value === null ? 'null' : typeof value}`,
    };
  }
  try {
    if (Array.isArray(value)) {
      return { ok: false, reason: 'expected plain object, got array' };
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false, reason: 'expected plain object, got non-plain object' };
    }
    return { ok: true, obj: value as Record<string, unknown> };
  } catch {
    return { ok: false, reason: 'object inspection threw' };
  }
}

function extractPostgrestErrorMessage(rawError: unknown): string {
  if (typeof rawError === 'string') {
    const trimmed = rawError.trim();
    return trimmed ? sanitizeAttestationErrorMessage(trimmed) : 'Unknown PostgREST error';
  }
  if (typeof rawError === 'object' && rawError !== null) {
    let isArr = false;
    try {
      isArr = Array.isArray(rawError);
    } catch {
      return 'Unknown PostgREST error';
    }
    if (!isArr) {
      const msg = readPostgrestOwnProp(rawError, 'message');
      if (msg === POSTGREST_OWN_PROP_THREW) {
        return 'PostgREST error message getter threw';
      }
      if (typeof msg === 'string' && msg.trim()) {
        return sanitizeAttestationErrorMessage(msg);
      }
      const code = readPostgrestOwnProp(rawError, 'code');
      if (code === POSTGREST_OWN_PROP_THREW) {
        return 'PostgREST error code getter threw';
      }
      if (typeof code === 'string' && code.trim()) {
        return sanitizeAttestationErrorMessage(`PostgREST error code ${code}`);
      }
      if (rawError instanceof Error) {
        return sanitizeAttestationErrorMessage(rawError);
      }
    }
  }
  return 'Unknown PostgREST error';
}

function parsePostgrestHttpStatus(raw: object): ParsedPostgrestStatus {
  const hasStatus = safeHasOwnPostgrestProp(raw, 'status');
  if (hasStatus === POSTGREST_OWN_PROP_THREW) {
    return { ok: false, reason: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) {
    return { ok: true, status: null };
  }
  const rawStatus = readPostgrestOwnProp(raw, 'status');
  if (rawStatus === POSTGREST_OWN_PROP_THREW) {
    return { ok: false, reason: 'PostgREST response status getter threw' };
  }
  if (rawStatus === undefined) {
    return { ok: true, status: null };
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isFinite(rawStatus) ||
    !Number.isInteger(rawStatus) ||
    Object.is(rawStatus, -0)
  ) {
    const statusDesc =
      typeof rawStatus === 'number'
        ? Object.is(rawStatus, -0)
          ? '-0'
          : String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return { ok: false, reason: `PostgREST returned invalid HTTP status (${statusDesc})` };
  }
  if (rawStatus !== 0 && (rawStatus < 100 || rawStatus > 599)) {
    return { ok: false, reason: `PostgREST returned invalid HTTP status (${rawStatus})` };
  }
  return { ok: true, status: rawStatus };
}

function inspectPostgrestEnvelope(raw: unknown, context: string): InspectedPostgrestEnvelope {
  const plain = isPlainPostgrestObject(raw);
  if (!plain.ok) {
    throw new PostgrestProtocolError(
      `${context}: PostgREST returned malformed response envelope (${plain.reason})`
    );
  }
  const hasOwnData = safeHasOwnPostgrestProp(plain.obj, 'data');
  const hasOwnError = safeHasOwnPostgrestProp(plain.obj, 'error');
  if (hasOwnData === POSTGREST_OWN_PROP_THREW || hasOwnError === POSTGREST_OWN_PROP_THREW) {
    throw new PostgrestProtocolError(`${context}: PostgREST response envelope inspection threw`);
  }
  if (!hasOwnData && !hasOwnError) {
    throw new PostgrestProtocolError(
      `${context}: PostgREST returned malformed response envelope (missing both data and error)`
    );
  }
  const rawError = hasOwnError ? readPostgrestOwnProp(plain.obj, 'error') : undefined;
  if (rawError === POSTGREST_OWN_PROP_THREW) {
    throw new PostgrestProtocolError(`${context}: PostgREST response error getter threw`);
  }
  const parsedStatus = parsePostgrestHttpStatus(plain.obj);
  return {
    obj: plain.obj,
    hasOwnData,
    rawError,
    parsedStatus,
  };
}

function isDuplicateKeyPostgrestError(error: unknown, status: number | null | undefined): boolean {
  if (status !== undefined && status !== null) {
    if (
      typeof status !== 'number' ||
      !Number.isFinite(status) ||
      !Number.isInteger(status) ||
      Object.is(status, -0) ||
      status === 0 ||
      status === 429 ||
      status >= 500 ||
      status < 400 ||
      status > 599
    ) {
      return false;
    }
  }
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  try {
    if (Array.isArray(error)) {
      return false;
    }
  } catch {
    return false;
  }
  const code = readPostgrestOwnProp(error, 'code');
  if (code === POSTGREST_OWN_PROP_THREW) {
    return false;
  }
  if (code === '23505') {
    return true;
  }
  const message = readPostgrestOwnProp(error, 'message');
  if (message === POSTGREST_OWN_PROP_THREW) {
    return false;
  }
  if (typeof message === 'string' && message.toLowerCase().includes('duplicate key')) {
    return true;
  }
  return false;
}

function formatPostgrestStatusSuffix(status: number | null): string {
  if (status === null) return '';
  if (status === 0 || status === 429 || status < 200 || status >= 300) {
    return ` (HTTP ${status})`;
  }
  return '';
}

function isNonClientErrorStatus(status: number | null): boolean {
  return status !== null && (status === 0 || status === 429 || status >= 500 || status < 400);
}

function throwPostgrestErrorResponse(
  rawError: unknown,
  status: number | null,
  context: string
): never {
  if (isNonClientErrorStatus(status)) {
    throw new PostgrestProtocolError(`${context}: PostgREST returned HTTP status ${status}`);
  }
  throw new Error(
    `${context}: ${extractPostgrestErrorMessage(rawError)}${formatPostgrestStatusSuffix(status)}`
  );
}

function assertPostgrestArrayResponse<T extends Record<string, unknown>>(
  raw: unknown,
  context: string
): readonly T[] {
  const { obj, hasOwnData, rawError, parsedStatus } = inspectPostgrestEnvelope(raw, context);
  if (!parsedStatus.ok) {
    throw new PostgrestProtocolError(`${context}: ${parsedStatus.reason}`);
  }
  if (rawError !== undefined && rawError !== null) {
    throwPostgrestErrorResponse(rawError, parsedStatus.status, context);
  }
  if (
    parsedStatus.status !== null &&
    (parsedStatus.status === 0 ||
      parsedStatus.status === 204 ||
      parsedStatus.status === 429 ||
      parsedStatus.status < 200 ||
      parsedStatus.status >= 300)
  ) {
    throw new PostgrestProtocolError(
      `${context}: PostgREST returned HTTP status ${parsedStatus.status}`
    );
  }
  if (!hasOwnData) {
    throw new PostgrestProtocolError(`${context}: PostgREST response missing own data property`);
  }
  const rawData = readPostgrestOwnProp(obj, 'data');
  if (rawData === POSTGREST_OWN_PROP_THREW) {
    throw new PostgrestProtocolError(`${context}: PostgREST response data getter threw`);
  }
  let isArray = false;
  try {
    isArray = Array.isArray(rawData);
  } catch {
    throw new PostgrestProtocolError(`${context}: PostgREST response data validation threw`);
  }
  if (!isArray) {
    const dataDesc = rawData === null ? 'null' : typeof rawData;
    throw new PostgrestProtocolError(`${context}: PostgREST returned non-array data (${dataDesc})`);
  }
  let length = 0;
  try {
    length = (rawData as unknown[]).length;
  } catch {
    throw new PostgrestProtocolError(`${context}: PostgREST response data validation threw`);
  }
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_POSTGREST_PAGE_ROWS) {
    throw new PostgrestProtocolError(`${context}: PostgREST returned invalid array length`);
  }
  const rows: T[] = [];
  for (let i = 0; i < length; i += 1) {
    let hasIndex = false;
    let element: unknown;
    try {
      hasIndex = Object.prototype.hasOwnProperty.call(rawData, i);
      if (hasIndex) {
        element = (rawData as unknown[])[i];
      }
    } catch {
      throw new PostgrestProtocolError(`${context}: PostgREST response row getter threw`);
    }
    if (!hasIndex) {
      throw new PostgrestProtocolError(`${context}: PostgREST returned sparse array data`);
    }
    const plainRow = isPlainPostgrestObject(element);
    if (!plainRow.ok) {
      throw new PostgrestProtocolError(
        `${context}: PostgREST returned malformed row (${plainRow.reason})`
      );
    }
    rows.push(plainRow.obj as T);
  }
  return rows;
}

function assertPostgrestMaybeSingleResponse(
  raw: unknown,
  context: string
): Record<string, unknown> | null {
  const { obj, hasOwnData, rawError, parsedStatus } = inspectPostgrestEnvelope(raw, context);
  if (!parsedStatus.ok) {
    throw new PostgrestProtocolError(`${context}: ${parsedStatus.reason}`);
  }
  if (rawError !== undefined && rawError !== null) {
    throwPostgrestErrorResponse(rawError, parsedStatus.status, context);
  }
  if (
    parsedStatus.status !== null &&
    (parsedStatus.status === 0 ||
      parsedStatus.status === 204 ||
      parsedStatus.status === 429 ||
      parsedStatus.status < 200 ||
      parsedStatus.status >= 300)
  ) {
    throw new PostgrestProtocolError(
      `${context}: PostgREST returned HTTP status ${parsedStatus.status}`
    );
  }
  if (!hasOwnData) {
    throw new PostgrestProtocolError(`${context}: PostgREST response missing own data property`);
  }
  const rawData = readPostgrestOwnProp(obj, 'data');
  if (rawData === POSTGREST_OWN_PROP_THREW) {
    throw new PostgrestProtocolError(`${context}: PostgREST response data getter threw`);
  }
  if (rawData === null) {
    return null;
  }
  const plainData = isPlainPostgrestObject(rawData);
  if (!plainData.ok) {
    throw new PostgrestProtocolError(
      `${context}: PostgREST returned malformed single-row data (${plainData.reason})`
    );
  }
  return plainData.obj;
}

function assertPostgrestSingleResponse(raw: unknown, context: string): Record<string, unknown> {
  const row = assertPostgrestMaybeSingleResponse(raw, context);
  if (row === null) {
    throw new PostgrestProtocolError(
      `${context}: PostgREST returned null data for single-row query`
    );
  }
  return row;
}

function assertPostgrestMutationResponse(
  raw: unknown,
  context: string,
  options?: { readonly allowDuplicateKey?: boolean }
): { readonly duplicateKey: boolean } {
  const { obj, hasOwnData, rawError, parsedStatus } = inspectPostgrestEnvelope(raw, context);
  if (!parsedStatus.ok) {
    throw new PostgrestProtocolError(`${context}: ${parsedStatus.reason}`);
  }
  const rawData = hasOwnData ? readPostgrestOwnProp(obj, 'data') : undefined;
  if (rawData === POSTGREST_OWN_PROP_THREW) {
    throw new PostgrestProtocolError(`${context}: PostgREST response data getter threw`);
  }
  if (rawError !== undefined && rawError !== null) {
    if (options?.allowDuplicateKey && isDuplicateKeyPostgrestError(rawError, parsedStatus.status)) {
      return { duplicateKey: true };
    }
    throwPostgrestErrorResponse(rawError, parsedStatus.status, context);
  }
  if (rawError === undefined && rawData === undefined) {
    throw new PostgrestProtocolError(
      `${context}: PostgREST returned malformed response envelope (missing both data and error)`
    );
  }
  if (
    parsedStatus.status !== null &&
    (parsedStatus.status === 0 ||
      parsedStatus.status === 429 ||
      parsedStatus.status < 200 ||
      parsedStatus.status >= 300)
  ) {
    throw new PostgrestProtocolError(
      `${context}: PostgREST returned HTTP status ${parsedStatus.status}`
    );
  }
  return { duplicateKey: false };
}

export function createSupabaseOriginAttestationRepository(
  client: SupabaseClient,
  options: { readonly intentStore?: AttestationIntentStore } = {}
): OriginAttestationRepository {
  const rateDb: RateSupabaseClient = scopeSupabaseToRate(client);
  const intentStore = options.intentStore;

  return {
    ...(intentStore
      ? {
          acquireRunLock: intentStore.acquireRunLock
            ? () => intentStore.acquireRunLock!()
            : undefined,
          listOpenIntents: intentStore.listOpenIntents
            ? params => intentStore.listOpenIntents!(params)
            : undefined,
          loadOpenIntent: params => intentStore.loadOpenIntent(params),
          saveOpenIntent: intent => intentStore.saveOpenIntent(intent),
          clearOpenIntent: params => intentStore.clearOpenIntent(params),
        }
      : {}),
    async fetchCandidates(options) {
      let categoryId: string | null = null;
      if (options.categorySlug) {
        const catRow = assertPostgrestMaybeSingleResponse(
          await rateDb
            .from('categories')
            .select('id,slug')
            .eq('slug', options.categorySlug)
            .maybeSingle(),
          `Failed to resolve category "${options.categorySlug}"`
        );
        if (!catRow) {
          return [];
        }
        const rawCatId = readPostgrestOwnProp(catRow, 'id');
        if (rawCatId === POSTGREST_OWN_PROP_THREW) {
          throw new Error(
            `Failed to resolve category "${options.categorySlug}": PostgREST response row id getter threw`
          );
        }
        if (typeof rawCatId !== 'string' || !rawCatId.trim()) {
          throw new Error(
            `Failed to resolve category "${options.categorySlug}": PostgREST returned row without valid id`
          );
        }
        categoryId = rawCatId;
      }

      // Paginate master_products so `--limit` > 1000 never silently truncates at PostgREST's 1000-row cap.
      // Do not filter `status = 'published'` at the SQL level when scanning so unpublished products
      // that still hold an active attestation can be revoked cleanly by the planner (unpublished
      // products without an active attestation are skipped as `not_published` in the planner).
      const masters: Array<Record<string, unknown>> = [];
      if (options.limit <= 0) {
        return [];
      }
      if (options.onlySlugs && options.onlySlugs.length > 0) {
        const uniqueSlugs = Array.from(new Set(options.onlySlugs));
        const mastersById = new Map<string, Record<string, unknown>>();
        let pagesScanned = 0;
        for (const slugChunk of chunkArray(uniqueSlugs, DB_IN_CHUNK_SIZE)) {
          let chunkOffset = 0;
          while (true) {
            pagesScanned += 1;
            if (pagesScanned > MAX_DB_PAGES_PER_SCAN) {
              throw new Error(
                `Failed to fetch published master_products (onlySlugs): exceeded max pages (${MAX_DB_PAGES_PER_SCAN})`
              );
            }
            let q = rateDb
              .from('master_products')
              .select('id,slug,entity_type,status,category_id,item_id')
              .order('id', { ascending: true })
              .range(chunkOffset, chunkOffset + DB_PAGE_SIZE - 1);

            if (categoryId) {
              q = q.eq('category_id', categoryId);
            }
            if (options.afterId) {
              q = q.gt('id', options.afterId);
            }
            q = q.in('slug', slugChunk);

            const page = assertPostgrestArrayResponse<Record<string, unknown>>(
              await q,
              'Failed to fetch published master_products'
            );
            if (page.length === 0) break;
            for (const row of page) {
              const id = String(row.id);
              if (!mastersById.has(id)) {
                mastersById.set(id, row);
              }
            }
            chunkOffset += page.length;
            if (page.length < DB_PAGE_SIZE) break;
          }
        }
        const sortedMasters = [...mastersById.values()].sort((a, b) => {
          const idA = String(a.id);
          const idB = String(b.id);
          return idA < idB ? -1 : idA > idB ? 1 : 0;
        });
        masters.push(...sortedMasters.slice(0, options.limit));
      } else {
        let remaining = options.limit;
        let offset = 0;
        let pagesScanned = 0;
        while (remaining > 0) {
          pagesScanned += 1;
          if (pagesScanned > MAX_DB_PAGES_PER_SCAN) {
            throw new Error(
              `Failed to fetch published master_products: exceeded max pages (${MAX_DB_PAGES_PER_SCAN})`
            );
          }
          const pageSize = Math.min(remaining, DB_PAGE_SIZE);
          let q = rateDb
            .from('master_products')
            .select('id,slug,entity_type,status,category_id,item_id')
            .order('id', { ascending: true })
            .range(offset, offset + pageSize - 1);

          if (categoryId) {
            q = q.eq('category_id', categoryId);
          }
          if (options.afterId) {
            q = q.gt('id', options.afterId);
          }

          const page = assertPostgrestArrayResponse<Record<string, unknown>>(
            await q,
            'Failed to fetch published master_products'
          );
          if (page.length === 0) break;
          for (const row of page) {
            masters.push(row);
          }
          offset += page.length;
          remaining -= page.length;
          if (page.length < pageSize) break;
        }
      }

      if (masters.length === 0) {
        return [];
      }

      const masterIds = masters.map(m => String(m.id));
      const masterIdsByItemId = new Map<string, string[]>();
      for (const m of masters) {
        if (typeof m.item_id === 'string' && m.item_id.trim()) {
          const itemId = m.item_id.trim();
          const list = masterIdsByItemId.get(itemId) ?? [];
          list.push(String(m.id));
          masterIdsByItemId.set(itemId, list);
        }
      }
      const profilesByMaster = new Map<string, ProductOriginProfileInput>();
      const identifiersByMaster = new Map<string, ProductIdentifierInput[]>();
      const certsByMaster = new Map<string, ProductCertificationInput[]>();
      const seenCertRowIdsByMaster = new Map<string, Set<string>>();
      const activeAttestByMaster = new Map<string, ExistingActiveAttestation>();
      const latestUidByMaster = new Map<string, Hex32>();

      const pushCertRowForMaster = (mid: string, row: Record<string, unknown>): void => {
        const rowId = typeof row.id === 'string' ? row.id : '';
        if (rowId) {
          let seen = seenCertRowIdsByMaster.get(mid);
          if (!seen) {
            seen = new Set<string>();
            seenCertRowIdsByMaster.set(mid, seen);
          }
          if (seen.has(rowId)) return;
          seen.add(rowId);
        }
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
      };

      for (const idChunk of chunkArray(masterIds, DB_IN_CHUNK_SIZE)) {
        const [profilesRows, identifierRows, certRows, attestRows] = await Promise.all([
          fetchAllPages<Record<string, unknown>>(
            'product_origin_profiles',
            (from, to) =>
              rateDb
                .from('product_origin_profiles')
                .select('master_product_id,country_of_origin,origin_status,provenance,verified_at')
                .in('master_product_id', idChunk)
                .order('master_product_id', { ascending: true })
                .range(from, to),
            DB_PAGE_SIZE
          ),
          fetchAllPages<Record<string, unknown>>(
            'product_identifiers',
            (from, to) =>
              rateDb
                .from('product_identifiers')
                .select(
                  'id,master_product_id,identifier_type,identifier_value,normalized_value,provenance,country_of_origin,verified_at'
                )
                .in('master_product_id', idChunk)
                .order('id', { ascending: true })
                .range(from, to),
            DB_PAGE_SIZE
          ),
          fetchAllPages<Record<string, unknown>>(
            'product_certifications',
            (from, to) =>
              rateDb
                .from('product_certifications')
                .select(
                  'id,master_product_id,item_id,cert_type,cert_number,issuing_authority,verification_status,provenance,holder_name,issued_at,expires_at,official_lookup_url'
                )
                .in('master_product_id', idChunk)
                .order('id', { ascending: true })
                .range(from, to),
            DB_PAGE_SIZE
          ),
          fetchAllPages<Record<string, unknown>>(
            'product_attestations',
            (from, to) =>
              rateDb
                .from('product_attestations')
                .select(
                  'id,master_product_id,chain_id,schema_uid,attestation_uid,evidence_bundle_hash,canonical_jcs_bytes,status,expires_at,created_at'
                )
                .in('master_product_id', idChunk)
                .eq('chain_id', options.chainId)
                .order('created_at', { ascending: false })
                .order('id', { ascending: false })
                .range(from, to),
            DB_PAGE_SIZE
          ),
        ]);

        for (const row of profilesRows) {
          const mid = String(row.master_product_id);
          profilesByMaster.set(mid, {
            countryOfOrigin:
              typeof row.country_of_origin === 'string' ? row.country_of_origin : null,
            originStatus: String(row.origin_status ?? 'unknown'),
            provenance: String(row.provenance ?? 'open_catalog'),
            verifiedAt: typeof row.verified_at === 'string' ? row.verified_at : null,
          });
        }

        for (const row of identifierRows) {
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

        for (const row of certRows) {
          if (typeof row.master_product_id !== 'string') continue;
          pushCertRowForMaster(row.master_product_id, row);
        }

        for (const row of attestRows) {
          const mid = String(row.master_product_id);
          const uid = normalizeHex32(row.attestation_uid);
          if (uid && !latestUidByMaster.has(mid)) {
            latestUidByMaster.set(mid, uid);
          }
          if (String(row.status) !== 'active' || activeAttestByMaster.has(mid)) continue;
          const schemaUid = normalizeHex32(row.schema_uid);
          const bundleHash = normalizeHex32(row.evidence_bundle_hash);
          if (!uid || !schemaUid || !bundleHash) continue;
          activeAttestByMaster.set(mid, {
            id: String(row.id),
            attestationUid: uid,
            chainId: Number(row.chain_id) as DosChainId,
            schemaUid,
            evidenceBundleHash: bundleHash,
            canonicalJcsBytes:
              typeof row.canonical_jcs_bytes === 'string' ? row.canonical_jcs_bytes : null,
            status: String(row.status),
            expiresAt: typeof row.expires_at === 'string' ? row.expires_at : null,
          });
        }
      }

      // Also fetch item_id-anchored certifications so item-level revocations veto
      // stale master-level active rows (matching web read path).
      const uniqueItemIds = [...masterIdsByItemId.keys()];
      for (const itemChunk of chunkArray(uniqueItemIds, DB_IN_CHUNK_SIZE)) {
        const itemCertRows = await fetchAllPages<Record<string, unknown>>(
          'product_certifications_by_item',
          (from, to) =>
            rateDb
              .from('product_certifications')
              .select(
                'id,master_product_id,item_id,cert_type,cert_number,issuing_authority,verification_status,provenance,holder_name,issued_at,expires_at,official_lookup_url'
              )
              .in('item_id', itemChunk)
              .order('id', { ascending: true })
              .range(from, to),
          DB_PAGE_SIZE
        );
        for (const row of itemCertRows) {
          if (typeof row.item_id !== 'string') continue;
          const linkedMasters = masterIdsByItemId.get(row.item_id);
          if (!linkedMasters) continue;
          for (const mid of linkedMasters) {
            // Only fan out item-level rows (`master_product_id IS NULL`) across sibling
            // variants; never leak one variant's master-anchored certificate to its sibling.
            if (row.master_product_id != null && String(row.master_product_id) !== mid) {
              continue;
            }
            pushCertRowForMaster(mid, row);
          }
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
          latestAttestationUid: latestUidByMaster.get(mid) ?? null,
        };
      });
    },

    async insertAttestation(row) {
      const data = assertPostgrestSingleResponse(
        await rateDb.from('product_attestations').insert(row).select('id').single(),
        'Failed to insert product_attestations row'
      );
      const id = readPostgrestOwnProp(data, 'id');
      if (id === POSTGREST_OWN_PROP_THREW) {
        throw new Error(
          'Failed to insert product_attestations row: PostgREST response id getter threw'
        );
      }
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error(
          'Failed to insert product_attestations row: PostgREST returned missing or invalid id'
        );
      }
      return { id };
    },

    async markAttestationSuperseded(params) {
      // Filter `.eq('status', 'active')` so retries or recovery against an already
      // terminal (`superseded` / `regulatory_revoked`) row are idempotent and never
      // trip `trg_product_attestations_guard` on `revoked_at` / terminal status.
      assertPostgrestMutationResponse(
        await rateDb
          .from('product_attestations')
          .update({
            status: 'superseded',
            revocation_reason: 'superseded',
            revoked_at: params.revokedAt,
            superseded_by_uid: params.supersededByUid,
          })
          .eq('id', params.attestationId)
          .eq('status', 'active'),
        `Failed to mark attestation ${params.attestationId} superseded`
      );
    },

    async markAttestationRegulatoryRevoked(params) {
      assertPostgrestMutationResponse(
        await rateDb
          .from('product_attestations')
          .update({
            status: 'regulatory_revoked',
            revocation_reason: 'regulatory_revoked',
            revoked_at: params.revokedAt,
            superseded_by_uid: null,
          })
          .eq('id', params.attestationId)
          .eq('status', 'active'),
        `Failed to mark attestation ${params.attestationId} regulatory_revoked`
      );
    },

    async enqueueRevocationOutbox(params) {
      // Idempotency check: skip if a pending, processing, or completed job already
      // exists for this attestation (the partial unique index only guards in-flight rows).
      const existingJob = assertPostgrestMaybeSingleResponse(
        await rateDb
          .from('product_attestation_revocation_outbox')
          .select('id')
          .eq('attestation_id', params.attestationId)
          .in('status', ['pending', 'processing', 'completed'])
          .limit(1)
          .maybeSingle(),
        `Failed to check existing revocation outbox for ${params.attestationUid}`
      );
      if (existingJob !== null) {
        const existingId = readPostgrestOwnProp(existingJob, 'id');
        if (existingId === POSTGREST_OWN_PROP_THREW) {
          throw new Error(
            `Failed to check existing revocation outbox for ${params.attestationUid}: PostgREST response row id getter threw`
          );
        }
        if (typeof existingId !== 'string' || !existingId.trim()) {
          throw new Error(
            `Failed to check existing revocation outbox for ${params.attestationUid}: PostgREST returned row without valid id`
          );
        }
        return;
      }

      assertPostgrestMutationResponse(
        await rateDb.from('product_attestation_revocation_outbox').insert({
          attestation_id: params.attestationId,
          chain_id: params.chainId,
          schema_uid: params.schemaUid,
          attestation_uid: params.attestationUid,
          revocation_reason: params.revocationReason,
          evidence_hash: params.evidenceHash,
          status: 'pending',
        }),
        `Failed to enqueue revocation outbox for ${params.attestationUid}`,
        { allowDuplicateKey: true }
      );
    },

    async planSupersedeReconciliation(params) {
      let duplicateActiveCount = 0;
      let missingOutboxCount = 0;

      const activeRows = await fetchAllPages<Record<string, unknown>>(
        'plan_reconcile_active_attestations',
        (from, to) =>
          rateDb
            .from('product_attestations')
            .select('id,master_product_id,schema_uid,attestation_uid,created_at')
            .eq('chain_id', params.chainId)
            .eq('status', 'active')
            .order('created_at', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to),
        DB_PAGE_SIZE
      );

      const seenMasterSchema = new Set<string>();
      for (const row of activeRows) {
        const schemaUid = normalizeHex32(row.schema_uid);
        if (!schemaUid) continue;
        const key = `${String(row.master_product_id)}:${schemaUid}`;
        if (seenMasterSchema.has(key)) {
          duplicateActiveCount += 1;
        } else {
          seenMasterSchema.add(key);
        }
      }

      const revokedRows = await fetchAllPages<Record<string, unknown>>(
        'plan_reconcile_revoked_attestations',
        (from, to) =>
          rateDb
            .from('product_attestations')
            .select('id')
            .eq('chain_id', params.chainId)
            .in('status', ['superseded', 'regulatory_revoked'])
            .order('id', { ascending: true })
            .range(from, to),
        DB_PAGE_SIZE
      );

      if (revokedRows.length > 0) {
        // Count only active/completed outbox jobs so terminally `failed` jobs
        // (e.g. after a long DOSAttester pause) can be requeued by --reconcile.
        const outboxRows = await fetchAllPages<Record<string, unknown>>(
          'plan_reconcile_outbox_existing',
          (from, to) =>
            rateDb
              .from('product_attestation_revocation_outbox')
              .select('attestation_id')
              .eq('chain_id', params.chainId)
              .in('status', ['pending', 'processing', 'completed'])
              .order('id', { ascending: true })
              .range(from, to),
          DB_PAGE_SIZE
        );
        const existingOutboxIds = new Set(outboxRows.map(r => String(r.attestation_id)));
        for (const row of revokedRows) {
          if (!existingOutboxIds.has(String(row.id))) {
            missingOutboxCount += 1;
          }
        }
      }

      // Each duplicate active row that reconcile supersedes will also require a new outbox row.
      return {
        duplicateActiveCount,
        missingOutboxCount: missingOutboxCount + duplicateActiveCount,
      };
    },

    async reconcileSupersedeArtifacts(params) {
      let duplicateActiveSuperseded = 0;
      let missingOutboxEnqueued = 0;

      // 1. Heal duplicate `active` rows per master_product_id on the same chain & schema.
      const activeRows = await fetchAllPages<Record<string, unknown>>(
        'reconcile_active_attestations',
        (from, to) =>
          rateDb
            .from('product_attestations')
            .select(
              'id,master_product_id,chain_id,schema_uid,attestation_uid,evidence_bundle_hash,created_at'
            )
            .eq('chain_id', params.chainId)
            .eq('status', 'active')
            .order('created_at', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to),
        DB_PAGE_SIZE
      );

      const newestByMasterSchema = new Map<
        string,
        { readonly uid: Hex32; readonly evidenceHash: Hex32 }
      >();
      for (const row of activeRows) {
        const uid = normalizeHex32(row.attestation_uid);
        const schemaUid = normalizeHex32(row.schema_uid);
        const evidenceHash = normalizeHex32(row.evidence_bundle_hash);
        if (!uid || !schemaUid || !evidenceHash) continue;
        const key = `${String(row.master_product_id)}:${schemaUid}`;
        const newest = newestByMasterSchema.get(key);
        if (!newest) {
          newestByMasterSchema.set(key, { uid, evidenceHash });
          continue;
        }
        assertPostgrestMutationResponse(
          await rateDb
            .from('product_attestations')
            .update({
              status: 'superseded',
              revocation_reason: 'superseded',
              revoked_at: params.nowIso,
              superseded_by_uid: newest.uid,
            })
            .eq('id', String(row.id))
            .eq('status', 'active'),
          `Reconcile failed marking duplicate active row ${String(row.id)} superseded`
        );
        duplicateActiveSuperseded += 1;
      }

      // 2. Heal any `superseded` or `regulatory_revoked` rows that lack an outbox revocation job.
      const revokedRows = await fetchAllPages<Record<string, unknown>>(
        'reconcile_revoked_attestations',
        (from, to) =>
          rateDb
            .from('product_attestations')
            .select('id,chain_id,schema_uid,attestation_uid,evidence_bundle_hash,status')
            .eq('chain_id', params.chainId)
            .in('status', ['superseded', 'regulatory_revoked'])
            .order('id', { ascending: true })
            .range(from, to),
        DB_PAGE_SIZE
      );

      if (revokedRows.length > 0) {
        // Count only active/completed outbox jobs so terminally `failed` jobs
        // can be requeued cleanly alongside historical failed rows.
        const outboxRows = await fetchAllPages<Record<string, unknown>>(
          'reconcile_outbox_existing',
          (from, to) =>
            rateDb
              .from('product_attestation_revocation_outbox')
              .select('attestation_id')
              .eq('chain_id', params.chainId)
              .in('status', ['pending', 'processing', 'completed'])
              .order('id', { ascending: true })
              .range(from, to),
          DB_PAGE_SIZE
        );
        const existingOutboxIds = new Set(outboxRows.map(r => String(r.attestation_id)));

        for (const row of revokedRows) {
          const id = String(row.id);
          if (existingOutboxIds.has(id)) continue;
          const schemaUid = normalizeHex32(row.schema_uid);
          const attestationUid = normalizeHex32(row.attestation_uid);
          const evidenceHash = normalizeHex32(row.evidence_bundle_hash);
          if (!schemaUid || !attestationUid) continue;
          const reason = row.status === 'regulatory_revoked' ? 'regulatory_revoked' : 'superseded';

          const { duplicateKey } = assertPostgrestMutationResponse(
            await rateDb.from('product_attestation_revocation_outbox').insert({
              attestation_id: id,
              chain_id: params.chainId,
              schema_uid: schemaUid,
              attestation_uid: attestationUid,
              revocation_reason: reason,
              evidence_hash: reason === 'regulatory_revoked' ? null : evidenceHash,
              status: 'pending',
            }),
            `Reconcile failed enqueuing outbox for ${attestationUid}`,
            { allowDuplicateKey: true }
          );
          if (!duplicateKey) {
            missingOutboxEnqueued += 1;
          }
        }
      }

      return { duplicateActiveSuperseded, missingOutboxEnqueued };
    },

    async fetchPendingRevocations(options) {
      if (options.limit <= 0) {
        return [];
      }
      const rows: Array<Record<string, unknown>> = [];
      let remaining = options.limit;
      let offset = 0;
      let pagesScanned = 0;
      const staleIso = options.staleProcessingBeforeIso ?? options.nowIso;

      while (remaining > 0) {
        pagesScanned += 1;
        if (pagesScanned > MAX_DB_PAGES_PER_SCAN) {
          throw new Error(
            `Failed to fetch pending revocation outbox jobs: exceeded max pages (${MAX_DB_PAGES_PER_SCAN})`
          );
        }
        const pageSize = Math.min(remaining, DB_PAGE_SIZE);
        const page = assertPostgrestArrayResponse<Record<string, unknown>>(
          await rateDb
            .from('product_attestation_revocation_outbox')
            .select(
              'id,attestation_id,chain_id,schema_uid,attestation_uid,revocation_reason,evidence_hash,status,attempt_count,next_attempt_at,last_error'
            )
            .eq('chain_id', options.chainId)
            .or(
              `and(status.eq.pending,next_attempt_at.lte.${options.nowIso}),and(status.eq.processing,updated_at.lte.${staleIso})`
            )
            .order('next_attempt_at', { ascending: true })
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(offset, offset + pageSize - 1),
          'Failed to fetch pending revocation outbox jobs'
        );
        if (page.length === 0) break;
        for (const row of page) {
          rows.push(row);
        }
        offset += page.length;
        remaining -= page.length;
        if (page.length < pageSize) break;
      }

      const jobs: RevocationOutboxJob[] = [];
      for (const row of rows) {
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
          status: row.status === 'processing' ? 'processing' : 'pending',
          attemptCount: Number(row.attempt_count ?? 0),
          nextAttemptAt: String(row.next_attempt_at),
          lastError: typeof row.last_error === 'string' ? row.last_error : null,
        });
      }
      return jobs;
    },

    async claimPendingRevocation(params) {
      let q = rateDb
        .from('product_attestation_revocation_outbox')
        .update({ status: 'processing' })
        .eq('id', params.id)
        .eq('status', params.expectedStatus)
        .eq('attempt_count', params.expectedAttemptCount);

      if (params.expectedStatus === 'pending') {
        q = q.lte('next_attempt_at', params.nowIso);
      } else {
        q = q.lte('updated_at', params.staleProcessingBeforeIso);
      }

      const claimedRow = assertPostgrestMaybeSingleResponse(
        await q.select('id').maybeSingle(),
        `Failed to claim revocation outbox ${params.id}`
      );
      if (claimedRow === null) {
        return false;
      }
      const claimedId = readPostgrestOwnProp(claimedRow, 'id');
      if (claimedId === POSTGREST_OWN_PROP_THREW) {
        throw new Error(
          `Failed to claim revocation outbox ${params.id}: PostgREST response row id getter threw`
        );
      }
      if (typeof claimedId !== 'string' || !claimedId.trim()) {
        throw new Error(
          `Failed to claim revocation outbox ${params.id}: PostgREST returned row without valid id`
        );
      }
      return true;
    },

    async markRevocationCompleted(params) {
      assertPostgrestMutationResponse(
        await rateDb
          .from('product_attestation_revocation_outbox')
          .update({
            status: 'completed',
            revocation_tx_hash: params.revocationTxHash,
            processed_at: params.processedAt,
            attempt_count: params.attemptCount,
            last_error: null,
          })
          .eq('id', params.id),
        `Failed to mark revocation outbox ${params.id} completed`
      );
    },

    async recordRevocationFailure(params) {
      assertPostgrestMutationResponse(
        await rateDb
          .from('product_attestation_revocation_outbox')
          .update({
            status: params.status,
            attempt_count: params.attemptCount,
            next_attempt_at: params.nextAttemptAt,
            last_error: params.lastError,
          })
          .eq('id', params.id),
        `Failed to record failure on revocation outbox ${params.id}`
      );
    },
  };
}

async function createDefaultSupabaseRepository(options: {
  readonly apply: boolean;
  readonly intentStorePath?: string | null;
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
  const intentStore = options.intentStorePath
    ? createFileAttestationIntentStore(options.intentStorePath)
    : undefined;
  return createSupabaseOriginAttestationRepository(client, { intentStore });
}

function cancelRelayerResponseBody(
  response: { body?: { cancel?: () => unknown } | null } | null | undefined
): void {
  try {
    const result = response?.body?.cancel?.();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Ignore body stream cancellation failures on unread relayer responses.
  }
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function createRelayerAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

async function readRelayerJsonBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  action: 'attest' | 'revoke' | 'lookup'
): Promise<unknown> {
  if (signal.aborted) {
    cancelRelayerResponseBody(response);
    throw createRelayerAbortError(signal);
  }
  if (response.headers && typeof response.headers.get === 'function') {
    const rawContentLength = response.headers.get('content-length');
    if (rawContentLength !== null && /^\s*\d+\s*$/.test(rawContentLength)) {
      const declaredBytes = Number(rawContentLength.trim());
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        cancelRelayerResponseBody(response);
        throw new Error(
          `DOS Chain relayer response exceeds maximum allowed size (${maxBytes} bytes) on ${action}`
        );
      }
    }
  }

  const stream = response.body as { getReader?: () => ReadableStreamDefaultReader<unknown> } | null;
  let rawText: string;
  if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    if (!reader || typeof reader.read !== 'function') {
      try {
        if (reader && typeof reader.cancel === 'function') {
          void Promise.resolve(reader.cancel()).catch(() => {});
        }
      } catch {
        // Ignore stream cancel errors during cleanup.
      }
      try {
        if (reader && typeof reader.releaseLock === 'function') {
          reader.releaseLock();
        }
      } catch {
        // Ignore lock release errors on malformed readers.
      }
      cancelRelayerResponseBody(response);
      throw new Error(`DOS Chain relayer returned unreadable response body on ${action}`);
    }
    let readerCancelled = false;
    let usedReaderCancel = false;
    const cancelReaderBestEffort = (reason?: unknown): void => {
      if (readerCancelled) return;
      readerCancelled = true;
      try {
        if (typeof reader.cancel === 'function') {
          const cancelResult = reader.cancel(reason);
          usedReaderCancel = true;
          void Promise.resolve(cancelResult).catch(() => {});
        }
      } catch {
        // Ignore stream cancel errors during cleanup.
      }
    };
    let onAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        const err = createRelayerAbortError(signal);
        reject(err);
        cancelReaderBestEffort(err);
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    void abortPromise.catch(() => {});

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let exceededLimit = false;
    let malformedStep = false;
    let caughtError = false;
    try {
      while (true) {
        const readPromise = Promise.resolve(reader.read());
        void readPromise.catch(() => {});
        const step = await Promise.race([readPromise, abortPromise]);
        if (signal.aborted) {
          throw createRelayerAbortError(signal);
        }
        if (typeof step !== 'object' || step === null || Array.isArray(step)) {
          malformedStep = true;
          const malformedErr = new Error(
            `DOS Chain relayer stream returned malformed chunk step on ${action}`
          );
          cancelReaderBestEffort(malformedErr);
          throw malformedErr;
        }
        if (step.done) break;
        const rawChunk = step.value;
        const chunk =
          rawChunk instanceof Uint8Array
            ? rawChunk
            : ArrayBuffer.isView(rawChunk)
              ? new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)
              : rawChunk instanceof ArrayBuffer
                ? new Uint8Array(rawChunk)
                : typeof rawChunk === 'string'
                  ? utf8Encoder.encode(rawChunk)
                  : new Uint8Array(0);
        if (chunk.byteLength === 0) continue;
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          exceededLimit = true;
          break;
        }
        chunks.push(chunk);
      }

      if (exceededLimit) {
        const limitErr = new Error(
          `DOS Chain relayer response exceeds maximum allowed size (${maxBytes} bytes) on ${action}`
        );
        cancelReaderBestEffort(limitErr);
        throw limitErr;
      }
    } catch (err) {
      caughtError = true;
      cancelReaderBestEffort(err);
      if (
        signal.aborted &&
        !(err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
      ) {
        throw createRelayerAbortError(signal);
      }
      throw err;
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      try {
        if (typeof reader.releaseLock === 'function') {
          reader.releaseLock();
        }
      } catch {
        // Ignore if reader lock was already released.
      }
      if ((exceededLimit || malformedStep || caughtError) && !usedReaderCancel) {
        cancelRelayerResponseBody(response);
      }
    }
    if (totalBytes === 0) {
      rawText = '';
    } else if (chunks.length === 1) {
      rawText = new TextDecoder('utf-8', { fatal: false }).decode(chunks[0]);
    } else {
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      rawText = new TextDecoder('utf-8', { fatal: false }).decode(combined);
    }
  } else if (typeof response.text === 'function') {
    let bodyReleased = false;
    const releaseOnce = (): void => {
      if (bodyReleased) return;
      bodyReleased = true;
      cancelRelayerResponseBody(response);
    };
    let onAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        releaseOnce();
        reject(createRelayerAbortError(signal));
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    void abortPromise.catch(() => {});
    try {
      const textPromise = Promise.resolve(response.text());
      void textPromise.catch(() => {});
      rawText = await Promise.race([textPromise, abortPromise]);
      if (signal.aborted) {
        throw createRelayerAbortError(signal);
      }
      if (typeof rawText !== 'string') {
        throw new SyntaxError(
          `DOS Chain relayer returned invalid JSON on ${action}: response text() must return a string`
        );
      }
      if (utf8Encoder.encode(rawText).byteLength > maxBytes) {
        throw new Error(
          `DOS Chain relayer response exceeds maximum allowed size (${maxBytes} bytes) on ${action}`
        );
      }
    } catch (err) {
      if (
        signal.aborted &&
        !(err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
      ) {
        throw createRelayerAbortError(signal);
      }
      throw err;
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      releaseOnce();
    }
  } else if (typeof response.json === 'function') {
    let bodyReleased = false;
    const releaseOnce = (): void => {
      if (bodyReleased) return;
      bodyReleased = true;
      cancelRelayerResponseBody(response);
    };
    let onAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        releaseOnce();
        reject(createRelayerAbortError(signal));
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    void abortPromise.catch(() => {});
    try {
      const jsonPromise = Promise.resolve(response.json());
      void jsonPromise.catch(() => {});
      const parsed = await Promise.race([jsonPromise, abortPromise]);
      if (signal.aborted) {
        throw createRelayerAbortError(signal);
      }
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(parsed);
      } catch (err) {
        throw new SyntaxError(
          `DOS Chain relayer returned invalid JSON on ${action}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (typeof serialized !== 'string') {
        throw new SyntaxError(
          `DOS Chain relayer returned invalid JSON on ${action}: JSON payload could not be serialized`
        );
      }
      if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
        throw new Error(
          `DOS Chain relayer response exceeds maximum allowed size (${maxBytes} bytes) on ${action}`
        );
      }
      return parsed;
    } catch (err) {
      if (
        signal.aborted &&
        !(err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
      ) {
        throw createRelayerAbortError(signal);
      }
      throw err;
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      releaseOnce();
    }
  } else {
    cancelRelayerResponseBody(response);
    throw new Error(`DOS Chain relayer returned unreadable response body on ${action}`);
  }

  try {
    return JSON.parse(rawText) as unknown;
  } catch (err) {
    throw new Error(
      `DOS Chain relayer returned invalid JSON on ${action}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Default DOS.Me relayer transport factory. Keeps signing keys strictly in
 * DOS.Me (never in Rate): authenticates to `DOS_CHAIN_RELAYER_URL` with a
 * scoped bearer credential (`DOS_CHAIN_RELAYER_TOKEN`) read from env ONLY when
 * `apply === true`, and never logs or serializes the token.
 */
export async function createDefaultChainTransport(options: {
  readonly chain: DosChainNetworkName;
  readonly apply: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}): Promise<DosChainAttestationTransport> {
  if (!options.apply) {
    throw new Error('Chain transport must never be instantiated during dry-run');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_RELAYER_TIMEOUT_MS;
  const maxResponseBytes =
    typeof options.maxResponseBytes === 'number' &&
    Number.isFinite(options.maxResponseBytes) &&
    options.maxResponseBytes > 0
      ? Math.round(options.maxResponseBytes)
      : MAX_RELAYER_RESPONSE_BYTES;

  const relayerToken = process.env.DOS_CHAIN_RELAYER_TOKEN?.trim() ?? '';
  if (relayerToken.length < 16 || CONTROL_CHAR_RE.test(relayerToken)) {
    throw new Error(
      'Missing or invalid DOS_CHAIN_RELAYER_TOKEN environment variable (required only for --apply)'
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
  if (parsedRelayer.protocol !== 'https:' || parsedRelayer.username || parsedRelayer.password) {
    throw new Error('DOS_CHAIN_RELAYER_URL must use https:// without embedded credentials');
  }

  const submitRelayerRequest = async <T>(
    action: 'attest' | 'revoke',
    idempotencyKey: Hex32,
    body: Record<string, unknown>
  ): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(parsedRelayer.toString(), {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${relayerToken}`,
          'x-dos-chain-action': action,
          'idempotency-key': idempotencyKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        cancelRelayerResponseBody(response);
        throw new Error(`DOS Chain relayer HTTP ${response.status} on ${action}`);
      }
      const parsed = await readRelayerJsonBounded(
        response,
        maxResponseBytes,
        controller.signal,
        action
      );
      if (!isPlainJsonObject(parsed)) {
        throw new Error(`DOS Chain relayer returned non-object JSON response on ${action}`);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async attest(request) {
      return submitRelayerRequest<EasAttestTxReceipt>('attest', request.idempotencyKey, {
        chainId: request.chainId,
        to: request.contractAddress,
        schemaUid: request.schemaUid,
        calldata: request.calldata,
        idempotencyKey: request.idempotencyKey,
      });
    },
    async revoke(request) {
      return submitRelayerRequest<EasRevokeTxReceipt>('revoke', request.idempotencyKey, {
        chainId: request.chainId,
        to: request.contractAddress,
        schemaUid: request.schemaUid,
        attestationUid: request.attestationUid,
        calldata: request.calldata,
        idempotencyKey: request.idempotencyKey,
      });
    },
    async lookupAttestationByIdempotencyKey(params) {
      const lookupUrl = new URL(parsedRelayer.toString());
      lookupUrl.searchParams.set('chainId', String(params.chainId));
      lookupUrl.searchParams.set('idempotencyKey', params.idempotencyKey);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(lookupUrl.toString(), {
          method: 'GET',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${relayerToken}`,
            'x-dos-chain-action': 'lookup',
          },
          signal: controller.signal,
        });
        if (!response.ok) {
          cancelRelayerResponseBody(response);
          throw new Error(
            `DOS Chain relayer HTTP ${response.status} on lookup (refusing to clear intent without explicit key-bound not_found)`
          );
        }
        const body = await readRelayerJsonBounded(
          response,
          maxResponseBytes,
          controller.signal,
          'lookup'
        );
        if (
          !isPlainJsonObject(body) ||
          !Object.hasOwn(body, 'idempotencyKey') ||
          typeof body.idempotencyKey !== 'string' ||
          body.idempotencyKey.toLowerCase() !== params.idempotencyKey.toLowerCase()
        ) {
          throw new Error('DOS Chain relayer lookup response missing matching idempotencyKey');
        }
        if (body.status === 'not_found') {
          return null;
        }
        if (body.status === 'confirmed') {
          return {
            attestationUid: body.attestationUid as Hex32,
            txHash: body.txHash as Hex32,
            ...(typeof body.certBundleHash === 'string'
              ? { certBundleHash: body.certBundleHash as Hex32 }
              : {}),
          };
        }
        throw new Error(
          `DOS Chain relayer lookup returned non-terminal status "${String(body.status)}" (keeping intent open)`
        );
      } finally {
        clearTimeout(timer);
      }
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
  let afterId: string | null = null;
  let categorySlug: string | null = null;
  let drainRevocations = false;
  let reconcile = false;
  let dosOrgId: string | null = null;
  let schemaUid: Hex32 | null = null;
  let intentStorePath: string | null = null;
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
    if (arg === '--reconcile') {
      if (seen.has('--reconcile')) return { ok: false, error: '--reconcile must not be repeated' };
      seen.add('--reconcile');
      reconcile = true;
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
    if (arg === '--after-id' || arg.startsWith('--after-id=')) {
      if (seen.has('--after-id')) return { ok: false, error: '--after-id must not be repeated' };
      const parsed = readFlagValue(arg, '--after-id', i);
      if (!parsed.ok) return parsed;
      const normalized = normalizeOptionalUuid(parsed.value);
      if (!normalized) {
        return { ok: false, error: '--after-id must be a valid UUID' };
      }
      seen.add('--after-id');
      afterId = normalized;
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
    if (arg === '--intent-store' || arg.startsWith('--intent-store=')) {
      if (seen.has('--intent-store')) {
        return { ok: false, error: '--intent-store must not be repeated' };
      }
      const parsed = readFlagValue(arg, '--intent-store', i);
      if (!parsed.ok) return parsed;
      seen.add('--intent-store');
      intentStorePath = parsed.value;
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
    if (
      drainRevocations &&
      (onlySlugs.length > 0 || categorySlug !== null || afterId !== null || reconcile)
    ) {
      return {
        ok: false,
        error:
          '--drain-revocations cannot be combined with --only, --category, --after-id, or --reconcile',
      };
    }
    if (reconcile && intentStorePath === null) {
      return {
        ok: false,
        error:
          '--reconcile requires an explicit persistent --intent-store <path> (including dry-run previews) so open intents on disk are never silently omitted',
      };
    }
    if (apply && !drainRevocations && intentStorePath === null) {
      return {
        ok: false,
        error:
          '--apply requires an explicit persistent --intent-store <path> to prevent duplicate attestations across retries',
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
    afterId,
    categorySlug,
    drainRevocations,
    reconcile,
    dosOrgId,
    schemaUid,
    intentStorePath,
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
  '  --after-id <uuid>          Keyset cursor: scan master_products.id > <uuid>',
  `  --limit <n>                Cap candidates or outbox jobs (1..${MAX_ATTEST_LIMIT}, default ${DEFAULT_ATTEST_LIMIT})`,
  '  --drain-revocations        Process due rate.product_attestation_revocation_outbox jobs',
  '  --reconcile                Plan & heal open intents, duplicate active rows & missing outbox revocations (requires --intent-store)',
  '  --apply                    Execute on-chain transactions & DB writes (default: dry-run)',
  '  --expect <n>               Required with --apply: abort unless planned writes === <n>',
  '  --intent-store <path>      Required with --apply (attest mode) and --reconcile (incl. dry-run): persistent JSON intent store',
  '  --dos-org-id <uuid>        Opaque DOS.Me OrgVerify UUID (or env DOS_CHAIN_ORG_ID)',
  '  --schema-uid <0x64hex>     Override registered EAS schema UID',
  '  --json-out <path>          Write JSON summary report to a file',
  '  --compact                  Emit single-line JSON on stdout',
  '  -h, --help                 Show this help text',
  '',
  'Operational Invariant:',
  '  Single-runner shared --intent-store: run only ONE attest worker at a time',
  '  against a single persistent --intent-store <path>. The local lockfile',
  '  (<path>.lock) serializes same-host processes only; concurrent --apply runs',
  '  on separate hosts or separate store paths are UNSUPPORTED until a DB-backed',
  '  intent/lock table exists.',
  '',
].join('\n');

export async function runOriginAttestCli(
  argv: readonly string[],
  deps: AttestOriginCliDependencies = {}
): Promise<AttestOriginWorkerReport | null> {
  const writeStdout = deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeStderr = deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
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

  // Pre-validate --json-out path BEFORE any on-chain transaction so a directory
  // target never discards confirmed attestation UIDs/tx hashes.
  const resolvedOutPath = parsed.jsonOutPath !== null ? path.resolve(parsed.jsonOutPath) : null;
  if (resolvedOutPath !== null) {
    let existingIsDir = false;
    try {
      existingIsDir = statFile(resolvedOutPath).isDirectory();
    } catch {
      existingIsDir = false;
    }
    if (existingIsDir) {
      throw new Error(`--json-out target is a directory: ${path.basename(resolvedOutPath)}`);
    }
  }

  const repository = await createRepository({
    apply: parsed.apply,
    intentStorePath: parsed.intentStorePath,
  });
  const transport = parsed.apply
    ? await createTransport({ chain: parsed.chain, apply: true })
    : undefined;

  const secretsToRedact = parsed.apply
    ? [env.DOS_CHAIN_RELAYER_TOKEN ?? ''].filter(s => s.length >= 8)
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
        reconcile: parsed.reconcile,
        limit: parsed.limit,
        afterId: parsed.afterId,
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

  // Always emit stdout FIRST so confirmed receipts are preserved even if --json-out disk write fails.
  writeStdout(`${serialized}\n`);

  if (report.workflow === 'attest' && report.warnings.length > 0) {
    for (const warning of report.warnings) {
      writeStderr(`origin:attest warning: ${warning}\n`);
    }
  }

  if (resolvedOutPath !== null) {
    makeDir(path.dirname(resolvedOutPath), { recursive: true });
    writeFile(resolvedOutPath, `${serialized}\n`, 'utf8');
  }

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
  void runOriginAttestCli(process.argv.slice(2))
    .then(report => {
      if (report && report.status === 'partial_failure') {
        process.exitCode = 1;
      }
    })
    .catch((err: unknown) => {
      const secrets = [process.env.DOS_CHAIN_RELAYER_TOKEN ?? ''].filter(s => s.length >= 8);
      const message = sanitizeAttestationErrorMessage(err, secrets);
      process.stderr.write(`origin:attest failed: ${message}\n`);
      process.exitCode = 1;
    });
}
