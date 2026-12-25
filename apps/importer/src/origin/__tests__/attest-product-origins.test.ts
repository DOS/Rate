import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DOS_CHAIN_MAINNET_CONFIG,
  DOS_CHAIN_TESTNET_CONFIG,
  buildOriginAttestationPayload,
  canonicalizeJcs,
  canonicalizeJcsBytes,
  computeCertBundleHash,
  computeSha256Hex,
  keccak256Utf8,
  type Hex32,
} from '@repo/shared-data/origin';
import {
  AttestationExpectMismatchError,
  EAS_ATTEST_SIGNATURE,
  EAS_REVOKE_SIGNATURE,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  computeFunctionSelector,
  createFileAttestationIntentStore,
  createSupabaseOriginAttestationRepository,
  deduplicateAndSortCertifications,
  encodeEasAttestCalldata,
  encodeEasRevokeCalldata,
  encodeOriginAttestationSchemaData,
  isOriginAttestDirectExecution,
  parseOriginAttestCliArgs,
  planProductOriginAttestations,
  runOriginAttestCli,
  runProductOriginAttestations,
  runRevocationOutboxDrain,
  sanitizeAttestationErrorMessage,
  type DosChainAttestationTransport,
  type EasAttestTxRequest,
  type EasRevokeTxRequest,
  type OriginAttestationRepository,
  type PersistedAttestationIntent,
  type ProductAttestationCandidate,
  type ProductAttestationDbInsertRow,
  type RevocationOutboxJob,
  type SupersedeReconciliationPlan,
  type SupersedeReconciliationResult,
} from '../attest-product-origins.js';

const FIXED_NOW_SEC = 1_800_000_000; // 2027-01-15T08:00:00Z
const FIXED_NOW_DATE = new Date(FIXED_NOW_SEC * 1000);
const DOS_ORG_ID = '22222222-2222-4222-8222-222222222222';
const MASTER_ID_1 = '11111111-1111-4111-8111-111111111111';
const MASTER_ID_2 = '33333333-3333-4333-8333-333333333333';
const MASTER_ID_3 = '44444444-4444-4444-8444-444444444444';
const ATTEST_ID_OLD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OUTBOX_ID_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OUTBOX_ID_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const UID_OLD: Hex32 = '0x1010101010101010101010101010101010101010101010101010101010101010';
const UID_NEW_1: Hex32 = '0x2020202020202020202020202020202020202020202020202020202020202020';
const TX_HASH_1: Hex32 = '0x3030303030303030303030303030303030303030303030303030303030303030';
const TX_HASH_REVOKE: Hex32 = '0x4040404040404040404040404040404040404040404040404040404040404040';
const OTHER_SCHEMA_UID: Hex32 =
  '0x9999999999999999999999999999999999999999999999999999999999999999';
const TESTNET_SCHEMA_UID = DOS_CHAIN_TESTNET_CONFIG.registeredSchemaUid!;

function makeValidCandidate(
  overrides: Partial<ProductAttestationCandidate> = {}
): ProductAttestationCandidate {
  return {
    masterProductId: MASTER_ID_1,
    slug: 'iphone-16-pro-max-256gb',
    categorySlug: 'smartphones',
    entityType: 'product',
    status: 'published',
    dosOrgId: DOS_ORG_ID,
    enterpriseTaxId: '0312345678',
    originProfile: {
      countryOfOrigin: 'VN',
      originStatus: 'resolved',
      provenance: 'brand_official',
      verifiedAt: '2027-01-10T00:00:00Z',
    },
    identifiers: [
      {
        identifierType: 'ean13',
        identifierValue: '8934588012112',
        normalizedValue: '8934588012112',
        provenance: 'brand_official',
        countryOfOrigin: 'VN',
      },
    ],
    certifications: [
      {
        certType: 'vn_cr_ict',
        certNumber: 'QCVN-117-2023-BTTTT-001',
        issuingAuthority: 'VNTA / MIC Vietnam',
        verificationStatus: 'authority_matched',
        provenance: 'regulatory_registry',
        holderName: 'Apple Vietnam LLC',
        issuedAt: '2026-06-01',
        expiresAt: '2028-06-01',
        officialLookupUrl: 'https://vnta.gov.vn/lookup/QCVN-117',
      },
    ],
    existingActiveAttestation: null,
    ...overrides,
  };
}

function createMockRepository(
  initial: {
    candidates?: readonly ProductAttestationCandidate[];
    revocations?: readonly RevocationOutboxJob[];
    intentStore?: Map<string, PersistedAttestationIntent> | null;
    planSupersedeReconciliationImpl?: (params: {
      readonly chainId: number;
    }) => Promise<SupersedeReconciliationPlan>;
    reconcileSupersedeArtifactsImpl?: (params: {
      readonly chainId: number;
      readonly nowIso: string;
    }) => Promise<SupersedeReconciliationResult>;
    insertAttestationImpl?: (
      row: ProductAttestationDbInsertRow
    ) => Promise<{ readonly id: string }>;
    claimPendingRevocationImpl?: (params: {
      readonly id: string;
      readonly expectedStatus: 'pending' | 'processing';
      readonly expectedAttemptCount: number;
      readonly nowIso: string;
      readonly staleProcessingBeforeIso: string;
    }) => Promise<boolean>;
    markRevocationCompletedImpl?: (params: {
      readonly id: string;
      readonly revocationTxHash: Hex32;
      readonly processedAt: string;
      readonly attemptCount: number;
    }) => Promise<void>;
    recordRevocationFailureImpl?: (params: {
      readonly id: string;
      readonly status: 'pending' | 'failed';
      readonly attemptCount: number;
      readonly nextAttemptAt: string;
      readonly lastError: string;
    }) => Promise<void>;
  } = {}
) {
  const calls: string[] = [];
  const insertedAttestations: ProductAttestationDbInsertRow[] = [];
  const supersededCalls: Array<{
    attestationId: string;
    supersededByUid: Hex32;
    revokedAt: string;
  }> = [];
  const regulatoryRevokedCalls: Array<{
    attestationId: string;
    revokedAt: string;
  }> = [];
  const resolvedIntentStore =
    initial.intentStore === null
      ? null
      : (initial.intentStore ?? new Map<string, PersistedAttestationIntent>());
  const enqueuedRevocations: Array<{
    attestationId: string;
    chainId: number;
    schemaUid: Hex32;
    attestationUid: Hex32;
    revocationReason: string;
    evidenceHash: Hex32 | null;
  }> = [];
  const completedRevocations: Array<{
    id: string;
    revocationTxHash: Hex32;
    processedAt: string;
    attemptCount: number;
  }> = [];
  const failedRevocations: Array<{
    id: string;
    status: 'pending' | 'failed';
    attemptCount: number;
    nextAttemptAt: string;
    lastError: string;
  }> = [];

  const repository: OriginAttestationRepository = {
    async fetchCandidates() {
      calls.push('fetchCandidates');
      return initial.candidates ?? [];
    },
    ...(resolvedIntentStore
      ? {
          async listOpenIntents(params: { readonly chainId: number; readonly schemaUid: Hex32 }) {
            return [...resolvedIntentStore.values()].filter(
              intent =>
                intent.chainId === params.chainId &&
                intent.schemaUid.toLowerCase() === params.schemaUid.toLowerCase()
            );
          },
          async loadOpenIntent(params: {
            readonly chainId: number;
            readonly schemaUid: Hex32;
            readonly masterProductId: string;
          }) {
            return (
              resolvedIntentStore.get(
                `${params.chainId}:${params.schemaUid}:${params.masterProductId}`
              ) ?? null
            );
          },
          async saveOpenIntent(intent: PersistedAttestationIntent) {
            resolvedIntentStore.set(
              `${intent.chainId}:${intent.schemaUid}:${intent.masterProductId}`,
              intent
            );
          },
          async clearOpenIntent(params: {
            readonly chainId: number;
            readonly schemaUid: Hex32;
            readonly masterProductId: string;
          }) {
            resolvedIntentStore.delete(
              `${params.chainId}:${params.schemaUid}:${params.masterProductId}`
            );
          },
        }
      : {}),
    ...(initial.planSupersedeReconciliationImpl
      ? {
          async planSupersedeReconciliation(params: { readonly chainId: number }) {
            calls.push('planSupersedeReconciliation');
            return initial.planSupersedeReconciliationImpl!(params);
          },
        }
      : {}),
    ...(initial.reconcileSupersedeArtifactsImpl
      ? {
          async reconcileSupersedeArtifacts(params: {
            readonly chainId: number;
            readonly nowIso: string;
          }) {
            calls.push('reconcileSupersedeArtifacts');
            return initial.reconcileSupersedeArtifactsImpl!(params);
          },
        }
      : {}),
    async insertAttestation(row) {
      calls.push(`insertAttestation:${row.attestation_uid}`);
      if (initial.insertAttestationImpl) {
        return initial.insertAttestationImpl(row);
      }
      insertedAttestations.push(row);
      return { id: `inserted-${insertedAttestations.length}` };
    },
    async markAttestationSuperseded(params) {
      calls.push(`markAttestationSuperseded:${params.attestationId}->${params.supersededByUid}`);
      supersededCalls.push(params);
    },
    async markAttestationRegulatoryRevoked(params) {
      calls.push(`markAttestationRegulatoryRevoked:${params.attestationId}`);
      regulatoryRevokedCalls.push(params);
    },
    async enqueueRevocationOutbox(params) {
      calls.push(`enqueueRevocationOutbox:${params.attestationUid}`);
      enqueuedRevocations.push(params);
    },
    async fetchPendingRevocations() {
      calls.push('fetchPendingRevocations');
      return initial.revocations ?? [];
    },
    ...(initial.claimPendingRevocationImpl
      ? {
          async claimPendingRevocation(params: {
            readonly id: string;
            readonly expectedStatus: 'pending' | 'processing';
            readonly expectedAttemptCount: number;
            readonly nowIso: string;
            readonly staleProcessingBeforeIso: string;
          }) {
            calls.push(`claimPendingRevocation:${params.id}`);
            return initial.claimPendingRevocationImpl!(params);
          },
        }
      : {}),
    async markRevocationCompleted(params) {
      calls.push(`markRevocationCompleted:${params.id}`);
      if (initial.markRevocationCompletedImpl) {
        await initial.markRevocationCompletedImpl(params);
        return;
      }
      completedRevocations.push(params);
    },
    async recordRevocationFailure(params) {
      calls.push(`recordRevocationFailure:${params.id}`);
      if (initial.recordRevocationFailureImpl) {
        await initial.recordRevocationFailureImpl(params);
        return;
      }
      failedRevocations.push(params);
    },
  };

  return {
    repository,
    calls,
    insertedAttestations,
    supersededCalls,
    regulatoryRevokedCalls,
    enqueuedRevocations,
    completedRevocations,
    failedRevocations,
  };
}

function createMockTransport(
  options: {
    attestImpl?: (
      req: EasAttestTxRequest
    ) => Promise<{ attestationUid: Hex32; txHash: Hex32; certBundleHash?: Hex32 }>;
    revokeImpl?: (req: EasRevokeTxRequest) => Promise<{ txHash: Hex32 }>;
    lookupImpl?: (params: {
      readonly chainId: number;
      readonly idempotencyKey: Hex32;
    }) => Promise<{ attestationUid: Hex32; txHash: Hex32; certBundleHash?: Hex32 } | null>;
  } = {}
) {
  const attestRequests: EasAttestTxRequest[] = [];
  const revokeRequests: EasRevokeTxRequest[] = [];
  const lookupRequests: Array<{ readonly chainId: number; readonly idempotencyKey: Hex32 }> = [];

  const transport: DosChainAttestationTransport = {
    async attest(req) {
      attestRequests.push(req);
      if (options.attestImpl) return options.attestImpl(req);
      return { attestationUid: UID_NEW_1, txHash: TX_HASH_1 };
    },
    async revoke(req) {
      revokeRequests.push(req);
      if (options.revokeImpl) return options.revokeImpl(req);
      return { txHash: TX_HASH_REVOKE };
    },
    ...(options.lookupImpl
      ? {
          async lookupAttestationByIdempotencyKey(params) {
            lookupRequests.push(params);
            return options.lookupImpl!(params);
          },
        }
      : {}),
  };

  return { transport, attestRequests, revokeRequests, lookupRequests };
}

describe('attest-product-origins (DOS/Rate#4699)', () => {
  describe('Byte-for-byte digest parity & deterministic certification deduplication', () => {
    it('matches @repo/shared-data/origin JCS bytes and evidence_bundle_hash byte-for-byte', () => {
      const candidate = makeValidCandidate();
      const plan = planProductOriginAttestations([candidate], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });

      assert.equal(plan.actions.length, 1);
      const action = plan.actions[0]!;

      const direct = buildOriginAttestationPayload({
        masterProductId: candidate.masterProductId,
        gtin14: '08934588012112',
        originCountry: 'VN',
        dosOrgId: DOS_ORG_ID,
        enterpriseTaxId: '0312345678',
        certifications: [
          {
            certType: 'vn_cr_ict',
            certNumber: 'QCVN-117-2023-BTTTT-001',
            issuingAuthority: 'VNTA / MIC Vietnam',
            verificationStatus: 'authority_matched',
            provenance: 'regulatory_registry',
            holderName: 'Apple Vietnam LLC',
            issuedAt: '2026-06-01',
            expiresAt: '2028-06-01',
            officialLookupUrl: 'https://vnta.gov.vn/lookup/QCVN-117',
          },
        ],
        now: FIXED_NOW_SEC,
      });

      assert.equal(action.built.canonicalJcsJson, direct.canonicalJcsJson);
      assert.deepEqual(action.built.canonicalJcsBytes, direct.canonicalJcsBytes);
      assert.equal(action.built.payload.certBundleHash, direct.payload.certBundleHash);
      assert.equal(
        action.built.payload.certBundleHash,
        computeCertBundleHash(action.built.evidenceBundle)
      );
      assert.equal(
        action.built.payload.certBundleHash,
        computeSha256Hex(canonicalizeJcsBytes(action.built.evidenceBundle))
      );
      assert.equal(action.built.canonicalJcsJson, canonicalizeJcs(action.built.evidenceBundle));
    });

    it('deduplicates certifications preferring higher-trust status and sorts deterministically regardless of DB row order', () => {
      const certAWeak = {
        certType: 'vn_cr_ict',
        certNumber: 'QCVN-117-2023-BTTTT-001',
        issuingAuthority: 'VNTA / MIC Vietnam',
        verificationStatus: 'format_valid',
        provenance: 'open_catalog',
        expiresAt: '2028-06-01',
      };
      const certAStrong = {
        certType: 'vn_cr_ict',
        certNumber: 'QCVN-117-2023-BTTTT-001',
        issuingAuthority: 'VNTA / MIC Vietnam',
        verificationStatus: 'authority_matched',
        provenance: 'regulatory_registry',
        expiresAt: '2028-06-01',
      };
      const certB = {
        certType: 'vn_energy_label',
        certNumber: 'MOIT-2026-8899',
        issuingAuthority: 'MOIT Vietnam',
        verificationStatus: 'brand_attested',
        provenance: 'brand_official',
        expiresAt: '2029-01-01',
      };

      const deduped1 = deduplicateAndSortCertifications([certAWeak, certB, certAStrong]);
      const deduped2 = deduplicateAndSortCertifications([certAStrong, certAWeak, certB]);

      assert.equal(deduped1.length, 2);
      assert.equal(deduped1[0]?.certType, 'vn_cr_ict');
      assert.equal(deduped1[0]?.verificationStatus, 'authority_matched');
      assert.equal(deduped1[1]?.certType, 'vn_energy_label');
      assert.deepEqual(deduped1, deduped2);

      const plan1 = planProductOriginAttestations(
        [makeValidCandidate({ certifications: [certAWeak, certB, certAStrong] })],
        { chain: 'testnet', now: FIXED_NOW_SEC }
      );
      const plan2 = planProductOriginAttestations(
        [makeValidCandidate({ certifications: [certB, certAStrong, certAWeak] })],
        { chain: 'testnet', now: FIXED_NOW_SEC }
      );

      assert.equal(plan1.actions[0]!.built.payload.activeCertCount, 2);
      assert.equal(plan1.actions[0]!.built.payload.verifierTier, 3);
      assert.equal(
        plan1.actions[0]!.built.payload.certBundleHash,
        plan2.actions[0]!.built.payload.certBundleHash
      );
      assert.equal(
        plan1.actions[0]!.built.canonicalJcsJson,
        plan2.actions[0]!.built.canonicalJcsJson
      );
    });

    it('revoked certification vetoes a stale authority_matched duplicate even when issuingAuthority spelling differs', () => {
      const staleActive = {
        certType: 'vn_cr_ict',
        certNumber: 'QCVN-117-2023-BTTTT-001',
        issuingAuthority: 'VNTA / MIC Vietnam',
        verificationStatus: 'authority_matched',
        provenance: 'regulatory_registry',
        expiresAt: '2028-06-01',
      };
      const revokedCopy = {
        ...staleActive,
        issuingAuthority: 'Ministry of Information and Communications',
        verificationStatus: 'revoked',
      };

      const deduped = deduplicateAndSortCertifications([staleActive, revokedCopy]);
      assert.equal(deduped.length, 1);
      assert.equal(deduped[0]?.verificationStatus, 'revoked');

      const plan = planProductOriginAttestations(
        [makeValidCandidate({ certifications: [staleActive, revokedCopy] })],
        { chain: 'testnet', now: FIXED_NOW_SEC }
      );
      assert.equal(plan.actions.length, 0);
      assert.equal(plan.skips[0]?.reason, 'no_eligible_certifications');
    });

    it('filters out expired certifications so another valid active certification can still be attested', () => {
      const expiredCert = {
        certType: 'vn_cr_ict',
        certNumber: 'QCVN-OLD-2020',
        issuingAuthority: 'VNTA / MIC Vietnam',
        verificationStatus: 'authority_matched',
        provenance: 'regulatory_registry',
        expiresAt: '2026-01-01', // expired before FIXED_NOW_SEC (2027-01-15)
      };
      const validCert = {
        certType: 'vn_energy_label',
        certNumber: 'MOIT-2026-8899',
        issuingAuthority: 'MOIT Vietnam',
        verificationStatus: 'brand_attested',
        provenance: 'brand_official',
        expiresAt: '2029-01-01',
      };

      const plan = planProductOriginAttestations(
        [makeValidCandidate({ certifications: [expiredCert, validCert] })],
        { chain: 'testnet', now: FIXED_NOW_SEC }
      );
      assert.equal(plan.actions.length, 1);
      assert.equal(plan.actions[0]!.built.payload.activeCertCount, 1);
      assert.equal(plan.actions[0]!.built.payload.verifierTier, 2);
    });
  });

  describe('Provenance & UPC-A Zero-PII enforcement', () => {
    it('rejects open_catalog origin profile and open_catalog GTIN with distinct skip reasons', () => {
      const openOrigin = makeValidCandidate({
        masterProductId: MASTER_ID_1,
        slug: 'open-origin',
        originProfile: {
          countryOfOrigin: 'VN',
          originStatus: 'resolved',
          provenance: 'open_catalog',
          verifiedAt: null,
        },
      });
      const openGtin = makeValidCandidate({
        masterProductId: MASTER_ID_2,
        slug: 'open-gtin',
        identifiers: [
          {
            identifierType: 'ean13',
            identifierValue: '8934588012112',
            normalizedValue: '8934588012112',
            provenance: 'open_catalog',
          },
        ],
      });

      const plan = planProductOriginAttestations([openOrigin, openGtin], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });

      assert.equal(plan.actions.length, 0);
      assert.deepEqual(
        plan.skips.map(s => ({ slug: s.slug, reason: s.reason })),
        [
          { slug: 'open-origin', reason: 'disallowed_origin_provenance' },
          { slug: 'open-gtin', reason: 'disallowed_gtin_provenance' },
        ]
      );
    });

    it('accepts a valid 12-digit UPC-A identifier without triggering personal MST/CCCD false positive', () => {
      const upcCandidate = makeValidCandidate({
        identifiers: [
          {
            identifierType: 'upc_a',
            identifierValue: '036000291452',
            normalizedValue: '036000291452',
            provenance: 'brand_official',
          },
        ],
      });

      const plan = planProductOriginAttestations([upcCandidate], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });

      assert.equal(plan.actions.length, 1);
      assert.equal(plan.actions[0]!.built.payload.gtin14, '00036000291452');
    });

    it('ignores checksum-valid numeric brand_mpn/sku identifiers so non-GTINs are never attested as GTIN', () => {
      const mpnCandidate = makeValidCandidate({
        identifiers: [
          {
            identifierType: 'brand_mpn',
            identifierValue: '8934588012112',
            normalizedValue: '8934588012112',
            provenance: 'regulatory_registry',
          },
        ],
      });

      const plan = planProductOriginAttestations([mpnCandidate], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });

      assert.equal(plan.actions.length, 0);
      assert.equal(plan.skips[0]?.reason, 'missing_valid_gtin');
    });
  });

  describe('Dry-run default & --expect mismatch guards', () => {
    it('dry-run default produces zero DB/chain writes and exact candidate summary', async () => {
      const candidate = makeValidCandidate();
      const mockRepo = createMockRepository({ candidates: [candidate] });
      const mockTransport = createMockTransport();

      const report = await runProductOriginAttestations(
        { chain: 'testnet', now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );

      assert.equal(report.mode, 'dry_run');
      assert.equal(report.apply, false);
      assert.equal(report.chain, 'testnet');
      assert.equal(report.chain_id, 3939);
      assert.equal(report.schema_uid, TESTNET_SCHEMA_UID);
      assert.equal(report.counts.total, 1);
      assert.equal(report.counts.attest, 1);
      assert.equal(report.counts.executable, 1);
      assert.equal(report.writes.chain_tx_submitted, 0);
      assert.equal(report.writes.attestations_inserted, 0);
      assert.equal(mockTransport.attestRequests.length, 0);
      assert.equal(mockRepo.insertedAttestations.length, 0);
    });

    it('aborts BEFORE any chain tx or DB write when --expect does not match planned count', async () => {
      const candidates = [
        makeValidCandidate({ masterProductId: MASTER_ID_1, slug: 'prod-1' }),
        makeValidCandidate({ masterProductId: MASTER_ID_2, slug: 'prod-2' }),
      ];
      const mockRepo = createMockRepository({ candidates });
      const mockTransport = createMockTransport();

      await assert.rejects(
        () =>
          runProductOriginAttestations(
            { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
            { repository: mockRepo.repository, transport: mockTransport.transport }
          ),
        err => {
          assert.ok(err instanceof AttestationExpectMismatchError);
          assert.equal(err.expected, 1);
          assert.equal(err.actual, 2);
          return true;
        }
      );

      assert.equal(mockTransport.attestRequests.length, 0);
      assert.equal(mockRepo.insertedAttestations.length, 0);
    });

    it('aborts BEFORE any chain tx when --apply is set without --expect', async () => {
      const mockRepo = createMockRepository({ candidates: [makeValidCandidate()] });
      const mockTransport = createMockTransport();

      await assert.rejects(
        () =>
          runProductOriginAttestations(
            { chain: 'testnet', apply: true, now: FIXED_NOW_SEC },
            { repository: mockRepo.repository, transport: mockTransport.transport }
          ),
        AttestationExpectMismatchError
      );

      assert.equal(mockTransport.attestRequests.length, 0);
      assert.equal(mockRepo.insertedAttestations.length, 0);
    });

    it('refuses --apply on mainnet when schemaUid is unpinned/null', async () => {
      assert.equal(DOS_CHAIN_MAINNET_CONFIG.registeredSchemaUid, null);
      const mockRepo = createMockRepository({ candidates: [makeValidCandidate()] });
      const mockTransport = createMockTransport();

      await assert.rejects(
        () =>
          runProductOriginAttestations(
            { chain: 'mainnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
            { repository: mockRepo.repository, transport: mockTransport.transport }
          ),
        /without a registered 32-byte schemaUid/
      );

      assert.equal(mockTransport.attestRequests.length, 0);
      assert.equal(mockRepo.insertedAttestations.length, 0);
    });
  });

  describe('Fail-closed Zero-PII & Circular 86/2024 personal MST guard', () => {
    it('skips payloads containing email, IMEI, or 12-digit personal MST/CCCD fail-closed', async () => {
      const withEmail = makeValidCandidate({
        masterProductId: MASTER_ID_1,
        slug: 'leak-email',
        certifications: [
          {
            ...makeValidCandidate().certifications[0]!,
            holderName: 'contact@example.com',
          },
        ],
      });
      const withPersonalMst = makeValidCandidate({
        masterProductId: MASTER_ID_2,
        slug: 'leak-cccd',
        enterpriseTaxId: '079092001234', // 12-digit citizen CCCD / personal MST
      });
      const withImei = makeValidCandidate({
        masterProductId: MASTER_ID_3,
        slug: 'leak-imei',
        certifications: [
          {
            ...makeValidCandidate().certifications[0]!,
            holderName: 'IMEI: 356938035643809',
          },
        ],
      });

      const plan = planProductOriginAttestations([withEmail, withPersonalMst, withImei], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });

      assert.equal(plan.actions.length, 0);
      assert.equal(plan.counts.skip_zero_pii, 3);
      assert.deepEqual(
        plan.skips.map(s => s.reason),
        ['zero_pii_rejected', 'zero_pii_rejected', 'zero_pii_rejected']
      );
    });
  });

  describe('Cross-run idempotency, renewal, schema mismatch & superseding flow', () => {
    it('skips unchanged evidence across DIFFERENT now timestamps using stored canonical_jcs_bytes', async () => {
      const base = makeValidCandidate();
      const firstPlan = planProductOriginAttestations([base], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      const builtAtT0 = firstPlan.actions[0]!.built;

      const unchangedCandidate = makeValidCandidate({
        existingActiveAttestation: {
          id: ATTEST_ID_OLD,
          attestationUid: UID_OLD,
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          evidenceBundleHash: builtAtT0.payload.certBundleHash,
          canonicalJcsBytes: builtAtT0.canonicalJcsJson,
          status: 'active',
          expiresAt: new Date(builtAtT0.easHeader.expirationTime * 1000).toISOString(),
        },
      });

      // Run 5 days later with a different `now` timestamp: must still skip as unchanged!
      const laterNowSec = FIXED_NOW_SEC + 5 * 86_400;
      const mockRepo = createMockRepository({ candidates: [unchangedCandidate] });
      const mockTransport = createMockTransport();

      const report = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 0, now: laterNowSec },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );

      assert.equal(report.counts.executable, 0);
      assert.equal(report.counts.skip_unchanged, 1);
      assert.equal(report.skips[0]?.reason, 'already_attested_unchanged');
      assert.equal(mockTransport.attestRequests.length, 0);
    });

    it('renews via supersede when active attestation enters near-expiry window', () => {
      const base = makeValidCandidate();
      const firstPlan = planProductOriginAttestations([base], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      const builtAtT0 = firstPlan.actions[0]!.built;

      // Active attestation expires in 2 days (< default 7-day renewalLeadSeconds)
      const nearExpiryCandidate = makeValidCandidate({
        existingActiveAttestation: {
          id: ATTEST_ID_OLD,
          attestationUid: UID_OLD,
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          evidenceBundleHash: builtAtT0.payload.certBundleHash,
          canonicalJcsBytes: builtAtT0.canonicalJcsJson,
          status: 'active',
          expiresAt: new Date((FIXED_NOW_SEC + 2 * 86_400) * 1000).toISOString(),
        },
      });

      const plan = planProductOriginAttestations([nearExpiryCandidate], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });

      assert.equal(plan.actions.length, 1);
      assert.equal(plan.actions[0]!.kind, 'supersede');
    });

    it('does NOT loop-renew when expiry is bounded by a certificate expiring in 2 days', () => {
      const shortCertCandidate = makeValidCandidate({
        certifications: [
          {
            ...makeValidCandidate().certifications[0]!,
            expiresAt: '2027-01-17',
          },
        ],
      });
      const firstPlan = planProductOriginAttestations([shortCertCandidate], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      const builtAtT0 = firstPlan.actions[0]!.built;

      const withActive = makeValidCandidate({
        certifications: shortCertCandidate.certifications,
        existingActiveAttestation: {
          id: ATTEST_ID_OLD,
          attestationUid: UID_OLD,
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          evidenceBundleHash: builtAtT0.payload.certBundleHash,
          canonicalJcsBytes: builtAtT0.canonicalJcsJson,
          status: 'active',
          expiresAt: new Date(builtAtT0.easHeader.expirationTime * 1000).toISOString(),
        },
      });

      const secondPlan = planProductOriginAttestations([withActive], {
        chain: 'testnet',
        now: FIXED_NOW_SEC + 3600,
      });
      assert.equal(secondPlan.actions.length, 0);
      assert.equal(secondPlan.skips[0]?.reason, 'already_attested_unchanged');
    });

    it('plans a regulatory_revoked action counted in --expect when all certs on an active attestation are revoked', async () => {
      const candidate = makeValidCandidate({
        certifications: [
          {
            ...makeValidCandidate().certifications[0]!,
            verificationStatus: 'revoked',
          },
        ],
        existingActiveAttestation: {
          id: ATTEST_ID_OLD,
          attestationUid: UID_OLD,
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          evidenceBundleHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          status: 'active',
          expiresAt: '2028-06-01T23:59:59.000Z',
        },
      });

      const plan = planProductOriginAttestations([candidate], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      assert.equal(plan.actions.length, 0);
      assert.equal(plan.revocations.length, 1);
      assert.equal(plan.counts.revoke, 1);
      assert.equal(plan.counts.executable, 1);

      const mockRepo = createMockRepository({ candidates: [candidate] });
      const report = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
        { repository: mockRepo.repository }
      );
      assert.equal(report.status, 'ok');
      assert.equal(mockRepo.regulatoryRevokedCalls.length, 1);
      assert.equal(mockRepo.enqueuedRevocations.length, 1);
      assert.equal(mockRepo.enqueuedRevocations[0]?.revocationReason, 'regulatory_revoked');
      // Outbox enqueue MUST happen before markAttestationRegulatoryRevoked for crash recovery
      assert.deepEqual(mockRepo.calls, [
        'fetchCandidates',
        `enqueueRevocationOutbox:${UID_OLD}`,
        `markAttestationRegulatoryRevoked:${ATTEST_ID_OLD}`,
      ]);
    });

    it('revokes active attestation even when product is unpublished or has lost its eligible origin/GTIN', () => {
      const unpublishedRevoked = makeValidCandidate({
        status: 'draft',
        originProfile: null,
        identifiers: [],
        certifications: [
          {
            ...makeValidCandidate().certifications[0]!,
            verificationStatus: 'revoked',
          },
        ],
        existingActiveAttestation: {
          id: ATTEST_ID_OLD,
          attestationUid: UID_OLD,
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          evidenceBundleHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          status: 'active',
          expiresAt: '2028-06-01T23:59:59.000Z',
        },
      });

      const plan = planProductOriginAttestations([unpublishedRevoked], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      assert.equal(plan.revocations.length, 1);
      assert.equal(plan.counts.revoke, 1);
    });

    it('revokes active attestation citing revoked cert A when cert B is still eligible but product is in draft', () => {
      const certA = makeValidCandidate().certifications[0]!;
      const certB = {
        certType: 'vn_energy_label',
        certNumber: 'MOIT-2026-8899',
        issuingAuthority: 'MOIT Vietnam',
        verificationStatus: 'brand_attested',
        provenance: 'brand_official',
        expiresAt: '2029-01-01',
      };
      const initialPlan = planProductOriginAttestations(
        [makeValidCandidate({ certifications: [certA, certB] })],
        { chain: 'testnet', now: FIXED_NOW_SEC }
      );
      const builtAtT0 = initialPlan.actions[0]!.built;

      const draftWithRevokedA = makeValidCandidate({
        status: 'draft',
        certifications: [{ ...certA, verificationStatus: 'revoked' }, certB],
        existingActiveAttestation: {
          id: ATTEST_ID_OLD,
          attestationUid: UID_OLD,
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          evidenceBundleHash: builtAtT0.payload.certBundleHash,
          canonicalJcsBytes: builtAtT0.canonicalJcsJson,
          status: 'active',
          expiresAt: new Date(builtAtT0.easHeader.expirationTime * 1000).toISOString(),
        },
      });

      const plan = planProductOriginAttestations([draftWithRevokedA], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      assert.equal(plan.actions.length, 0);
      assert.equal(plan.revocations.length, 1);
      assert.equal(plan.revocations[0]?.revocationReason, 'regulatory_revoked');

      // Also plans regulatory_revoked when dosOrgId is missing or schemaUid rotated
      const missingOrgWithRevokedA = makeValidCandidate({
        dosOrgId: null,
        certifications: [{ ...certA, verificationStatus: 'revoked' }, certB],
        existingActiveAttestation: draftWithRevokedA.existingActiveAttestation,
      });
      const planMissingOrg = planProductOriginAttestations([missingOrgWithRevokedA], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      assert.equal(planMissingOrg.revocations.length, 1);

      const schemaMismatchWithRevokedA = makeValidCandidate({
        certifications: [{ ...certA, verificationStatus: 'revoked' }, certB],
        existingActiveAttestation: {
          ...draftWithRevokedA.existingActiveAttestation!,
          schemaUid: OTHER_SCHEMA_UID,
        },
      });
      const planSchemaMismatch = planProductOriginAttestations([schemaMismatchWithRevokedA], {
        chain: 'testnet',
        schemaUid: TESTNET_SCHEMA_UID,
        now: FIXED_NOW_SEC,
      });
      assert.equal(planSchemaMismatch.revocations.length, 1);
      assert.equal(planSchemaMismatch.revocations[0]?.target.schemaUid, OTHER_SCHEMA_UID);
    });

    it('does NOT trigger regulatory_revoked when an uncited cert B is revoked while cited cert A is only downgraded', () => {
      const certA = makeValidCandidate().certifications[0]!;
      const certB = {
        certType: 'vn_energy_label',
        certNumber: 'MOIT-UNCITED-999',
        issuingAuthority: 'MOIT Vietnam',
        verificationStatus: 'revoked',
        provenance: 'brand_official',
        expiresAt: '2029-01-01',
      };
      // Active attestation cited ONLY certA
      const initialPlan = planProductOriginAttestations(
        [makeValidCandidate({ certifications: [certA] })],
        { chain: 'testnet', now: FIXED_NOW_SEC }
      );
      const builtAtT0 = initialPlan.actions[0]!.built;

      const downgradedWithUncitedRevoked = makeValidCandidate({
        certifications: [{ ...certA, verificationStatus: 'format_valid' }, certB],
        existingActiveAttestation: {
          id: ATTEST_ID_OLD,
          attestationUid: UID_OLD,
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          evidenceBundleHash: builtAtT0.payload.certBundleHash,
          canonicalJcsBytes: builtAtT0.canonicalJcsJson,
          status: 'active',
          expiresAt: new Date(builtAtT0.easHeader.expirationTime * 1000).toISOString(),
        },
      });

      const plan = planProductOriginAttestations([downgradedWithUncitedRevoked], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      assert.equal(plan.revocations.length, 0);
      assert.equal(plan.skips[0]?.reason, 'active_attestation_lost_eligibility');
    });

    it('skips fail-closed before any tx when existing active attestation has a different schemaUid', () => {
      const candidate = makeValidCandidate({
        existingActiveAttestation: {
          id: ATTEST_ID_OLD,
          attestationUid: UID_OLD,
          chainId: 3939,
          schemaUid: OTHER_SCHEMA_UID,
          evidenceBundleHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          status: 'active',
          expiresAt: '2028-06-01T23:59:59.000Z',
        },
      });

      const plan = planProductOriginAttestations([candidate], {
        chain: 'testnet',
        schemaUid: TESTNET_SCHEMA_UID,
        now: FIXED_NOW_SEC,
      });

      assert.equal(plan.actions.length, 0);
      assert.equal(plan.skips[0]?.reason, 'schema_uid_mismatch');
    });

    it('supersedes active attestation when evidence_bundle_hash changed in exact SQL-trigger-safe order', async () => {
      const staleHash: Hex32 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const candidate = makeValidCandidate({
        existingActiveAttestation: {
          id: ATTEST_ID_OLD,
          attestationUid: UID_OLD,
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          evidenceBundleHash: staleHash,
          status: 'active',
          expiresAt: '2028-06-01T23:59:59.000Z',
        },
      });

      const mockRepo = createMockRepository({ candidates: [candidate] });
      const mockTransport = createMockTransport();

      const report = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );

      assert.equal(report.status, 'ok');
      assert.equal(report.counts.supersede, 1);
      assert.equal(report.writes.chain_tx_submitted, 1);
      assert.equal(report.writes.attestations_inserted, 1);
      assert.equal(report.writes.attestations_superseded, 1);
      assert.equal(report.writes.revocations_enqueued, 1);

      assert.equal(mockTransport.attestRequests[0]?.refUid, UID_OLD);
      assert.deepEqual(mockRepo.calls, [
        'fetchCandidates',
        `insertAttestation:${UID_NEW_1}`,
        `markAttestationSuperseded:${ATTEST_ID_OLD}->${UID_NEW_1}`,
        `enqueueRevocationOutbox:${UID_OLD}`,
      ]);

      assert.equal(mockRepo.insertedAttestations[0]?.status, 'active');
      assert.equal(mockRepo.insertedAttestations[0]?.attestation_uid, UID_NEW_1);
      assert.equal(mockRepo.insertedAttestations[0]?.tx_hash, TX_HASH_1);
      assert.equal(mockRepo.supersededCalls[0]?.supersededByUid, UID_NEW_1);
      assert.equal(mockRepo.enqueuedRevocations[0]?.revocationReason, 'superseded');
      assert.equal(mockRepo.enqueuedRevocations[0]?.schemaUid, TESTNET_SCHEMA_UID);
    });

    it('preserves confirmed attestationUid and txHash in failure record if post-tx DB insert fails', async () => {
      const mockRepo = createMockRepository({
        candidates: [makeValidCandidate()],
        async insertAttestationImpl() {
          throw new Error('DB connection reset');
        },
      });
      const mockTransport = createMockTransport();

      const report = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );

      assert.equal(report.status, 'partial_failure');
      assert.equal(report.failures.length, 1);
      assert.equal(report.failures[0]?.stage, 'insert_attestation');
      assert.equal(report.failures[0]?.attestationUid, UID_NEW_1);
      assert.equal(report.failures[0]?.txHash, TX_HASH_1);
    });

    it('rejects immutable DB insert if relayer receipt returns a mismatched certBundleHash', async () => {
      const mockRepo = createMockRepository({ candidates: [makeValidCandidate()] });
      const mockTransport = createMockTransport({
        async attestImpl() {
          return {
            attestationUid: UID_NEW_1,
            txHash: TX_HASH_1,
            certBundleHash:
              '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Hex32,
          };
        },
      });

      const report = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );
      assert.equal(report.status, 'partial_failure');
      assert.equal(mockRepo.insertedAttestations.length, 0);
      assert.ok(report.failures[0]?.message.includes('does not match intent evidenceBundleHash'));
    });

    it('replays exact persisted intent (idempotencyKey, calldata, JCS bytes) on rerun at later now after failed insert', async () => {
      const intentStore = new Map<string, PersistedAttestationIntent>();
      let shouldFailInsert = true;
      const mockRepo = createMockRepository({
        candidates: [makeValidCandidate()],
        intentStore,
        async insertAttestationImpl(row) {
          if (shouldFailInsert) {
            throw new Error('transient DB reset');
          }
          mockRepo.insertedAttestations.push(row);
          return { id: 'inserted-retry-1' };
        },
      });
      const mockTransport = createMockTransport();

      const firstReport = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );
      assert.equal(firstReport.status, 'partial_failure');
      assert.equal(intentStore.size, 1);

      shouldFailInsert = false;
      const secondReport = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC + 3600 },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );
      assert.equal(secondReport.status, 'ok');
      assert.equal(intentStore.size, 0);
      assert.equal(mockTransport.attestRequests.length, 2);
      assert.equal(
        mockTransport.attestRequests[0]!.idempotencyKey,
        mockTransport.attestRequests[1]!.idempotencyKey
      );
      assert.equal(
        mockTransport.attestRequests[0]!.calldata,
        mockTransport.attestRequests[1]!.calldata
      );
    });

    it('previews reconcile counts in dry-run, enforces --expect including reconcile, and executes only when reconcile: true', async () => {
      const mockRepo = createMockRepository({
        candidates: [],
        async planSupersedeReconciliationImpl() {
          return { duplicateActiveCount: 1, missingOutboxCount: 2 };
        },
        async reconcileSupersedeArtifactsImpl() {
          return { duplicateActiveSuperseded: 1, missingOutboxEnqueued: 2 };
        },
      });
      const mockTransport = createMockTransport();

      const dryReconcile = await runProductOriginAttestations(
        { chain: 'testnet', reconcile: true, now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );
      assert.equal(dryReconcile.counts.reconcile_planned, 3);
      assert.equal(dryReconcile.counts.executable, 3);
      assert.equal(dryReconcile.writes.reconciled_duplicate_active, 0);

      // --expect 0 must abort before any write when reconcile plans 3 writes
      await assert.rejects(
        () =>
          runProductOriginAttestations(
            { chain: 'testnet', apply: true, expect: 0, reconcile: true, now: FIXED_NOW_SEC },
            { repository: mockRepo.repository, transport: mockTransport.transport }
          ),
        AttestationExpectMismatchError
      );

      const withReconcile = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 3, reconcile: true, now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );
      assert.equal(withReconcile.status, 'ok');
      assert.equal(withReconcile.writes.reconciled_duplicate_active, 1);
      assert.equal(withReconcile.writes.reconciled_missing_outbox, 2);
    });

    it('recovers stale open intents via read-only lookup under --reconcile without re-submitting stale calldata', async () => {
      const firstPlan = planProductOriginAttestations([makeValidCandidate()], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      const act = firstPlan.actions[0]!;
      const openIntent: PersistedAttestationIntent = {
        chainId: 3939,
        schemaUid: TESTNET_SCHEMA_UID,
        masterProductId: MASTER_ID_1,
        refUid: ZERO_BYTES32,
        latestAttestationUid: ZERO_BYTES32,
        contentFingerprint: act.contentFingerprint,
        idempotencyKey: act.idempotencyKey,
        evidenceBundleHash: act.built.payload.certBundleHash,
        canonicalJcsJson: act.built.canonicalJcsJson,
        expirationTime: act.built.easHeader.expirationTime,
        encodedData: act.encodedData,
        calldata: act.calldata!,
        payload: act.built.payload,
      };

      // Case 1: Tx landed on-chain, cert later revoked (skipped product) -> lookup recovers & inserts, zero attest() calls
      const storeLanded = new Map<string, PersistedAttestationIntent>([
        [`3939:${TESTNET_SCHEMA_UID}:${MASTER_ID_1}`, openIntent],
      ]);
      const revokedCandidate = makeValidCandidate({
        certifications: [
          { ...makeValidCandidate().certifications[0]!, verificationStatus: 'revoked' },
        ],
      });
      const repoLanded = createMockRepository({
        candidates: [revokedCandidate],
        intentStore: storeLanded,
      });
      const transportLanded = createMockTransport({
        async lookupImpl() {
          return {
            attestationUid: UID_NEW_1,
            txHash: TX_HASH_1,
            certBundleHash: openIntent.evidenceBundleHash,
          };
        },
      });
      const reportLanded = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, reconcile: true, now: FIXED_NOW_SEC + 7200 },
        { repository: repoLanded.repository, transport: transportLanded.transport }
      );
      assert.equal(reportLanded.status, 'ok');
      assert.equal(transportLanded.attestRequests.length, 0);
      assert.equal(transportLanded.lookupRequests.length, 1);
      assert.equal(repoLanded.insertedAttestations.length, 1);
      assert.equal(storeLanded.size, 0);

      // Case 2: Tx never reached relayer (lookup returns null) -> clears intent with zero DB inserts or attest() calls
      const storeUnlanded = new Map<string, PersistedAttestationIntent>([
        [`3939:${TESTNET_SCHEMA_UID}:${MASTER_ID_1}`, openIntent],
      ]);
      const repoUnlanded = createMockRepository({
        candidates: [makeValidCandidate()],
        intentStore: storeUnlanded,
      });
      const transportUnlanded = createMockTransport({
        async lookupImpl() {
          return null;
        },
      });
      const reportUnlanded = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, reconcile: true, now: FIXED_NOW_SEC + 7200 },
        { repository: repoUnlanded.repository, transport: transportUnlanded.transport }
      );
      assert.equal(reportUnlanded.status, 'ok');
      assert.equal(transportUnlanded.attestRequests.length, 0);
      assert.equal(repoUnlanded.insertedAttestations.length, 0);
      assert.equal(storeUnlanded.size, 0);

      // Case 3: Landed supersede intent (refUid !== 0) -> inserts new row, marks old superseded, enqueues outbox, clears intent
      const supersedeIntent: PersistedAttestationIntent = {
        ...openIntent,
        refUid: UID_OLD,
        supersedesAttestationId: ATTEST_ID_OLD,
      };
      const storeSupersede = new Map<string, PersistedAttestationIntent>([
        [`3939:${TESTNET_SCHEMA_UID}:${MASTER_ID_1}`, supersedeIntent],
      ]);
      const repoSupersede = createMockRepository({
        candidates: [makeValidCandidate()],
        intentStore: storeSupersede,
      });
      const transportSupersede = createMockTransport({
        async lookupImpl() {
          return {
            attestationUid: UID_NEW_1,
            txHash: TX_HASH_1,
            certBundleHash: openIntent.evidenceBundleHash,
          };
        },
      });
      const reportSupersede = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, reconcile: true, now: FIXED_NOW_SEC + 7200 },
        { repository: repoSupersede.repository, transport: transportSupersede.transport }
      );
      assert.equal(reportSupersede.status, 'ok');
      assert.equal(repoSupersede.insertedAttestations.length, 1);
      assert.equal(repoSupersede.supersededCalls.length, 1);
      assert.equal(repoSupersede.enqueuedRevocations.length, 1);
      assert.equal(storeSupersede.size, 0);

      // Case 4: Re-running supersede recovery when old row is already terminal (superseded/regulatory_revoked)
      // and outbox already completed stays idempotent and clears intent without error
      const storeRetry = new Map<string, PersistedAttestationIntent>([
        [`3939:${TESTNET_SCHEMA_UID}:${MASTER_ID_1}`, supersedeIntent],
      ]);
      const existingAttestationStatus = new Map<string, string>([
        [ATTEST_ID_OLD, 'regulatory_revoked'],
      ]);
      const completedOutboxIds = new Set<string>([ATTEST_ID_OLD]);
      const repoIdempotent: OriginAttestationRepository = {
        ...createMockRepository({ candidates: [makeValidCandidate()], intentStore: storeRetry })
          .repository,
        async markAttestationSuperseded(params) {
          // Simulates `.eq('status', 'active')` no-op on already-terminal row
          if (existingAttestationStatus.get(params.attestationId) !== 'active') {
            return;
          }
          existingAttestationStatus.set(params.attestationId, 'superseded');
        },
        async enqueueRevocationOutbox(params) {
          if (completedOutboxIds.has(params.attestationId)) {
            return;
          }
          completedOutboxIds.add(params.attestationId);
        },
      };
      const reportRetry = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, reconcile: true, now: FIXED_NOW_SEC + 10_800 },
        { repository: repoIdempotent, transport: transportSupersede.transport }
      );
      assert.equal(reportRetry.status, 'ok');
      assert.equal(existingAttestationStatus.get(ATTEST_ID_OLD), 'regulatory_revoked');
      assert.equal(storeRetry.size, 0);

      // Case 5: Crash / error at markAttestationSuperseded leaves intent open; next plain --apply finishes mark + enqueue and clears intent
      const crashStore = new Map<string, PersistedAttestationIntent>();
      const staleHash: Hex32 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const supersedeCandidate = makeValidCandidate({
        existingActiveAttestation: {
          id: ATTEST_ID_OLD,
          attestationUid: UID_OLD,
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          evidenceBundleHash: staleHash,
          status: 'active',
          expiresAt: '2028-06-01T23:59:59.000Z',
        },
      });
      let failMark = true;
      const crashMockBase = createMockRepository({
        candidates: [supersedeCandidate],
        intentStore: crashStore,
      });
      const crashRepo: OriginAttestationRepository = {
        ...crashMockBase.repository,
        async markAttestationSuperseded(params) {
          if (failMark) throw new Error('transient DB failure on mark_superseded');
          await crashMockBase.repository.markAttestationSuperseded(params);
        },
      };
      const crashTransport = createMockTransport();
      const firstCrashReport = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
        { repository: crashRepo, transport: crashTransport.transport }
      );
      assert.equal(firstCrashReport.status, 'partial_failure');
      assert.equal(firstCrashReport.failures[0]?.stage, 'mark_superseded');
      assert.equal(crashStore.size, 1); // Intent kept open!

      // Next plain --apply sees the newly inserted row as active (already_attested_unchanged),
      // finishes markAttestationSuperseded + enqueueRevocationOutbox, and clears the intent!
      failMark = false;
      const insertedRow = crashMockBase.insertedAttestations[0]!;
      const postCrashCandidate = makeValidCandidate({
        existingActiveAttestation: {
          id: 'inserted-1',
          attestationUid: insertedRow.attestation_uid,
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          evidenceBundleHash: insertedRow.evidence_bundle_hash,
          canonicalJcsBytes: insertedRow.canonical_jcs_bytes,
          status: 'active',
          expiresAt: insertedRow.expires_at,
        },
      });
      const recoveryPlainRepo: OriginAttestationRepository = {
        ...crashRepo,
        async fetchCandidates() {
          return [postCrashCandidate];
        },
      };
      const secondPlainReport = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 0, now: FIXED_NOW_SEC + 300 },
        { repository: recoveryPlainRepo, transport: crashTransport.transport }
      );
      assert.equal(secondPlainReport.status, 'ok');
      assert.equal(crashMockBase.supersededCalls.length, 1);
      assert.equal(crashMockBase.enqueuedRevocations.length, 1);
      assert.equal(crashStore.size, 0);
    });

    it('fails closed on --apply if durable intent persistence is missing, refuses to overwrite unresolved intents, and validates file-backed intent store round-trip & corruption', async () => {
      const mockRepoNoIntent = createMockRepository({
        candidates: [makeValidCandidate()],
        intentStore: null,
      });
      const mockTransport = createMockTransport();

      await assert.rejects(
        () =>
          runProductOriginAttestations(
            { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
            { repository: mockRepoNoIntent.repository, transport: mockTransport.transport }
          ),
        /Durable intent persistence/
      );

      // Refuses to silently overwrite an unresolved intent when evidence changed
      const staleIntentStore = new Map<string, PersistedAttestationIntent>();
      const firstPlan = planProductOriginAttestations([makeValidCandidate()], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      const act = firstPlan.actions[0]!;
      staleIntentStore.set(`3939:${TESTNET_SCHEMA_UID}:${MASTER_ID_1}`, {
        chainId: 3939,
        schemaUid: TESTNET_SCHEMA_UID,
        masterProductId: MASTER_ID_1,
        refUid: ZERO_BYTES32,
        latestAttestationUid: ZERO_BYTES32,
        contentFingerprint: '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
        idempotencyKey: act.idempotencyKey,
        evidenceBundleHash: act.built.payload.certBundleHash,
        canonicalJcsJson: act.built.canonicalJcsJson,
        expirationTime: act.built.easHeader.expirationTime,
        encodedData: act.encodedData,
        calldata: act.calldata!,
        payload: act.built.payload,
      });
      const mockRepoStale = createMockRepository({
        candidates: [makeValidCandidate()],
        intentStore: staleIntentStore,
      });
      const staleReport = await runProductOriginAttestations(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
        { repository: mockRepoStale.repository, transport: mockTransport.transport }
      );
      assert.equal(staleReport.status, 'partial_failure');
      assert.equal(staleReport.failures[0]?.stage, 'intent_store');
      assert.equal(mockTransport.attestRequests.length, 0);

      // File-backed intent store round-trip + fail-closed on corrupt JSON
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-attest-intent-'));
      try {
        const storePath = path.join(tmpDir, 'intents.json');
        const store = createFileAttestationIntentStore(storePath);
        assert.equal(
          await store.loadOpenIntent({
            chainId: 3939,
            schemaUid: TESTNET_SCHEMA_UID,
            masterProductId: MASTER_ID_1,
          }),
          null
        );
        const saved: PersistedAttestationIntent = {
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          masterProductId: MASTER_ID_1,
          refUid: ZERO_BYTES32,
          latestAttestationUid: ZERO_BYTES32,
          contentFingerprint: act.contentFingerprint,
          idempotencyKey: act.idempotencyKey,
          evidenceBundleHash: act.built.payload.certBundleHash,
          canonicalJcsJson: act.built.canonicalJcsJson,
          expirationTime: act.built.easHeader.expirationTime,
          encodedData: act.encodedData,
          calldata: act.calldata!,
          payload: act.built.payload,
        };
        await store.saveOpenIntent(saved);
        const loaded = await store.loadOpenIntent({
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          masterProductId: MASTER_ID_1,
        });
        assert.deepEqual(loaded, saved);
        await store.clearOpenIntent({
          chainId: 3939,
          schemaUid: TESTNET_SCHEMA_UID,
          masterProductId: MASTER_ID_1,
        });
        assert.equal(
          await store.loadOpenIntent({
            chainId: 3939,
            schemaUid: TESTNET_SCHEMA_UID,
            masterProductId: MASTER_ID_1,
          }),
          null
        );

        // Exclusive run lock rejects concurrent second --apply process
        const release = await store.acquireRunLock!();
        try {
          await assert.rejects(() => store.acquireRunLock!(), /refusing concurrent run/);
        } finally {
          release();
        }

        // Corrupt JSON must throw fail-closed rather than silently returning {}
        fs.writeFileSync(storePath, '{corrupt json', 'utf8');
        await assert.rejects(
          () =>
            store.loadOpenIntent({
              chainId: 3939,
              schemaUid: TESTNET_SCHEMA_UID,
              masterProductId: MASTER_ID_1,
            }),
          /Corrupt attestation intent store/
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('Revocation outbox drain, claim guard, retry backoff & post-tx DB resilience', () => {
    const makeOutboxJob = (overrides: Partial<RevocationOutboxJob> = {}): RevocationOutboxJob => ({
      id: OUTBOX_ID_1,
      attestationId: ATTEST_ID_OLD,
      chainId: 3939,
      schemaUid: TESTNET_SCHEMA_UID,
      attestationUid: UID_OLD,
      revocationReason: 'superseded',
      evidenceHash: null,
      status: 'pending',
      attemptCount: 0,
      nextAttemptAt: '2027-01-15T07:00:00.000Z',
      lastError: null,
      ...overrides,
    });

    it('dry-run revocation drain executes zero chain txs and zero DB updates', async () => {
      const mockRepo = createMockRepository({ revocations: [makeOutboxJob()] });
      const mockTransport = createMockTransport();

      const report = await runRevocationOutboxDrain(
        { chain: 'testnet', now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );

      assert.equal(report.mode, 'dry_run');
      assert.equal(report.counts.due_jobs, 1);
      assert.equal(report.writes.chain_tx_submitted, 0);
      assert.equal(mockTransport.revokeRequests.length, 0);
      assert.equal(mockRepo.completedRevocations.length, 0);
    });

    it('aborts revocation drain on --expect mismatch before any tx or DB write', async () => {
      const mockRepo = createMockRepository({ revocations: [makeOutboxJob()] });
      const mockTransport = createMockTransport();

      await assert.rejects(
        () =>
          runRevocationOutboxDrain(
            { chain: 'testnet', apply: true, expect: 2, now: FIXED_NOW_SEC },
            { repository: mockRepo.repository, transport: mockTransport.transport }
          ),
        AttestationExpectMismatchError
      );

      assert.equal(mockTransport.revokeRequests.length, 0);
      assert.equal(mockRepo.completedRevocations.length, 0);
    });

    it('skips jobs already claimed by a concurrent worker without submitting duplicate revoke txs', async () => {
      const mockRepo = createMockRepository({
        revocations: [makeOutboxJob()],
        async claimPendingRevocationImpl() {
          return false;
        },
      });
      const mockTransport = createMockTransport();

      const report = await runRevocationOutboxDrain(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );

      assert.equal(report.status, 'ok');
      assert.equal(report.counts.claimed, 0);
      assert.equal(report.counts.skipped_already_claimed, 1);
      assert.equal(mockTransport.revokeRequests.length, 0);
    });

    it('completes succeeded revocations and tracks attempt_count + redacted last_error on transient failure', async () => {
      const fakeRelayerToken = 'dos_live_relayer_token_secret_99999999';
      const job1 = makeOutboxJob({ id: OUTBOX_ID_1, attemptCount: 1 });
      const job2 = makeOutboxJob({
        id: OUTBOX_ID_2,
        attestationUid: UID_NEW_1,
        attemptCount: 2,
      });

      const mockRepo = createMockRepository({ revocations: [job1, job2] });
      const mockTransport = createMockTransport({
        async revokeImpl(req) {
          if (req.attestationUid === UID_OLD) {
            return { txHash: TX_HASH_REVOKE };
          }
          throw new Error(
            `RPC timeout via https://user:pass@rpc.example.com for ops@rate.vn with token ${fakeRelayerToken}`
          );
        },
      });

      const report = await runRevocationOutboxDrain(
        { chain: 'testnet', apply: true, expect: 2, now: FIXED_NOW_SEC, maxAttempts: 5 },
        {
          repository: mockRepo.repository,
          transport: mockTransport.transport,
          secretsToRedact: [fakeRelayerToken],
        }
      );

      assert.equal(report.status, 'partial_failure');
      assert.equal(report.counts.due_jobs, 2);
      assert.equal(report.counts.completed, 1);
      assert.equal(report.counts.retried, 1);
      assert.equal(report.counts.failed_terminal, 0);

      assert.equal(mockRepo.completedRevocations.length, 1);
      assert.equal(mockRepo.completedRevocations[0]?.revocationTxHash, TX_HASH_REVOKE);
      assert.equal(mockRepo.completedRevocations[0]?.attemptCount, 2);

      assert.equal(mockRepo.failedRevocations.length, 1);
      const failRec = mockRepo.failedRevocations[0]!;
      assert.equal(failRec.status, 'pending');
      assert.equal(failRec.attemptCount, 3);
      assert.ok(!failRec.lastError.includes(fakeRelayerToken));
      assert.ok(!failRec.lastError.includes('user:pass'));
      assert.ok(!failRec.lastError.includes('ops@rate.vn'));
      assert.ok(failRec.lastError.includes('[REDACTED]'));
      assert.ok(failRec.lastError.length <= 1000);
    });

    it('retries markRevocationCompleted once on post-tx DB error and never flips revoked job back to pending', async () => {
      let completionAttempts = 0;
      const mockRepo = createMockRepository({
        revocations: [makeOutboxJob()],
        async markRevocationCompletedImpl() {
          completionAttempts += 1;
          throw new Error('transient DB timeout');
        },
      });
      const mockTransport = createMockTransport();

      const report = await runRevocationOutboxDrain(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );

      assert.equal(completionAttempts, 2);
      assert.equal(report.status, 'partial_failure');
      assert.equal(mockRepo.failedRevocations.length, 0); // NEVER flipped back to pending!
      assert.equal(report.failures[0]?.status, 'processing');
      assert.equal(report.failures[0]?.revocationTxHash, TX_HASH_REVOKE);
    });

    it('transitions revocation outbox job to terminal failed once maxAttempts is reached', async () => {
      const job = makeOutboxJob({ attemptCount: 9 });
      const mockRepo = createMockRepository({ revocations: [job] });
      const mockTransport = createMockTransport({
        async revokeImpl() {
          throw new Error('DOSAttester paused');
        },
      });

      const report = await runRevocationOutboxDrain(
        { chain: 'testnet', apply: true, expect: 1, now: FIXED_NOW_SEC, maxAttempts: 10 },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );

      assert.equal(report.counts.failed_terminal, 1);
      assert.equal(mockRepo.failedRevocations[0]?.status, 'failed');
      assert.equal(mockRepo.failedRevocations[0]?.attemptCount, 10);
    });

    it('reclaims stale processing jobs, guards claim errors per job, and reports real processing status if failure write fails', async () => {
      const staleJob = makeOutboxJob({
        id: OUTBOX_ID_1,
        status: 'processing',
        attemptCount: 1,
      });
      const failWriteJob = makeOutboxJob({
        id: OUTBOX_ID_2,
        attestationUid: UID_NEW_1,
        status: 'pending',
        attemptCount: 0,
      });

      const mockRepo = createMockRepository({
        revocations: [staleJob, failWriteJob],
        async claimPendingRevocationImpl() {
          return true;
        },
        async recordRevocationFailureImpl() {
          throw new Error('DB outage during failure write');
        },
      });
      const mockTransport = createMockTransport({
        async revokeImpl(req) {
          if (req.attestationUid === UID_OLD) {
            return { txHash: TX_HASH_REVOKE };
          }
          throw new Error('RPC timeout');
        },
      });

      const report = await runRevocationOutboxDrain(
        { chain: 'testnet', apply: true, expect: 2, now: FIXED_NOW_SEC },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );

      assert.equal(report.status, 'partial_failure');
      assert.equal(report.counts.completed, 1);
      assert.equal(report.failures.length, 1);
      assert.equal(report.failures[0]?.status, 'processing');
    });
  });

  describe('EAS ABI encoding helpers', () => {
    it('encodes deterministic selectors and calldata for attest and revoke', () => {
      const attestSelector = computeFunctionSelector(EAS_ATTEST_SIGNATURE);
      const revokeSelector = computeFunctionSelector(EAS_REVOKE_SIGNATURE);
      assert.equal(attestSelector, keccak256Utf8(EAS_ATTEST_SIGNATURE).slice(0, 10));
      assert.equal(revokeSelector, keccak256Utf8(EAS_REVOKE_SIGNATURE).slice(0, 10));

      const plan = planProductOriginAttestations([makeValidCandidate()], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      const built = plan.actions[0]!.built;
      const schemaData = encodeOriginAttestationSchemaData(built.payload);
      assert.equal(schemaData.length, 2 + 640);
      const word2 = schemaData.slice(2 + 128, 2 + 192);
      assert.equal(word2, '564e' + '0'.repeat(60));

      const attestCalldata = encodeEasAttestCalldata({
        schemaUid: TESTNET_SCHEMA_UID,
        recipient: ZERO_ADDRESS,
        expirationTime: built.easHeader.expirationTime,
        revocable: true,
        refUid: ZERO_BYTES32,
        encodedData: schemaData,
      });
      assert.ok(attestCalldata.startsWith(attestSelector));

      const revokeCalldata = encodeEasRevokeCalldata({
        schemaUid: TESTNET_SCHEMA_UID,
        attestationUid: UID_OLD,
      });
      assert.ok(revokeCalldata.startsWith(revokeSelector));
      assert.equal(revokeCalldata.length, 202);
    });
  });

  describe('CLI argument parser, runner integration & safety', () => {
    it('defaults to dry-run on testnet (3939) and validates all flags', () => {
      const def = parseOriginAttestCliArgs([]);
      assert.equal(def.ok, true);
      if (def.ok) {
        assert.equal(def.chain, 'testnet');
        assert.equal(def.apply, false);
        assert.equal(def.expect, null);
        assert.equal(def.drainRevocations, false);
      }

      const validApply = parseOriginAttestCliArgs([
        '--chain',
        'mainnet',
        '--only',
        'slug-a,slug-b',
        '--limit',
        '25',
        '--after-id',
        MASTER_ID_1,
        '--category',
        'smartphones',
        '--apply',
        '--expect',
        '2',
        '--intent-store',
        '/var/lib/rate/intents.json',
      ]);
      assert.equal(validApply.ok, true);
      if (validApply.ok) {
        assert.equal(validApply.chain, 'mainnet');
        assert.deepEqual(validApply.onlySlugs, ['slug-a', 'slug-b']);
        assert.equal(validApply.limit, 25);
        assert.equal(validApply.afterId, MASTER_ID_1);
        assert.equal(validApply.categorySlug, 'smartphones');
        assert.equal(validApply.apply, true);
        assert.equal(validApply.expect, 2);
        assert.equal(validApply.intentStorePath, '/var/lib/rate/intents.json');
      }

      assert.equal(parseOriginAttestCliArgs(['--apply']).ok, false);
      assert.equal(parseOriginAttestCliArgs(['--apply', '--expect', '1']).ok, false);
      assert.equal(parseOriginAttestCliArgs(['--chain', 'sepolia']).ok, false);
      assert.equal(parseOriginAttestCliArgs(['--drain-revocations', '--only', 'slug-a']).ok, false);
      assert.equal(parseOriginAttestCliArgs(['--drain-revocations', '--reconcile']).ok, false);

      // --reconcile requires --intent-store in both dry-run and --apply modes (DOS/Rate#4704)
      const reconcileDryNoStore = parseOriginAttestCliArgs(['--reconcile']);
      assert.equal(reconcileDryNoStore.ok, false);
      if (!reconcileDryNoStore.ok) {
        assert.match(reconcileDryNoStore.error, /--reconcile requires.*--intent-store/i);
      }

      const reconcileApplyNoStore = parseOriginAttestCliArgs([
        '--reconcile',
        '--apply',
        '--expect',
        '1',
      ]);
      assert.equal(reconcileApplyNoStore.ok, false);
      if (!reconcileApplyNoStore.ok) {
        assert.match(reconcileApplyNoStore.error, /--intent-store/i);
      }

      const reconcileDryWithStore = parseOriginAttestCliArgs([
        '--reconcile',
        '--intent-store',
        '/var/lib/rate/intents.json',
      ]);
      assert.equal(reconcileDryWithStore.ok, true);
      if (reconcileDryWithStore.ok) {
        assert.equal(reconcileDryWithStore.reconcile, true);
        assert.equal(reconcileDryWithStore.apply, false);
        assert.equal(reconcileDryWithStore.intentStorePath, '/var/lib/rate/intents.json');
      }
    });

    it('documents the single-runner shared --intent-store invariant in --help output', async () => {
      const stdoutChunks: string[] = [];
      const result = await runOriginAttestCli(['--help'], {
        writeStdout: chunk => {
          stdoutChunks.push(chunk);
        },
      });
      assert.equal(result, null);
      const help = stdoutChunks.join('');
      assert.match(help, /Single-runner shared --intent-store/i);
      assert.match(help, /separate hosts or separate store paths are UNSUPPORTED/i);
      assert.match(help, /--reconcile.*--intent-store/i);
    });

    it('fails fast in runProductOriginAttestations when reconcile is enabled without an intent store', async () => {
      const mockRepoNoIntent = createMockRepository({
        candidates: [],
        intentStore: null,
      });

      await assert.rejects(
        () =>
          runProductOriginAttestations(
            { chain: 'testnet', reconcile: true, now: FIXED_NOW_SEC },
            { repository: mockRepoNoIntent.repository }
          ),
        /Durable intent store \(listOpenIntents\) is required when --reconcile is enabled/
      );

      await assert.rejects(
        () =>
          runProductOriginAttestations(
            { chain: 'testnet', reconcile: true, apply: true, expect: 0, now: FIXED_NOW_SEC },
            { repository: mockRepoNoIntent.repository, transport: createMockTransport().transport }
          ),
        /Durable intent store \(listOpenIntents\) is required when --reconcile is enabled/
      );

      // Mainnet without schemaUid must also fail fast on --reconcile dry-run
      const mockRepoMainnet = createMockRepository({ candidates: [] });
      await assert.rejects(
        () =>
          runProductOriginAttestations(
            { chain: 'mainnet', reconcile: true, now: FIXED_NOW_SEC },
            { repository: mockRepoMainnet.repository }
          ),
        /Cannot --reconcile on DOS Chain mainnet \(7979\) without a registered 32-byte schemaUid/
      );
    });

    it('reports out-of-scope open intents and emits warnings on filtered non-reconcile dry-run and apply runs', async () => {
      const candidateInScope = makeValidCandidate({
        masterProductId: MASTER_ID_1,
        slug: 'in-scope-product',
      });
      const outOfScopeCandidateA = makeValidCandidate({
        masterProductId: MASTER_ID_2,
        slug: 'out-of-scope-a',
      });
      const outOfScopeCandidateB = makeValidCandidate({
        masterProductId: MASTER_ID_3,
        slug: 'out-of-scope-b',
      });

      const outPlan = planProductOriginAttestations([outOfScopeCandidateA, outOfScopeCandidateB], {
        chain: 'testnet',
        now: FIXED_NOW_SEC,
      });
      const actA = outPlan.actions.find(a => a.masterProductId === MASTER_ID_2)!;
      const actB = outPlan.actions.find(a => a.masterProductId === MASTER_ID_3)!;

      const intentStore = new Map<string, PersistedAttestationIntent>([
        [
          `3939:${TESTNET_SCHEMA_UID}:${MASTER_ID_3}`,
          {
            chainId: 3939,
            schemaUid: TESTNET_SCHEMA_UID,
            masterProductId: MASTER_ID_3,
            refUid: ZERO_BYTES32,
            latestAttestationUid: ZERO_BYTES32,
            contentFingerprint: actB.contentFingerprint,
            idempotencyKey: actB.idempotencyKey,
            evidenceBundleHash: actB.built.payload.certBundleHash,
            canonicalJcsJson: actB.built.canonicalJcsJson,
            expirationTime: actB.built.easHeader.expirationTime,
            encodedData: actB.encodedData,
            calldata: actB.calldata!,
            payload: actB.built.payload,
          },
        ],
        [
          `3939:${TESTNET_SCHEMA_UID}:${MASTER_ID_2}`,
          {
            chainId: 3939,
            schemaUid: TESTNET_SCHEMA_UID,
            masterProductId: MASTER_ID_2,
            refUid: ZERO_BYTES32,
            latestAttestationUid: ZERO_BYTES32,
            contentFingerprint: actA.contentFingerprint,
            idempotencyKey: actA.idempotencyKey,
            evidenceBundleHash: actA.built.payload.certBundleHash,
            canonicalJcsJson: actA.built.canonicalJcsJson,
            expirationTime: actA.built.easHeader.expirationTime,
            encodedData: actA.encodedData,
            calldata: actA.calldata!,
            payload: actA.built.payload,
          },
        ],
      ]);

      const mockRepo = createMockRepository({
        candidates: [candidateInScope],
        intentStore,
      });
      const mockTransport = createMockTransport();

      // 1. Dry-run filtered batch surfaces out-of-scope open intents & warning
      const dryReport = await runProductOriginAttestations(
        {
          chain: 'testnet',
          onlySlugs: ['in-scope-product'],
          now: FIXED_NOW_SEC,
        },
        { repository: mockRepo.repository }
      );
      assert.equal(dryReport.status, 'ok');
      assert.equal(dryReport.counts.open_intents_outside_scope, 2);
      assert.deepEqual(dryReport.open_intents_outside_scope, [
        { master_product_id: MASTER_ID_2, idempotency_key: actA.idempotencyKey },
        { master_product_id: MASTER_ID_3, idempotency_key: actB.idempotencyKey },
      ]);
      assert.equal(dryReport.warnings.length, 1);
      assert.match(dryReport.warnings[0]!, /2 unresolved open intent\(s\) outside/);
      assert.match(dryReport.warnings[0]!, /--reconcile --intent-store/);

      // 2. Apply filtered batch executes in-scope product while still reporting out-of-scope intents (never dropping or clearing them)
      const applyReport = await runProductOriginAttestations(
        {
          chain: 'testnet',
          onlySlugs: ['in-scope-product'],
          apply: true,
          expect: 1,
          now: FIXED_NOW_SEC,
        },
        { repository: mockRepo.repository, transport: mockTransport.transport }
      );
      assert.equal(applyReport.status, 'ok');
      assert.equal(applyReport.executed.length, 1);
      assert.equal(applyReport.counts.open_intents_outside_scope, 2);
      assert.deepEqual(applyReport.open_intents_outside_scope, [
        { master_product_id: MASTER_ID_2, idempotency_key: actA.idempotencyKey },
        { master_product_id: MASTER_ID_3, idempotency_key: actB.idempotencyKey },
      ]);
      assert.equal(applyReport.warnings.length, 1);
      assert.equal(intentStore.size, 2); // Out-of-scope intents preserved for --reconcile

      // 3. CLI runner writes warning to stderr while keeping stdout valid JSON
      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      const cliReport = await runOriginAttestCli(
        [
          '--chain',
          'testnet',
          '--only',
          'in-scope-product',
          '--intent-store',
          '/var/lib/rate/intents.json',
          '--compact',
        ],
        {
          createRepository: async () => mockRepo.repository,
          writeStdout: chunk => {
            stdoutChunks.push(chunk);
          },
          writeStderr: chunk => {
            stderrChunks.push(chunk);
          },
          env: { DOS_CHAIN_ORG_ID: DOS_ORG_ID },
          now: () => FIXED_NOW_DATE,
        }
      );
      assert.ok(cliReport !== null && cliReport.workflow === 'attest');
      assert.equal(cliReport.counts.open_intents_outside_scope, 2);
      const parsedStdout = JSON.parse(stdoutChunks.join('')) as {
        counts: { open_intents_outside_scope: number };
        open_intents_outside_scope: Array<{ master_product_id: string; idempotency_key: string }>;
        warnings: string[];
      };
      assert.equal(parsedStdout.counts.open_intents_outside_scope, 2);
      assert.equal(parsedStdout.open_intents_outside_scope.length, 2);
      assert.equal(parsedStdout.warnings.length, 1);
      assert.equal(stderrChunks.length, 1);
      assert.match(stderrChunks[0]!, /origin:attest warning:.*2 unresolved open intent/);
    });

    it('runs CLI dry-run without ever calling createTransport', async () => {
      let transportCreated = false;
      const stdoutChunks: string[] = [];
      const mockRepo = createMockRepository({ candidates: [makeValidCandidate()] });

      const report = await runOriginAttestCli(['--chain', 'testnet', '--compact'], {
        createRepository: async () => mockRepo.repository,
        createTransport: async () => {
          transportCreated = true;
          return createMockTransport().transport;
        },
        writeStdout: chunk => {
          stdoutChunks.push(chunk);
        },
        env: { DOS_CHAIN_ORG_ID: DOS_ORG_ID },
        now: () => FIXED_NOW_DATE,
      });

      assert.equal(transportCreated, false);
      assert.ok(report !== null);
      assert.equal(report.mode, 'dry_run');
      assert.equal(stdoutChunks.length, 1);
    });

    it('is safe on import and sanitizes secrets in error messages', () => {
      const thisFile = fileURLToPath(import.meta.url);
      assert.equal(
        isOriginAttestDirectExecution(thisFile, pathToFileURL(path.resolve(thisFile)).href),
        true
      );
      assert.equal(isOriginAttestDirectExecution(undefined), false);

      const sanitized = sanitizeAttestationErrorMessage(
        new Error('failed with dos_secret_token_123456 and admin@rate.vn'),
        ['dos_secret_token_123456']
      );
      assert.ok(!sanitized.includes('dos_secret_token_123456'));
      assert.ok(!sanitized.includes('admin@rate.vn'));
    });

    it('createSupabaseOriginAttestationRepository fans out item-only certs without leaking sibling variant certs', async () => {
      const sharedItemId = '55555555-5555-4555-8555-555555555555';
      const tables: Record<string, Array<Record<string, unknown>>> = {
        master_products: [
          {
            id: MASTER_ID_1,
            slug: 'phone-128gb',
            entity_type: 'product',
            status: 'published',
            category_id: null,
            item_id: sharedItemId,
          },
          {
            id: MASTER_ID_2,
            slug: 'phone-256gb',
            entity_type: 'product',
            status: 'published',
            category_id: null,
            item_id: sharedItemId,
          },
        ],
        product_origin_profiles: [],
        product_identifiers: [],
        product_attestations: [],
        product_certifications: [
          {
            id: 'cert-v1-only',
            master_product_id: MASTER_ID_1,
            item_id: sharedItemId,
            cert_type: 'vn_cr_ict',
            cert_number: 'V1-ONLY-001',
            issuing_authority: 'VNTA',
            verification_status: 'authority_matched',
            provenance: 'regulatory_registry',
            holder_name: null,
            issued_at: null,
            expires_at: '2028-06-01',
            official_lookup_url: null,
          },
          {
            id: 'cert-item-shared',
            master_product_id: null,
            item_id: sharedItemId,
            cert_type: 'vn_energy_label',
            cert_number: 'ITEM-SHARED-002',
            issuing_authority: 'MOIT',
            verification_status: 'brand_attested',
            provenance: 'brand_official',
            holder_name: null,
            issued_at: null,
            expires_at: '2028-06-01',
            official_lookup_url: null,
          },
        ],
      };

      const makeBuilder = (tableName: string) => {
        let rows = [...(tables[tableName] ?? [])];
        const builder: Record<string, unknown> = {
          select() {
            return builder;
          },
          eq(col: string, val: unknown) {
            rows = rows.filter(r => r[col] === val);
            return builder;
          },
          in(col: string, vals: unknown[]) {
            rows = rows.filter(r => vals.includes(r[col]));
            return builder;
          },
          order() {
            return builder;
          },
          range(from: number, to: number) {
            return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
          },
        };
        return builder;
      };

      const fakeClient = {
        schema() {
          return {
            from(tableName: string) {
              return makeBuilder(tableName);
            },
          };
        },
      };

      const repo = createSupabaseOriginAttestationRepository(
        fakeClient as unknown as Parameters<typeof createSupabaseOriginAttestationRepository>[0]
      );
      const fetched = await repo.fetchCandidates({ chainId: 3939, limit: 10 });
      const v1 = fetched.find(c => c.masterProductId === MASTER_ID_1)!;
      const v2 = fetched.find(c => c.masterProductId === MASTER_ID_2)!;

      assert.deepEqual(v1.certifications.map(c => c.certNumber).sort(), [
        'ITEM-SHARED-002',
        'V1-ONLY-001',
      ]);
      assert.deepEqual(
        v2.certifications.map(c => c.certNumber),
        ['ITEM-SHARED-002']
      );
    });

    it('createSupabaseOriginAttestationRepository chunks >150 onlySlugs and secondary .in() filters to <= 100 items and merges deterministically (DOS/Rate#4898)', async () => {
      const total = 175;
      // Interleave IDs so later slug chunks contain smaller master_product IDs than earlier chunks.
      const masterRows = Array.from({ length: total }, (_, idx) => {
        const rev = total - 1 - idx;
        return {
          id: `00000000-0000-4000-8000-${String(rev + 1).padStart(12, '0')}`,
          slug: `product-slug-${String(idx + 1).padStart(3, '0')}`,
          entity_type: 'product',
          status: 'published',
          category_id: null,
          item_id: `10000000-0000-4000-8000-${String(rev + 1).padStart(12, '0')}`,
        };
      });
      const tables: Record<string, Array<Record<string, unknown>>> = {
        master_products: masterRows,
        product_origin_profiles: [],
        product_identifiers: [],
        product_attestations: [],
        product_certifications: [],
      };
      const inCalls: Array<{ table: string; col: string; size: number }> = [];

      const makeBuilder = (tableName: string) => {
        let rows = [...(tables[tableName] ?? [])];
        let rangeBounds: [number, number] | null = null;
        const builder: Record<string, unknown> = {
          select() {
            return builder;
          },
          eq(col: string, val: unknown) {
            rows = rows.filter(r => r[col] === val);
            return builder;
          },
          gt(col: string, val: unknown) {
            rows = rows.filter(r => String(r[col]) > String(val));
            return builder;
          },
          in(col: string, vals: unknown[]) {
            inCalls.push({ table: tableName, col, size: vals.length });
            rows = rows.filter(r => vals.includes(r[col]));
            return builder;
          },
          order(col: string, opts?: { ascending?: boolean }) {
            const asc = opts?.ascending !== false;
            rows.sort((a, b) => {
              const av = String(a[col] ?? '');
              const bv = String(b[col] ?? '');
              return asc ? (av < bv ? -1 : av > bv ? 1 : 0) : av > bv ? -1 : av < bv ? 1 : 0;
            });
            return builder;
          },
          range(from: number, to: number) {
            rangeBounds = [from, to];
            return builder;
          },
          then(resolve: (value: { data: Array<Record<string, unknown>>; error: null }) => unknown) {
            const page = rangeBounds ? rows.slice(rangeBounds[0], rangeBounds[1] + 1) : rows;
            return Promise.resolve({ data: page, error: null }).then(resolve);
          },
        };
        return builder;
      };

      const fakeClient = {
        schema() {
          return {
            from(tableName: string) {
              return makeBuilder(tableName);
            },
          };
        },
      };

      const repo = createSupabaseOriginAttestationRepository(
        fakeClient as unknown as Parameters<typeof createSupabaseOriginAttestationRepository>[0]
      );
      const slugsWithDuplicates = [
        ...masterRows.map(r => r.slug),
        masterRows[0]!.slug,
        masterRows[120]!.slug,
      ];

      const fetched = await repo.fetchCandidates({
        chainId: 3939,
        limit: 500,
        onlySlugs: slugsWithDuplicates,
      });

      const slugInCalls = inCalls.filter(c => c.table === 'master_products' && c.col === 'slug');
      assert.equal(slugInCalls.length, 2, '175 unique slugs should split into 2 chunks');
      assert.ok(inCalls.length > 2, 'secondary tables should also be queried via .in()');
      for (const call of inCalls) {
        assert.ok(
          call.size > 0 && call.size <= 100,
          `expected every .in() call to have <= 100 items, got ${call.size} on ${call.table}.${call.col}`
        );
      }

      assert.equal(fetched.length, total);
      const expectedSortedIds = masterRows.map(r => r.id).sort();
      assert.deepEqual(
        fetched.map(c => c.masterProductId),
        expectedSortedIds
      );

      // Verify --limit applies after global deterministic id sorting across chunks.
      inCalls.length = 0;
      const limited = await repo.fetchCandidates({
        chainId: 3939,
        limit: 50,
        onlySlugs: slugsWithDuplicates,
      });
      assert.equal(limited.length, 50);
      assert.deepEqual(
        limited.map(c => c.masterProductId),
        expectedSortedIds.slice(0, 50)
      );
      for (const call of inCalls) {
        assert.ok(call.size <= 100);
      }
    });
  });
});
