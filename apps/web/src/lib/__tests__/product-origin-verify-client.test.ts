import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDosChainAttestationUrl,
  buildDosChainTxUrl,
  buildDosChainVerifyApiUrl,
  buildOriginEvidencePath,
  buildUnavailableOriginProofResult,
  cleanOptionalTimestamp,
  computeMasterProductHashBrowser,
  DOS_CHAIN_MAINNET_CONFIG,
  DOS_CHAIN_TESTNET_CONFIG,
  DOS_CHAIN_VERIFY_ORIGIN,
  MAX_REFRESH_LOOKUP_GTIN_CANDIDATES,
  normalizeProductAttestationSummary,
  RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION,
  RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
  refreshAttestationSummaryFromOriginLookup,
  resolveRefreshedAttestationSummary,
  selectRefreshLookupGtin,
  selectRefreshLookupGtins,
  verifyOriginProofClient,
  type ProductAttestationSummary,
} from '@/lib/product-origin-verify-client';
import {
  DOS_CHAIN_MAINNET_CONFIG as ATTESTATION_MAINNET_CONFIG,
  DOS_CHAIN_TESTNET_CONFIG as ATTESTATION_TESTNET_CONFIG,
  buildOriginAttestationPayload,
  computeMasterProductHash,
} from '@/lib/product-origin-attestation';

const MASTER_PRODUCT_ID = '22222222-2222-4222-8222-222222222221';
const GTIN13 = '8934563138165';
const GTIN14 = '08934563138165';
const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c' as const;
const SAMPLE_TX_HASH =
  '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f' as const;
const SAMPLE_SCHEMA_UID =
  '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001' as const;
const PINNED_TESTNET_SCHEMA_UID =
  '0x3d3991323a7deff5d6f4f856145e952ca135a7d5c10b974a2ad80d2f2c6758f2' as const;
const NOW_MS = Date.parse('2026-12-19T12:00:00Z');
const FUTURE_EXPIRES_AT = '2027-12-19T00:00:00Z';
const PAST_EXPIRES_AT = '2026-12-01T00:00:00Z';

function buildFixture(overrides?: {
  readonly chainId?: 7979 | 3939;
  readonly summary?: Partial<ProductAttestationSummary>;
  readonly attestationPayload?: Record<string, unknown>;
  readonly attestationHttpStatus?: number;
  readonly evidenceHttpStatus?: number;
  readonly evidenceBodyOverride?: string;
  readonly evidenceShaHeaderOverride?: string | null;
}) {
  const chainId = overrides?.chainId ?? 7979;
  const cfg =
    chainId === 3939 ? DOS_CHAIN_TESTNET_CONFIG : DOS_CHAIN_MAINNET_CONFIG;
  const built = buildOriginAttestationPayload({
    masterProductId: MASTER_PRODUCT_ID,
    dosOrgId: '33333333-3333-4333-8333-333333333331',
    gtin14: GTIN13,
    originCountry: 'CN',
    verifierTier: 1,
    verifiedAt: Math.floor(NOW_MS / 1000) - 3600,
    expirationTime: Math.floor(Date.parse(FUTURE_EXPIRES_AT) / 1000),
    now: Math.floor(NOW_MS / 1000),
    certifications: [
      {
        certType: 'vn_cr_ict',
        certNumber: 'A0123456789',
        issuingAuthority: 'VNTA',
        issuedAt: '2026-09-10',
        expiresAt: '2029-09-10',
        officialLookupUrl: 'https://vnta.gov.vn/lookup',
        verificationStatus: 'authority_matched',
        provenance: 'regulatory_registry',
      },
    ],
  });
  const jcs = {
    canonicalJson: built.canonicalJcsJson,
    sha256Hex: built.payload.certBundleHash,
  };
  const masterProductHash = built.payload.masterProductHash;

  const defaultSchemaUid = cfg.registeredSchemaUid ?? SAMPLE_SCHEMA_UID;

  const summary: ProductAttestationSummary = {
    attestationUid: SAMPLE_UID,
    chainId,
    schemaUid: defaultSchemaUid,
    evidenceBundleHash: jcs.sha256Hex,
    txHash: SAMPLE_TX_HASH,
    verifierTier: 1,
    activeCertCount: 1,
    status: 'active',
    revokedAt: null,
    revocationReason: null,
    supersededByUid: null,
    expiresAt: FUTURE_EXPIRES_AT,
    ...overrides?.summary,
  };

  const attestationPayload: Record<string, unknown> = {
    uid: SAMPLE_UID,
    status: 'valid',
    schemaUid: defaultSchemaUid,
    schemaString: RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION,
    attester: cfg.contracts.DOSAttester,
    recipient: '0x0000000000000000000000000000000000000000',
    revocable: true,
    revocationTime: null,
    expirationTime: FUTURE_EXPIRES_AT,
    timeCreated: '2026-12-18T00:05:00Z',
    decodedPayload: {
      masterProductHash,
      gtin14: GTIN14,
      originCountry: 'CN',
      verifierTier: 1,
      activeCertCount: 1,
      certBundleHash: jcs.sha256Hex,
      verifiedAt: 1797552000,
    },
    links: {
      easContract: `${cfg.explorerUrl}/address/${cfg.contracts.EAS}`,
      attester: `${cfg.explorerUrl}/address/${cfg.contracts.DOSAttester}`,
      recipient: null,
      schemaRegistry: `${cfg.explorerUrl}/address/${cfg.contracts.SchemaRegistry}`,
    },
    ...overrides?.attestationPayload,
  };

  const requestedUrls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    requestedUrls.push(urlStr);

    if (urlStr.startsWith(`${DOS_CHAIN_VERIFY_ORIGIN}/api/v1/attestation`)) {
      return new Response(JSON.stringify(attestationPayload), {
        status: overrides?.attestationHttpStatus ?? 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (urlStr.includes('/api/v1/rate/origin-evidence/')) {
      const headers = new Headers({
        'Content-Type': 'application/json; charset=utf-8',
      });
      const shaHeader =
        overrides?.evidenceShaHeaderOverride !== undefined
          ? overrides.evidenceShaHeaderOverride
          : jcs.sha256Hex;
      if (shaHeader !== null) {
        headers.set('X-Content-SHA256', shaHeader);
      }
      return new Response(
        overrides?.evidenceBodyOverride ?? jcs.canonicalJson,
        {
          status: overrides?.evidenceHttpStatus ?? 200,
          headers,
        }
      );
    }

    return new Response('Not found', { status: 404 });
  }) as typeof fetch;

  return { summary, jcs, masterProductHash, fetchImpl, requestedUrls };
}

describe('product-origin-verify-client (DOS/Rate#4365)', () => {
  it('computes identical Keccak-256 masterProductHash in pure TS browser helper as Node helper', () => {
    for (const id of [
      MASTER_PRODUCT_ID,
      '00000000-0000-4000-8000-000000000001',
      'a1b2c3d4-e5f6-4789-abcd-ef0123456789',
    ]) {
      assert.equal(
        computeMasterProductHashBrowser(id),
        computeMasterProductHash(id)
      );
    }
    assert.equal(computeMasterProductHashBrowser('not-a-uuid'), null);
  });

  it('builds deterministic DOS Chain verify API, explorer, tx, and evidence URLs for mainnet and testnet', () => {
    assert.equal(
      buildDosChainVerifyApiUrl(SAMPLE_UID, 'mainnet'),
      `https://doschain.com/api/v1/attestation?uid=${SAMPLE_UID}&network=mainnet`
    );
    assert.equal(
      buildDosChainVerifyApiUrl(SAMPLE_UID, 'testnet'),
      `https://doschain.com/api/v1/attestation?uid=${SAMPLE_UID}&network=testnet`
    );
    assert.equal(
      buildDosChainAttestationUrl(SAMPLE_UID, 'mainnet'),
      `https://doschain.com/attestation/${SAMPLE_UID}`
    );
    assert.equal(
      buildDosChainAttestationUrl(SAMPLE_UID, 'testnet'),
      `https://doschain.com/attestation/${SAMPLE_UID}`
    );
    assert.equal(
      buildDosChainTxUrl(SAMPLE_TX_HASH, 'mainnet'),
      `https://doscan.io/tx/${SAMPLE_TX_HASH}`
    );
    assert.equal(
      buildDosChainTxUrl(SAMPLE_TX_HASH, 'testnet'),
      `https://test.doscan.io/tx/${SAMPLE_TX_HASH}`
    );
    assert.equal(
      buildOriginEvidencePath(SAMPLE_UID, 'mainnet'),
      `/api/v1/rate/origin-evidence/${SAMPLE_UID}.json?chain=mainnet`
    );
    assert.equal(
      buildOriginEvidencePath(SAMPLE_UID, 'testnet'),
      `/api/v1/rate/origin-evidence/${SAMPLE_UID}.json?chain=testnet`
    );
  });

  it('normalizes snake_case and camelCase summaries and promotes expired active rows to expired', () => {
    const normalized = normalizeProductAttestationSummary(
      {
        attestation_uid: `0x${SAMPLE_UID.slice(2).toUpperCase()}`,
        chain_id: 7979,
        schema_uid: SAMPLE_SCHEMA_UID,
        evidence_bundle_hash: SAMPLE_SCHEMA_UID,
        tx_hash: SAMPLE_TX_HASH,
        verifier_tier: 1,
        active_cert_count: 2,
        status: 'active',
        revoked_at: null,
        revocation_reason: null,
        superseded_by_uid: null,
        expires_at: PAST_EXPIRES_AT,
      },
      NOW_MS
    );
    assert.ok(normalized);
    assert.equal(normalized.attestationUid, SAMPLE_UID);
    assert.equal(normalized.status, 'expired');

    // Rejects invalid chain_id or missing hashes
    assert.equal(
      normalizeProductAttestationSummary({
        attestation_uid: SAMPLE_UID,
        chain_id: 1,
        schema_uid: SAMPLE_SCHEMA_UID,
        evidence_bundle_hash: SAMPLE_SCHEMA_UID,
        tx_hash: SAMPLE_TX_HASH,
        verifier_tier: 1,
        active_cert_count: 0,
        status: 'active',
      }),
      null
    );
  });

  it('verifies a valid active mainnet proof and a valid active testnet proof end-to-end', async () => {
    for (const chainId of [7979, 3939] as const) {
      const fx = buildFixture({ chainId });
      const res = await verifyOriginProofClient({
        summary: fx.summary,
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: GTIN13,
        fetchImpl: fx.fetchImpl,
        nowMs: NOW_MS,
      });

      assert.equal(res.status, 'verified');
      assert.equal(res.ok, true);
      assert.equal(res.reason, null);
      assert.equal(res.chainId, chainId);
      assert.equal(res.network, chainId === 3939 ? 'testnet' : 'mainnet');
      assert.equal(res.computedSha256, fx.jcs.sha256Hex);
      assert.equal(res.onChainCertBundleHash, fx.jcs.sha256Hex);
      assert.equal(res.gtin14, GTIN14);
      assert.equal(res.originCountry, 'CN');
      assert.equal(res.evidenceCertificationsCount, 1);
      assert.equal(fx.requestedUrls.length, 2);
      assert.ok(
        fx.requestedUrls[0]!.includes(
          `network=${chainId === 3939 ? 'testnet' : 'mainnet'}`
        )
      );
      assert.ok(
        fx.requestedUrls[1]!.includes(
          `chain=${chainId === 3939 ? 'testnet' : 'mainnet'}`
        )
      );
    }
  });

  it('fails closed (BUNDLE_HASH_MISMATCH) when raw JCS evidence bytes are tampered even by 1 whitespace byte', async () => {
    const fx = buildFixture();
    const tampered = buildFixture({
      evidenceBodyOverride: `${fx.jcs.canonicalJson} `,
      // Even if a tampered server lies in X-Content-SHA256, Web Crypto SHA-256 over raw bytes catches it!
      evidenceShaHeaderOverride: fx.jcs.sha256Hex,
    });
    const res = await verifyOriginProofClient({
      summary: tampered.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: tampered.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(res.status, 'mismatch');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'BUNDLE_HASH_MISMATCH');
    assert.notEqual(res.computedSha256, res.onChainCertBundleHash);
  });

  it('fails closed (BUNDLE_HASH_MISMATCH) when X-Content-SHA256 header disagrees with computed bytes', async () => {
    const fx = buildFixture({
      evidenceShaHeaderOverride:
        '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    const res = await verifyOriginProofClient({
      summary: fx.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: fx.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(res.status, 'mismatch');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'BUNDLE_HASH_MISMATCH');
  });

  it('fails closed (CHAIN_MISMATCH) on wrong chainId, wrong EAS link, or missing chain proof', async () => {
    // 1. Explicit wrong chainId (e.g. testnet proof served for mainnet summary)
    const wrongChainId = buildFixture({
      chainId: 7979,
      attestationPayload: { chainId: 3939 },
    });
    const res1 = await verifyOriginProofClient({
      summary: wrongChainId.summary,
      fetchImpl: wrongChainId.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(res1.status, 'mismatch');
    assert.equal(res1.reason, 'CHAIN_MISMATCH');

    // 2. Wrong links.easContract (pointing at testnet explorer for mainnet summary)
    const wrongEasLink = buildFixture({
      chainId: 7979,
      attestationPayload: {
        links: {
          easContract: `${DOS_CHAIN_TESTNET_CONFIG.explorerUrl}/address/${DOS_CHAIN_TESTNET_CONFIG.contracts.EAS}`,
        },
      },
    });
    const res2 = await verifyOriginProofClient({
      summary: wrongEasLink.summary,
      fetchImpl: wrongEasLink.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(res2.status, 'mismatch');
    assert.equal(res2.reason, 'CHAIN_MISMATCH');

    // 3. Neither chainId nor links.easContract present -> fail-closed!
    const missingChainProof = buildFixture({
      chainId: 7979,
      attestationPayload: { links: {} },
    });
    const res3 = await verifyOriginProofClient({
      summary: missingChainProof.summary,
      fetchImpl: missingChainProof.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(res3.status, 'mismatch');
    assert.equal(res3.reason, 'CHAIN_MISMATCH');
  });

  it('fails closed (ATTESTER_MISMATCH) when attester is not the canonical DOSAttester address', async () => {
    const fx = buildFixture({
      attestationPayload: {
        attester: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      },
    });
    const res = await verifyOriginProofClient({
      summary: fx.summary,
      fetchImpl: fx.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(res.status, 'mismatch');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'ATTESTER_MISMATCH');
  });

  it('fails closed (SCHEMA_MISMATCH) when schemaUid or schemaString mismatches', async () => {
    const badSchemaUid = buildFixture({
      attestationPayload: {
        schemaUid:
          '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
      },
    });
    const res1 = await verifyOriginProofClient({
      summary: badSchemaUid.summary,
      fetchImpl: badSchemaUid.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(res1.status, 'mismatch');
    assert.equal(res1.reason, 'SCHEMA_MISMATCH');

    const badSchemaString = buildFixture({
      attestationPayload: {
        schemaString: 'string fakeSchema',
      },
    });
    const res2 = await verifyOriginProofClient({
      summary: badSchemaString.summary,
      fetchImpl: badSchemaString.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(res2.status, 'mismatch');
    assert.equal(res2.reason, 'SCHEMA_MISMATCH');
  });

  it('fails closed on MASTER_PRODUCT_HASH_MISMATCH and GTIN_MISMATCH (wrong product proof replay)', async () => {
    const fx = buildFixture();

    const wrongProduct = await verifyOriginProofClient({
      summary: fx.summary,
      expectedMasterProductId: '99999999-9999-4999-8999-999999999999',
      expectedGtin: GTIN13,
      fetchImpl: fx.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(wrongProduct.status, 'mismatch');
    assert.equal(wrongProduct.reason, 'MASTER_PRODUCT_HASH_MISMATCH');

    const wrongGtin = await verifyOriginProofClient({
      summary: fx.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: '8934588012112',
      fetchImpl: fx.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(wrongGtin.status, 'mismatch');
    assert.equal(wrongGtin.reason, 'GTIN_MISMATCH');

    // Multi-GTIN product: succeeds when attested GTIN is the 2nd identifier in expectedGtins
    const multiGtinMatch = await verifyOriginProofClient({
      summary: fx.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: ['8934588012112', GTIN13],
      fetchImpl: fx.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(multiGtinMatch.status, 'verified');
    assert.equal(multiGtinMatch.ok, true);

    // Multi-GTIN product: fails closed when NONE of expectedGtins match on-chain GTIN
    const multiGtinMiss = await verifyOriginProofClient({
      summary: fx.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: ['8934588012112', '036000291452'],
      fetchImpl: fx.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(multiGtinMiss.status, 'mismatch');
    assert.equal(multiGtinMiss.reason, 'GTIN_MISMATCH');

    // Sibling GTIN scan on /inspect (bound on expectedMasterProductId without expectedGtin): succeeds
    const masterIdOnly = await verifyOriginProofClient({
      summary: fx.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      fetchImpl: fx.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(masterIdOnly.status, 'verified');
    assert.equal(masterIdOnly.ok, true);
  });

  it('fails closed (SUMMARY_MISMATCH) when DB summary verifierTier or activeCertCount disagrees with on-chain truth', async () => {
    const wrongTier = buildFixture({
      summary: { verifierTier: 2 },
    });
    const r1 = await verifyOriginProofClient({
      summary: wrongTier.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      fetchImpl: wrongTier.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(r1.status, 'mismatch');
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'SUMMARY_MISMATCH');

    const wrongCertCount = buildFixture({
      summary: { activeCertCount: 3 },
    });
    const r2 = await verifyOriginProofClient({
      summary: wrongCertCount.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      fetchImpl: wrongCertCount.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(r2.status, 'mismatch');
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, 'SUMMARY_MISMATCH');
  });

  it('fails closed on ONCHAIN_REVOKED, DB_REGULATORY_REVOKED, DB_SUPERSEDED, and ONCHAIN_EXPIRED', async () => {
    // 1. On-chain revoked
    const onChainRevoked = buildFixture({
      attestationPayload: {
        status: 'revoked',
        revocationTime: '2026-12-19T01:00:00Z',
      },
    });
    const r1 = await verifyOriginProofClient({
      summary: onChainRevoked.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: onChainRevoked.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(r1.status, 'revoked');
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'ONCHAIN_REVOKED');

    // 2. DB regulatory_revoked even when on-chain still reports valid (e.g. during on-chain pause)
    const dbRevoked = buildFixture({
      summary: {
        status: 'regulatory_revoked',
        revokedAt: '2026-12-19T01:30:00Z',
        revocationReason: 'regulatory_revoked',
      },
    });
    const r2 = await verifyOriginProofClient({
      summary: dbRevoked.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: dbRevoked.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(r2.status, 'revoked');
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, 'DB_REGULATORY_REVOKED');

    // 3. DB superseded
    const dbSuperseded = buildFixture({
      summary: {
        status: 'superseded',
        revocationReason: 'superseded',
        supersededByUid:
          '0x22223333444455556666777788889999aaaabbbbccccddddeeeeffff00001111',
      },
    });
    const r3 = await verifyOriginProofClient({
      summary: dbSuperseded.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: dbSuperseded.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(r3.status, 'revoked');
    assert.equal(r3.ok, false);
    assert.equal(r3.reason, 'DB_SUPERSEDED');

    // 4. On-chain expired
    const expired = buildFixture({
      attestationPayload: {
        status: 'expired',
        expirationTime: PAST_EXPIRES_AT,
      },
    });
    const r4 = await verifyOriginProofClient({
      summary: expired.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: expired.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(r4.status, 'expired');
    assert.equal(r4.ok, false);
    assert.equal(r4.reason, 'ONCHAIN_EXPIRED');
  });

  it('fails closed on 404/not_found, HTTP 503, network failure, and missing Web Crypto', async () => {
    // 1. 404 from DOS Chain API -> ATTESTATION_NOT_FOUND
    const notFound = buildFixture({
      attestationHttpStatus: 404,
      attestationPayload: { status: 'not_found' },
    });
    const r1 = await verifyOriginProofClient({
      summary: notFound.summary,
      fetchImpl: notFound.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(r1.status, 'mismatch');
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'ATTESTATION_NOT_FOUND');

    // 2. 503 from DOS Chain API -> unavailable / ATTESTATION_HTTP_ERROR
    const unavailable = buildFixture({ attestationHttpStatus: 503 });
    const r2 = await verifyOriginProofClient({
      summary: unavailable.summary,
      fetchImpl: unavailable.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(r2.status, 'unavailable');
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, 'ATTESTATION_HTTP_ERROR');

    // 3. Network error -> unavailable / NETWORK_ERROR
    const base = buildFixture();
    const r3 = await verifyOriginProofClient({
      summary: base.summary,
      fetchImpl: (async () => {
        throw new Error('Failed to fetch');
      }) as typeof fetch,
      nowMs: NOW_MS,
    });
    assert.equal(r3.status, 'unavailable');
    assert.equal(r3.ok, false);
    assert.equal(r3.reason, 'NETWORK_ERROR');

    // 4. Missing Web Crypto -> unavailable / CRYPTO_UNAVAILABLE
    const r4 = await verifyOriginProofClient({
      summary: base.summary,
      fetchImpl: base.fetchImpl,
      subtleImpl: undefined as unknown as Pick<SubtleCrypto, 'digest'>,
      nowMs: NOW_MS,
    });
    // Node 24 has globalThis.crypto.subtle; explicitly pass broken subtleImpl to test guard
    assert.equal(r4.status, 'verified');
    const r5 = await verifyOriginProofClient({
      summary: base.summary,
      fetchImpl: base.fetchImpl,
      subtleImpl: {
        digest: async () => new ArrayBuffer(16), // wrong digest length
      },
      nowMs: NOW_MS,
    });
    assert.equal(r5.status, 'unavailable');
    assert.equal(r5.reason, 'CRYPTO_UNAVAILABLE');
  });

  it('ignores numeric "0" EAS sentinel timestamps and prioritizes on-chain revocation over DB summary drift', async () => {
    const sentinel = buildFixture({
      attestationPayload: {
        revocationTime: '0',
        expirationTime: '0',
      },
    });
    const r1 = await verifyOriginProofClient({
      summary: sentinel.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: sentinel.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(r1.status, 'verified');
    assert.equal(r1.ok, true);
    assert.equal(r1.revocationTime, null);
    assert.equal(r1.expirationTime, null);

    const revokedWithDriftedSummary = buildFixture({
      attestationPayload: {
        status: 'revoked',
        revocationTime: '2026-04-12T01:00:00.000Z',
      },
      summary: {
        activeCertCount: 2,
      },
    });
    const r2 = await verifyOriginProofClient({
      summary: revokedWithDriftedSummary.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: revokedWithDriftedSummary.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(r2.status, 'revoked');
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, 'ONCHAIN_REVOKED');
  });

  it('parses native EAS uint64 unix-second numeric strings and numbers in cleanOptionalTimestamp and verifyOriginProofClient (DOS/Rate#4374)', async () => {
    assert.equal(cleanOptionalTimestamp('0'), null);
    assert.equal(cleanOptionalTimestamp(0), null);
    assert.equal(cleanOptionalTimestamp(-100), null);
    assert.equal(cleanOptionalTimestamp('-100'), null);
    // Reject 13-digit millisecond timestamps so they never fail open on expiry
    assert.equal(cleanOptionalTimestamp('1797642000000'), null);
    assert.equal(cleanOptionalTimestamp(1797642000000), null);
    assert.equal(cleanOptionalTimestamp('999999999999999'), null);
    assert.equal(cleanOptionalTimestamp('not-a-timestamp'), null);
    assert.equal(
      cleanOptionalTimestamp('1797642000'),
      new Date(1797642000 * 1000).toISOString()
    );
    assert.equal(
      cleanOptionalTimestamp(1797642000),
      new Date(1797642000 * 1000).toISOString()
    );
    assert.equal(
      cleanOptionalTimestamp('2026-12-19T01:00:00Z'),
      '2026-12-19T01:00:00Z'
    );

    // 1. Native EAS uint64 unix-second string for revocationTime -> ONCHAIN_REVOKED
    const unixRevSec = Math.floor(Date.parse('2026-12-19T01:00:00Z') / 1000);
    const unixRevoked = buildFixture({
      attestationPayload: {
        status: 'valid',
        revocationTime: String(unixRevSec),
      },
    });
    const rRevoked = await verifyOriginProofClient({
      summary: unixRevoked.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: unixRevoked.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(rRevoked.status, 'revoked');
    assert.equal(rRevoked.ok, false);
    assert.equal(rRevoked.reason, 'ONCHAIN_REVOKED');
    assert.equal(rRevoked.revocationTime, '2026-12-19T01:00:00.000Z');

    // 2. Native EAS uint64 unix-second string for past expirationTime -> ONCHAIN_EXPIRED
    const unixPastExpSec = Math.floor(Date.parse(PAST_EXPIRES_AT) / 1000);
    const unixExpired = buildFixture({
      attestationPayload: {
        status: 'valid',
        revocationTime: '0',
        expirationTime: String(unixPastExpSec),
      },
    });
    const rExpired = await verifyOriginProofClient({
      summary: unixExpired.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: unixExpired.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(rExpired.status, 'expired');
    assert.equal(rExpired.ok, false);
    assert.equal(rExpired.reason, 'ONCHAIN_EXPIRED');
    assert.equal(rExpired.expirationTime, '2026-12-01T00:00:00.000Z');

    // 3. Native EAS uint64 unix-second string for future expirationTime + 0 revocationTime -> verified
    const unixFutureExpSec = Math.floor(Date.parse(FUTURE_EXPIRES_AT) / 1000);
    const unixValid = buildFixture({
      attestationPayload: {
        status: 'valid',
        revocationTime: 0,
        expirationTime: String(unixFutureExpSec),
      },
    });
    const rValid = await verifyOriginProofClient({
      summary: unixValid.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: unixValid.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(rValid.status, 'verified');
    assert.equal(rValid.ok, true);
    assert.equal(rValid.revocationTime, null);
    assert.equal(rValid.expirationTime, '2027-12-19T00:00:00.000Z');

    // 4. Non-zero unparseable or wrong-unit (millisecond) revocationTime fails closed (never verifies)
    for (const badRevTime of ['1797642000000', 1797642000000, 'garbage', -1]) {
      const badRevFixture = buildFixture({
        attestationPayload: {
          status: 'valid',
          revocationTime: badRevTime,
        },
      });
      const rBadRev = await verifyOriginProofClient({
        summary: badRevFixture.summary,
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: GTIN13,
        fetchImpl: badRevFixture.fetchImpl,
        nowMs: NOW_MS,
      });
      assert.equal(rBadRev.status, 'mismatch');
      assert.equal(rBadRev.ok, false);
      assert.equal(rBadRev.reason, 'INVALID_ATTESTATION_PAYLOAD');
    }

    // 5. Non-zero unparseable or wrong-unit (millisecond) expirationTime fails closed (never verifies)
    for (const badExpTime of ['1796083200000', 1796083200000, 'garbage', -1]) {
      const badExpFixture = buildFixture({
        attestationPayload: {
          status: 'valid',
          revocationTime: '0',
          expirationTime: badExpTime,
        },
      });
      const rBadExp = await verifyOriginProofClient({
        summary: badExpFixture.summary,
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: GTIN13,
        fetchImpl: badExpFixture.fetchImpl,
        nowMs: NOW_MS,
      });
      assert.equal(rBadExp.status, 'mismatch');
      assert.equal(rBadExp.ok, false);
      assert.equal(rBadExp.reason, 'INVALID_ATTESTATION_PAYLOAD');
    }
  });

  it('enforces strict schemaString, schemaName, entityFlag rejection, and optional registeredSchemaUid validation (DOS/Rate#4374)', async () => {
    // 1. Canonical schema name in schemaString passes
    const schemaByName = buildFixture({
      attestationPayload: {
        schemaString: RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
        schemaName: RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
      },
    });
    const rNameOk = await verifyOriginProofClient({
      summary: schemaByName.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      registeredSchemaUid: SAMPLE_SCHEMA_UID,
      fetchImpl: schemaByName.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(rNameOk.status, 'verified');
    assert.equal(rNameOk.ok, true);

    // 2. Wrong schemaName fails closed
    const badSchemaName = buildFixture({
      attestationPayload: {
        schemaName: 'rate.entity.flag.v1',
      },
    });
    const rBadName = await verifyOriginProofClient({
      summary: badSchemaName.summary,
      fetchImpl: badSchemaName.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(rBadName.status, 'mismatch');
    assert.equal(rBadName.reason, 'SCHEMA_MISMATCH');

    // 3. EntityFlag schema UID on the same chain is rejected fail-closed
    const entityFlagSchema = buildFixture({
      summary: { schemaUid: DOS_CHAIN_MAINNET_CONFIG.schemas.entityFlag },
      attestationPayload: {
        schemaUid: DOS_CHAIN_MAINNET_CONFIG.schemas.entityFlag,
      },
    });
    const rEntityFlag = await verifyOriginProofClient({
      summary: entityFlagSchema.summary,
      fetchImpl: entityFlagSchema.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(rEntityFlag.status, 'mismatch');
    assert.equal(rEntityFlag.reason, 'SCHEMA_MISMATCH');

    // 4. Configured registeredSchemaUid mismatch fails closed
    const base = buildFixture();
    const rRegisteredMismatch = await verifyOriginProofClient({
      summary: base.summary,
      registeredSchemaUid:
        '0x9999999999999999999999999999999999999999999999999999999999999999',
      fetchImpl: base.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(rRegisteredMismatch.status, 'mismatch');
    assert.equal(rRegisteredMismatch.reason, 'SCHEMA_MISMATCH');

    // 5. Malformed non-empty registeredSchemaUid fails closed
    const rRegisteredMalformed = await verifyOriginProofClient({
      summary: base.summary,
      registeredSchemaUid: 'not-a-hex32',
      fetchImpl: base.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(rRegisteredMalformed.status, 'mismatch');
    assert.equal(rRegisteredMalformed.reason, 'SCHEMA_MISMATCH');
    assert.equal(DOS_CHAIN_MAINNET_CONFIG.registeredSchemaUid, null);
    assert.equal(ATTESTATION_MAINNET_CONFIG.registeredSchemaUid, null);
    assert.equal(
      DOS_CHAIN_TESTNET_CONFIG.registeredSchemaUid,
      PINNED_TESTNET_SCHEMA_UID
    );
    assert.equal(
      ATTESTATION_TESTNET_CONFIG.registeredSchemaUid,
      PINNED_TESTNET_SCHEMA_UID
    );

    // 6. Testnet 3939 automatically enforces pinned registeredSchemaUid without caller override (DOS/Rate#4385)
    const testnetWrongSchema = buildFixture({
      chainId: 3939,
      summary: { schemaUid: SAMPLE_SCHEMA_UID },
      attestationPayload: { schemaUid: SAMPLE_SCHEMA_UID },
    });
    const rTestnetUnpinned = await verifyOriginProofClient({
      summary: testnetWrongSchema.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: testnetWrongSchema.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(rTestnetUnpinned.status, 'mismatch');
    assert.equal(rTestnetUnpinned.ok, false);
    assert.equal(rTestnetUnpinned.reason, 'SCHEMA_MISMATCH');
  });

  it('refreshes stale ISR attestation state via origin-lookup and detects DB-only revocation or superseding safely (DOS/Rate#4374)', async () => {
    // selectRefreshLookupGtin accepts valid GTINs and rejects IMEIs/serials/bad checksums
    assert.equal(selectRefreshLookupGtin(GTIN13, null), GTIN13);
    assert.equal(
      selectRefreshLookupGtin('356938035643809', ['BAD', GTIN13]),
      GTIN13
    );
    assert.equal(
      selectRefreshLookupGtin('356938035643809', ['8934563138164']),
      null
    );

    const base = buildFixture();

    // 1. Stale ISR page has active summary; live origin-lookup reports DB-only regulatory_revoked
    let calledUrl = '';
    const revokedRefresh = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      nowMs: NOW_MS,
      fetchImpl: (async (input: string | URL | Request) => {
        calledUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matched: true,
              schemaReady: true,
              match: {
                masterProductId: MASTER_PRODUCT_ID,
                attestation: {
                  ...base.summary,
                  status: 'regulatory_revoked',
                  revokedAt: '2026-12-19T02:00:00Z',
                  revocationReason: 'regulatory_revoked',
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(
      calledUrl,
      `/api/v1/rate/origin-lookup?code=${GTIN13}&fresh=1`
    );
    assert.equal(revokedRefresh.refreshed, true);
    assert.equal(revokedRefresh.uidChanged, false);
    assert.equal(revokedRefresh.summary.status, 'regulatory_revoked');

    // Passing refreshed summary into verifyOriginProofClient immediately fails closed with DB_REGULATORY_REVOKED
    const verifyAfterRefresh = await verifyOriginProofClient({
      summary: revokedRefresh.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      fetchImpl: base.fetchImpl,
      nowMs: NOW_MS,
    });
    assert.equal(verifyAfterRefresh.status, 'revoked');
    assert.equal(verifyAfterRefresh.reason, 'DB_REGULATORY_REVOKED');

    // 2. Also normalizes defensive "revoked" status alias to "regulatory_revoked"
    const aliasRefresh = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: [GTIN13],
      nowMs: NOW_MS,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matched: true,
              match: {
                masterProductId: MASTER_PRODUCT_ID,
                attestation: {
                  ...base.summary,
                  status: 'revoked',
                  revokedAt: '2026-12-19T02:05:00Z',
                },
              },
            },
          }),
          { status: 200 }
        )) as typeof fetch,
    });
    assert.equal(aliasRefresh.refreshed, true);
    assert.equal(aliasRefresh.summary.status, 'regulatory_revoked');

    // 3. Superseded attestation replaced by a new UID cleanly updates summary & marks uidChanged
    const replacementUid =
      '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' as const;
    const supersededRefresh = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      nowMs: NOW_MS,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matched: true,
              match: {
                masterProductId: MASTER_PRODUCT_ID,
                attestation: {
                  ...base.summary,
                  attestationUid: replacementUid,
                },
              },
            },
          }),
          { status: 200 }
        )) as typeof fetch,
    });
    assert.equal(supersededRefresh.refreshed, true);
    assert.equal(supersededRefresh.uidChanged, true);
    assert.equal(supersededRefresh.summary.attestationUid, replacementUid);

    // 4. Rejects mismatched masterProductId, cross-chain swap, or stale active regression for same UID
    const wrongProductRefresh = await refreshAttestationSummaryFromOriginLookup(
      {
        currentSummary: base.summary,
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: GTIN13,
        nowMs: NOW_MS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                matched: true,
                match: {
                  masterProductId: '99999999-9999-4999-8999-999999999999',
                  attestation: {
                    ...base.summary,
                    status: 'regulatory_revoked',
                  },
                },
              },
            }),
            { status: 200 }
          )) as typeof fetch,
      }
    );
    assert.equal(wrongProductRefresh.refreshed, false);
    assert.equal(wrongProductRefresh.summary.status, 'active');

    const crossChainRefresh = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      nowMs: NOW_MS,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matched: true,
              match: {
                masterProductId: MASTER_PRODUCT_ID,
                attestation: { ...base.summary, chainId: 3939 },
              },
            },
          }),
          { status: 200 }
        )) as typeof fetch,
    });
    assert.equal(crossChainRefresh.refreshed, false);

    const noRegressionRefresh = await refreshAttestationSummaryFromOriginLookup(
      {
        currentSummary: {
          ...base.summary,
          status: 'regulatory_revoked',
          revokedAt: '2026-12-19T02:00:00Z',
          revocationReason: 'regulatory_revoked',
        },
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: GTIN13,
        nowMs: NOW_MS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                matched: true,
                match: {
                  masterProductId: MASTER_PRODUCT_ID,
                  attestation: { ...base.summary, status: 'active' },
                },
              },
            }),
            { status: 200 }
          )) as typeof fetch,
      }
    );
    assert.equal(noRegressionRefresh.refreshed, false);
    assert.equal(noRegressionRefresh.summary.status, 'regulatory_revoked');

    // 4b. Never downgrade terminal regulatory_revoked or superseded back to active even on a different UID
    const staleDifferentUid =
      '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' as const;
    const noCrossUidRevokedDowngrade =
      await refreshAttestationSummaryFromOriginLookup({
        currentSummary: {
          ...base.summary,
          status: 'regulatory_revoked',
          revokedAt: '2026-12-19T02:00:00Z',
          revocationReason: 'regulatory_revoked',
        },
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: GTIN13,
        nowMs: NOW_MS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                matched: true,
                match: {
                  masterProductId: MASTER_PRODUCT_ID,
                  attestation: {
                    ...base.summary,
                    attestationUid: staleDifferentUid,
                    status: 'active',
                  },
                },
              },
            }),
            { status: 200 }
          )) as typeof fetch,
      });
    assert.equal(noCrossUidRevokedDowngrade.refreshed, false);
    assert.equal(
      noCrossUidRevokedDowngrade.summary.attestationUid,
      base.summary.attestationUid
    );
    assert.equal(
      noCrossUidRevokedDowngrade.summary.status,
      'regulatory_revoked'
    );

    const noCrossUidSupersededDowngrade =
      await refreshAttestationSummaryFromOriginLookup({
        currentSummary: {
          ...base.summary,
          status: 'superseded',
          revokedAt: '2026-12-19T02:00:00Z',
          revocationReason: 'superseded',
          supersededByUid: replacementUid,
        },
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: GTIN13,
        nowMs: NOW_MS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                matched: true,
                match: {
                  masterProductId: MASTER_PRODUCT_ID,
                  attestation: {
                    ...base.summary,
                    attestationUid: staleDifferentUid,
                    status: 'active',
                  },
                },
              },
            }),
            { status: 200 }
          )) as typeof fetch,
      });
    assert.equal(noCrossUidSupersededDowngrade.refreshed, false);
    assert.equal(noCrossUidSupersededDowngrade.summary.status, 'superseded');

    // 4c. Missing expectedMasterProductId skips refresh without calling fetch
    let missingExpectedIdFetched = false;
    const missingExpectedIdRefresh =
      await refreshAttestationSummaryFromOriginLookup({
        currentSummary: base.summary,
        expectedMasterProductId: null,
        expectedGtin: GTIN13,
        nowMs: NOW_MS,
        fetchImpl: (async () => {
          missingExpectedIdFetched = true;
          throw new Error('must not fetch without expectedMasterProductId');
        }) as typeof fetch,
      });
    assert.equal(missingExpectedIdRefresh.refreshed, false);
    assert.equal(missingExpectedIdFetched, false);

    // 5. Fails safe on HTTP 500 or network error (keeps currentSummary for fail-closed on-chain check)
    const errorRefresh = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      nowMs: NOW_MS,
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    });
    assert.equal(errorRefresh.refreshed, false);
    assert.equal(errorRefresh.summary, base.summary);
  });

  it('allows legitimate superseded_by_uid replacement transition while blocking all other terminal-to-active transitions (DOS/Rate#4385)', async () => {
    const base = buildFixture();
    const replacementUid =
      '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' as const;
    const replacementUidUpper =
      `0x${replacementUid.slice(2).toUpperCase()}` as `0x${string}`;
    const unrelatedUid =
      '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' as const;

    const supersededCurrent: ProductAttestationSummary = {
      ...base.summary,
      status: 'superseded',
      revokedAt: '2026-12-19T02:00:00Z',
      revocationReason: 'superseded',
      supersededByUid: replacementUidUpper,
    };

    // 1. Legitimate replacement UID matching supersededByUid (case-insensitive) -> active is ALLOWED
    const allowedReplacement = resolveRefreshedAttestationSummary(
      supersededCurrent,
      {
        ...base.summary,
        attestationUid: replacementUid,
        status: 'active',
        revokedAt: null,
        revocationReason: null,
        supersededByUid: null,
      }
    );
    assert.equal(allowedReplacement.refreshed, true);
    assert.equal(allowedReplacement.uidChanged, true);
    assert.equal(allowedReplacement.summary.attestationUid, replacementUid);
    assert.equal(allowedReplacement.summary.status, 'active');

    // End-to-end via refreshAttestationSummaryFromOriginLookup as well
    const liveSupersededRefresh =
      await refreshAttestationSummaryFromOriginLookup({
        currentSummary: supersededCurrent,
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: GTIN13,
        nowMs: NOW_MS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                matched: true,
                match: {
                  masterProductId: MASTER_PRODUCT_ID,
                  attestation: {
                    ...base.summary,
                    attestationUid: replacementUid,
                    status: 'active',
                  },
                },
              },
            }),
            { status: 200 }
          )) as typeof fetch,
      });
    assert.equal(liveSupersededRefresh.refreshed, true);
    assert.equal(liveSupersededRefresh.uidChanged, true);
    assert.equal(liveSupersededRefresh.summary.attestationUid, replacementUid);
    assert.equal(liveSupersededRefresh.summary.status, 'active');

    // 2. Unrelated UID on superseded -> active stays BLOCKED
    const blockedUnrelated = resolveRefreshedAttestationSummary(
      supersededCurrent,
      {
        ...base.summary,
        attestationUid: unrelatedUid,
        status: 'active',
      }
    );
    assert.equal(blockedUnrelated.refreshed, false);
    assert.equal(blockedUnrelated.summary, supersededCurrent);

    // 3. Superseded with missing/empty supersededByUid -> active stays BLOCKED
    const supersededWithoutTarget: ProductAttestationSummary = {
      ...supersededCurrent,
      supersededByUid: null,
    };
    const blockedMissingTarget = resolveRefreshedAttestationSummary(
      supersededWithoutTarget,
      {
        ...base.summary,
        attestationUid: replacementUid,
        status: 'active',
      }
    );
    assert.equal(blockedMissingTarget.refreshed, false);
    assert.equal(blockedMissingTarget.summary, supersededWithoutTarget);

    // 4. Self-referential supersededByUid === attestationUid -> active stays BLOCKED
    const selfSuperseded: ProductAttestationSummary = {
      ...supersededCurrent,
      supersededByUid: base.summary.attestationUid,
    };
    const blockedSelfRef = resolveRefreshedAttestationSummary(selfSuperseded, {
      ...base.summary,
      attestationUid: base.summary.attestationUid,
      status: 'active',
    });
    assert.equal(blockedSelfRef.refreshed, false);
    assert.equal(blockedSelfRef.summary, selfSuperseded);

    // 5. regulatory_revoked -> active stays BLOCKED even if supersededByUid matches
    const revokedWithTarget: ProductAttestationSummary = {
      ...base.summary,
      status: 'regulatory_revoked',
      revokedAt: '2026-12-19T02:00:00Z',
      revocationReason: 'regulatory_revoked',
      supersededByUid: replacementUid,
    };
    const blockedRevoked = resolveRefreshedAttestationSummary(
      revokedWithTarget,
      {
        ...base.summary,
        attestationUid: replacementUid,
        status: 'active',
      }
    );
    assert.equal(blockedRevoked.refreshed, false);
    assert.equal(blockedRevoked.summary, revokedWithTarget);

    // 6. Defensive raw 'revoked' status -> active stays BLOCKED
    const rawRevoked = {
      ...revokedWithTarget,
      status: 'revoked' as unknown as ProductAttestationSummary['status'],
    };
    const blockedRawRevoked = resolveRefreshedAttestationSummary(rawRevoked, {
      ...base.summary,
      attestationUid: replacementUid,
      status: 'active',
    });
    assert.equal(blockedRawRevoked.refreshed, false);
    assert.equal(blockedRawRevoked.summary, rawRevoked);
  });

  it('builds fail-closed unavailable verification results without throwing for drawer catch guard (DOS/Rate#4385)', () => {
    const mainnetFx = buildFixture({ chainId: 7979 });
    const mainnetUnavailable = buildUnavailableOriginProofResult(
      mainnetFx.summary
    );
    assert.equal(mainnetUnavailable.status, 'unavailable');
    assert.equal(mainnetUnavailable.ok, false);
    assert.equal(mainnetUnavailable.reason, 'NETWORK_ERROR');
    assert.equal(mainnetUnavailable.network, 'mainnet');
    assert.equal(mainnetUnavailable.chainId, 7979);
    assert.equal(
      mainnetUnavailable.attestationUrl,
      `https://doschain.com/attestation/${SAMPLE_UID}`
    );
    assert.equal(
      mainnetUnavailable.txUrl,
      `https://doscan.io/tx/${SAMPLE_TX_HASH}`
    );
    assert.equal(
      mainnetUnavailable.evidenceUrl,
      `/api/v1/rate/origin-evidence/${SAMPLE_UID}.json?chain=mainnet`
    );

    const testnetFx = buildFixture({ chainId: 3939 });
    const testnetUnavailable = buildUnavailableOriginProofResult(
      testnetFx.summary
    );
    assert.equal(testnetUnavailable.status, 'unavailable');
    assert.equal(testnetUnavailable.ok, false);
    assert.equal(testnetUnavailable.network, 'testnet');
    assert.equal(testnetUnavailable.chainId, 3939);
    assert.equal(
      testnetUnavailable.txUrl,
      `https://test.doscan.io/tx/${SAMPLE_TX_HASH}`
    );

    // Never throws even if summary has malformed hex fields
    const malformedUnavailable = buildUnavailableOriginProofResult({
      ...mainnetFx.summary,
      attestationUid: 'not-hex' as `0x${string}`,
      txHash: 'not-hex' as `0x${string}`,
    });
    assert.equal(malformedUnavailable.status, 'unavailable');
    assert.equal(malformedUnavailable.ok, false);
    assert.equal(
      malformedUnavailable.attestationUid,
      '0x0000000000000000000000000000000000000000000000000000000000000000'
    );
  });

  it('deduplicates, filters, and bounds multi-GTIN candidate selection and falls through cross-master mismatches (DOS/Rate#4390)', async () => {
    const base = buildFixture();
    const gtin2 = '0195949035937';
    const gtin3 = '4006381333931';
    const gtin4 = '96385074';
    const gtin5 = '036000291452';
    const gtin6 = '8934563138172';
    const otherMasterId = '99999999-9999-4999-8999-999999999999';

    // 1. selectRefreshLookupGtins deduplicates exact + zero-padded GTIN-14 equivalences,
    //    strips IMEIs/invalid codes, preserves priority order, and caps at MAX_REFRESH_LOOKUP_GTIN_CANDIDATES
    //    for PDP callers passing expectedGtins without a single explicit expectedGtin.
    const selected = selectRefreshLookupGtins(
      null,
      [
        '893-4563-138165',
        GTIN13,
        GTIN14, // zero-padded GTIN-14 form of GTIN13 -> deduplicated
        '356938035643809', // 15-digit IMEI -> rejected
        '8934563138164', // invalid checksum -> rejected
        gtin2,
        gtin3,
        gtin4,
        gtin5,
        gtin6,
      ],
      99
    );
    assert.deepEqual(selected, [GTIN13, gtin2, gtin3]);
    assert.equal(selected.length, MAX_REFRESH_LOOKUP_GTIN_CANDIDATES);

    // 2. Falls through to second candidate when first GTIN resolves to a different masterProductId (PDP expectedGtins caller)
    const seenUrls: string[] = [];
    const seenSignals: (AbortSignal | null | undefined)[] = [];
    const fallbackRefresh = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: [GTIN13, gtin2, gtin3],
      nowMs: NOW_MS,
      fetchImpl: (async (input, init) => {
        const url = String(input);
        seenUrls.push(url);
        seenSignals.push(init?.signal);
        if (url.includes(`code=${GTIN13}`)) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                matched: true,
                schemaReady: true,
                match: {
                  masterProductId: otherMasterId,
                  attestation: {
                    ...base.summary,
                    status: 'active',
                  },
                },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matched: true,
              schemaReady: true,
              match: {
                masterProductId: MASTER_PRODUCT_ID,
                attestation: {
                  ...base.summary,
                  status: 'regulatory_revoked',
                  revokedAt: '2026-12-19T04:00:00Z',
                  revocationReason: 'regulatory_revoked',
                },
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    assert.equal(fallbackRefresh.refreshed, true);
    assert.equal(fallbackRefresh.summary.status, 'regulatory_revoked');
    assert.equal(seenUrls.length, 2);
    assert.ok(seenUrls[0]!.includes(`code=${GTIN13}&fresh=1`));
    assert.ok(seenUrls[1]!.includes(`code=${gtin2}&fresh=1`));
    // Both attempts share the exact same AbortSignal/timeout controller
    assert.ok(seenSignals[0]);
    assert.equal(seenSignals[0], seenSignals[1]);

    // 3. Falls through when first GTIN is unmatched (schemaReady: true) and second matches expected masterProductId
    const unmatchedUrls: string[] = [];
    const unmatchedFallback = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: [GTIN13, gtin2],
      nowMs: NOW_MS,
      fetchImpl: (async (input) => {
        const url = String(input);
        unmatchedUrls.push(url);
        if (url.includes(`code=${GTIN13}`)) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: { matched: false, schemaReady: true, match: null },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matched: true,
              schemaReady: true,
              match: {
                masterProductId: MASTER_PRODUCT_ID,
                attestation: {
                  ...base.summary,
                  status: 'expired',
                  expiresAt: PAST_EXPIRES_AT,
                },
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    assert.equal(unmatchedFallback.refreshed, true);
    assert.equal(unmatchedFallback.summary.status, 'expired');
    assert.equal(unmatchedUrls.length, 2);

    // 4. Fails closed and respects candidate cap when all GTINs belong to other master products
    let mismatchCalls = 0;
    const allMismatch = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: [GTIN13, gtin2, gtin3, gtin4, gtin5, gtin6],
      nowMs: NOW_MS,
      fetchImpl: (async () => {
        mismatchCalls += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matched: true,
              schemaReady: true,
              match: {
                masterProductId: otherMasterId,
                attestation: {
                  ...base.summary,
                  status: 'regulatory_revoked',
                },
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    assert.equal(allMismatch.refreshed, false);
    assert.equal(allMismatch.summary, base.summary);
    assert.equal(mismatchCalls, MAX_REFRESH_LOOKUP_GTIN_CANDIDATES);

    // 5. Short-circuits immediately on schemaReady: false or HTTP 429 without probing remaining GTINs
    let preRolloutCalls = 0;
    const preRolloutResult = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: [GTIN13, gtin2, gtin3],
      nowMs: NOW_MS,
      fetchImpl: (async () => {
        preRolloutCalls += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            data: { matched: false, schemaReady: false, match: null },
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    assert.equal(preRolloutResult.refreshed, false);
    assert.equal(preRolloutResult.refreshThrottled, false);
    assert.equal(preRolloutCalls, 1);

    let rateLimitedCalls = 0;
    const rateLimitedResult = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: [GTIN13, gtin2, gtin3],
      nowMs: NOW_MS,
      fetchImpl: (async () => {
        rateLimitedCalls += 1;
        return new Response(
          JSON.stringify({ ok: false, code: 'RATE_LIMIT_EXCEEDED' }),
          { status: 429 }
        );
      }) as typeof fetch,
    });
    assert.equal(rateLimitedResult.refreshed, false);
    assert.equal(rateLimitedResult.refreshThrottled, true);
    assert.equal(rateLimitedCalls, 1);

    // 5b. HTTP 429 on candidate N>1 after a mismatch keeps currentSummary, sets refreshThrottled, and skips candidate 3
    let laterRateLimitCalls = 0;
    const laterRateLimitResult =
      await refreshAttestationSummaryFromOriginLookup({
        currentSummary: base.summary,
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtins: [GTIN13, gtin2, gtin3],
        nowMs: NOW_MS,
        fetchImpl: (async (input) => {
          laterRateLimitCalls += 1;
          if (String(input).includes(`code=${GTIN13}`)) {
            return new Response(
              JSON.stringify({
                ok: true,
                data: {
                  matched: true,
                  schemaReady: true,
                  match: {
                    masterProductId: otherMasterId,
                    attestation: base.summary,
                  },
                },
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({ ok: false, code: 'RATE_LIMIT_EXCEEDED' }),
            { status: 429 }
          );
        }) as typeof fetch,
      });
    assert.equal(laterRateLimitResult.refreshed, false);
    assert.equal(laterRateLimitResult.refreshThrottled, true);
    assert.equal(laterRateLimitResult.summary, base.summary);
    assert.equal(laterRateLimitCalls, 2);

    // 5c. HTTP 400 on candidate 1 falls through to candidate 2
    let badRequestFallbackCalls = 0;
    const badRequestFallback = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: [GTIN13, gtin2],
      nowMs: NOW_MS,
      fetchImpl: (async (input) => {
        badRequestFallbackCalls += 1;
        if (String(input).includes(`code=${GTIN13}`)) {
          return new Response(
            JSON.stringify({ ok: false, code: 'INVALID_GTIN' }),
            { status: 400 }
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matched: true,
              schemaReady: true,
              match: {
                masterProductId: MASTER_PRODUCT_ID,
                attestation: {
                  ...base.summary,
                  status: 'regulatory_revoked',
                  revokedAt: '2026-12-19T05:00:00Z',
                  revocationReason: 'regulatory_revoked',
                },
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    assert.equal(badRequestFallback.refreshed, true);
    assert.equal(badRequestFallback.summary.status, 'regulatory_revoked');
    assert.equal(badRequestFallbackCalls, 2);

    // 6. Honors external AbortSignal mid-loop and does not probe next candidate
    const externalController = new AbortController();
    let abortLoopCalls = 0;
    const abortedMidLoop = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: [GTIN13, gtin2],
      signal: externalController.signal,
      nowMs: NOW_MS,
      fetchImpl: (async () => {
        abortLoopCalls += 1;
        externalController.abort();
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matched: true,
              schemaReady: true,
              match: {
                masterProductId: otherMasterId,
                attestation: base.summary,
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    assert.equal(abortedMidLoop.refreshed, false);
    assert.equal(abortedMidLoop.refreshThrottled, false);
    assert.equal(abortLoopCalls, 1);
  });

  it('probes only validated explicit expectedGtin without multi-GTIN fan-out and reports refreshThrottled on 429 (DOS/Rate#4395)', async () => {
    const base = buildFixture();
    const gtin2 = '0195949035937';
    const gtin3 = '4006381333931';
    const otherMasterId = '99999999-9999-4999-8999-999999999999';

    // 1. Explicit valid expectedGtin returns strictly [validatedExpectedGtin] with zero fan-out
    assert.deepEqual(
      selectRefreshLookupGtins('893-4563-138165', [GTIN13, gtin2, gtin3], 99),
      [GTIN13]
    );
    assert.deepEqual(selectRefreshLookupGtins(GTIN14, [gtin2, gtin3]), [
      GTIN14,
    ]);

    // 2. Invalid/IMEI expectedGtin never leaks to network; falls back to expectedGtins when provided
    assert.deepEqual(selectRefreshLookupGtins('356938035643809', null), []);
    assert.deepEqual(
      selectRefreshLookupGtins('356938035643809', [gtin2, gtin3]),
      [gtin2, gtin3]
    );

    // 3. refreshAttestationSummaryFromOriginLookup with explicit expectedGtin probes ONLY that GTIN
    //    even when expectedGtins is also present and the explicit GTIN mismatches or is unmatched
    const explicitProbeUrls: string[] = [];
    const explicitMismatch = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      expectedGtins: [GTIN13, gtin2, gtin3],
      nowMs: NOW_MS,
      fetchImpl: (async (input) => {
        explicitProbeUrls.push(String(input));
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matched: true,
              schemaReady: true,
              match: {
                masterProductId: otherMasterId,
                attestation: {
                  ...base.summary,
                  status: 'regulatory_revoked',
                },
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    assert.equal(explicitMismatch.refreshed, false);
    assert.equal(explicitMismatch.refreshThrottled, false);
    assert.equal(explicitProbeUrls.length, 1);
    assert.ok(explicitProbeUrls[0]!.includes(`code=${GTIN13}&fresh=1`));

    // 4. HTTP 429 on explicit expectedGtin sets refreshThrottled: true; HTTP 500 keeps refreshThrottled: false
    const explicitThrottled = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      nowMs: NOW_MS,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ ok: false, code: 'RATE_LIMIT_EXCEEDED' }),
          { status: 429 }
        )) as typeof fetch,
    });
    assert.equal(explicitThrottled.refreshed, false);
    assert.equal(explicitThrottled.uidChanged, false);
    assert.equal(explicitThrottled.refreshThrottled, true);
    assert.equal(explicitThrottled.summary, base.summary);

    const serverErrorResult = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: base.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      nowMs: NOW_MS,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: false }), {
          status: 500,
        })) as typeof fetch,
    });
    assert.equal(serverErrorResult.refreshed, false);
    assert.equal(serverErrorResult.refreshThrottled, false);
  });
});
