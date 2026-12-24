import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  DOS_CHAIN_MAINNET_CONFIG,
  DOS_CHAIN_TESTNET_CONFIG,
  OriginAttestationValidationError,
  RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION,
  RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
  assertZeroPiiEvidence,
  buildOriginAttestationPayload,
  canonicalizeJcs,
  canonicalizeJcsBytes,
  computeCertBundleHash,
  computeIssuerOrgHash,
  computeMasterProductHash,
  computeSha256Hex,
  getDosChainConfig,
  keccak256Utf8,
  validateEnterpriseTaxId,
  type BuildOriginAttestationInput,
} from '../product-origin-attestation.js';

const GOLDEN_MASTER_PRODUCT_ID = '22222222-2222-4222-8222-222222222221';
const GOLDEN_DOS_ORG_ID = '99999999-9999-4999-8999-999999999991';
const GOLDEN_NOW_SEC = 1_800_000_000;
const GOLDEN_EXP_SEC = GOLDEN_NOW_SEC + 86_400 * 30;
const PINNED_TESTNET_SCHEMA_UID =
  '0x3d3991323a7deff5d6f4f856145e952ca135a7d5c10b974a2ad80d2f2c6758f2';

function createGoldenInput(
  overrides: Partial<BuildOriginAttestationInput> = {}
): BuildOriginAttestationInput {
  return {
    masterProductId: GOLDEN_MASTER_PRODUCT_ID,
    gtin14: '8934563138165',
    originCountry: 'vn',
    dosOrgId: GOLDEN_DOS_ORG_ID,
    enterpriseTaxId: '0312345678',
    now: GOLDEN_NOW_SEC,
    verifiedAt: GOLDEN_NOW_SEC,
    expirationTime: GOLDEN_EXP_SEC,
    certifications: [
      {
        certType: 'vn_cbmp',
        certNumber: 'CBMP-001/26/CBMP-QLD',
        issuingAuthority: 'Drug Administration of Vietnam (DAV)',
        holderName: 'Cong ty TNHH DermoPure Viet Nam',
        issuedAt: '2026-01-15',
        expiresAt: '2030-01-15',
        officialLookupUrl: 'https://dav.gov.vn/tra-cuu-my-pham',
        verificationStatus: 'authority_matched',
        provenance: 'regulatory_registry',
      },
    ],
    ...overrides,
  };
}

function nodeSha256Hex(data: Uint8Array | string): `0x${string}` {
  const hash = createHash('sha256');
  if (typeof data === 'string') {
    hash.update(data, 'utf8');
  } else {
    hash.update(data);
  }
  return `0x${hash.digest('hex')}`;
}

describe('@repo/shared-data product-origin-attestation golden vectors (DOS/Rate#4696)', () => {
  it('pins DOS Chain Testnet 3939 and Mainnet 7979 schema & contract constants', () => {
    assert.equal(DOS_CHAIN_TESTNET_CONFIG.chainId, 3939);
    assert.equal(
      DOS_CHAIN_TESTNET_CONFIG.registeredSchemaUid,
      PINNED_TESTNET_SCHEMA_UID
    );
    assert.equal(DOS_CHAIN_MAINNET_CONFIG.chainId, 7979);
    assert.equal(DOS_CHAIN_MAINNET_CONFIG.registeredSchemaUid, null);
    assert.equal(getDosChainConfig(3939), DOS_CHAIN_TESTNET_CONFIG);
    assert.equal(getDosChainConfig(7979), DOS_CHAIN_MAINNET_CONFIG);
    assert.equal(RATE_PRODUCT_ORIGIN_SCHEMA_NAME, 'rate.product.origin.v1');
    assert.equal(
      RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION,
      'bytes32 masterProductHash,string gtin14,bytes2 originCountry,bytes32 certBundleHash,bytes32 issuerOrgHash,uint8 verifierTier,uint8 activeCertCount,uint64 verifiedAt'
    );
  });

  it('matches node:crypto SHA-256 across FIPS 180-4 vectors and block boundaries (55, 56, 64, 128 bytes)', () => {
    const vectors: readonly (string | Uint8Array)[] = [
      '',
      'abc',
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(64),
      'a'.repeat(128),
      'Công bố sản phẩm Việt Nam 🇻🇳',
      new Uint8Array([0, 1, 2, 127, 128, 254, 255]),
    ];

    for (const vector of vectors) {
      assert.equal(computeSha256Hex(vector), nodeSha256Hex(vector));
    }

    assert.equal(
      computeSha256Hex(''),
      '0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
    assert.equal(
      computeSha256Hex('abc'),
      '0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });

  it('matches pinned Ethereum Keccak-256 vectors across rate boundaries (135, 136, 137 bytes)', () => {
    assert.equal(
      keccak256Utf8(''),
      '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'
    );
    assert.equal(
      keccak256Utf8('abc'),
      '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45'
    );
    assert.equal(
      keccak256Utf8('a'.repeat(135)),
      '0x34367dc248bbd832f4e3e69dfaac2f92638bd0bbd18f2912ba4ef454919cf446'
    );
    assert.equal(
      keccak256Utf8('a'.repeat(136)),
      '0xa6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e'
    );
    assert.equal(
      keccak256Utf8('a'.repeat(137)),
      '0xd869f639c7046b4929fc92a4d988a8b22c55fbadb802c0c66ebcd484f1915f39'
    );
  });

  it('produces deterministic golden canonical_jcs_bytes and evidence_bundle_hash matching node:crypto', () => {
    const built = buildOriginAttestationPayload(createGoldenInput());

    const expectedMasterProductHash =
      '0x8adc3b75daca49c88bcd51c9d0fa5462d8af78ab8bd4d9528b291fbf526977d2';
    const expectedIssuerOrgHash =
      '0x7e06da9243913a41442ac1eb07b4f662ccec88dbe8a56c07b22c8d1d01bc696f';
    const expectedBundleHash =
      '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8';

    assert.equal(built.payload.masterProductHash, expectedMasterProductHash);
    assert.equal(
      computeMasterProductHash(GOLDEN_MASTER_PRODUCT_ID),
      expectedMasterProductHash
    );
    assert.equal(built.payload.issuerOrgHash, expectedIssuerOrgHash);
    assert.equal(
      computeIssuerOrgHash(GOLDEN_DOS_ORG_ID),
      expectedIssuerOrgHash
    );

    const expectedCanonicalJson = `{"activeCertCount":1,"certifications":[{"certNumber":"CBMP-001/26/CBMP-QLD","certType":"vn_cbmp","expiresAt":"2030-01-15","holderName":"Cong ty TNHH DermoPure Viet Nam","issuedAt":"2026-01-15","issuingAuthority":"Drug Administration of Vietnam (DAV)","officialLookupUrl":"https://dav.gov.vn/tra-cuu-my-pham","provenance":"regulatory_registry","verificationStatus":"authority_matched"}],"dosOrgId":"${GOLDEN_DOS_ORG_ID}","enterpriseTaxId":"0312345678","expirationTime":${GOLDEN_EXP_SEC},"gtin14":"08934563138165","issuerOrgHash":"${expectedIssuerOrgHash}","masterProductHash":"${expectedMasterProductHash}","masterProductId":"${GOLDEN_MASTER_PRODUCT_ID}","originCountry":"VN","schema":"rate.product.origin.v1","verifiedAt":${GOLDEN_NOW_SEC},"verifierTier":1}`;

    const expectedJcsBytes = new TextEncoder().encode(expectedCanonicalJson);

    assert.equal(built.canonicalJcsJson, expectedCanonicalJson);
    assert.deepEqual(built.canonicalJcsBytes, expectedJcsBytes);
    assert.equal(canonicalizeJcs(built.evidenceBundle), expectedCanonicalJson);
    assert.deepEqual(
      canonicalizeJcsBytes(built.evidenceBundle),
      expectedJcsBytes
    );
    assert.equal(nodeSha256Hex(expectedJcsBytes), expectedBundleHash);
    assert.equal(built.payload.certBundleHash, expectedBundleHash);
    assert.equal(
      computeCertBundleHash(built.evidenceBundle),
      expectedBundleHash
    );
    assert.equal(
      built.payload.certBundleHash,
      computeSha256Hex(built.canonicalJcsBytes)
    );
  });

  it('rejects PII fields, PII values, and 12-digit personal/household MST (CCCD) fail-closed', () => {
    const assertCode = (
      fn: () => unknown,
      code: OriginAttestationValidationError['code']
    ): void => {
      assert.throws(fn, (err: unknown) => {
        assert.ok(err instanceof OriginAttestationValidationError);
        assert.equal(err.code, code);
        return true;
      });
    };

    assertCode(
      () => assertZeroPiiEvidence({ imei: '356938035643809' }),
      'PII_FIELD_NOT_ALLOWED'
    );
    assertCode(
      () => assertZeroPiiEvidence({ holderName: 'buyer@example.com' }),
      'PII_VALUE_NOT_ALLOWED'
    );
    assertCode(
      () => validateEnterpriseTaxId('079095001234'),
      'PERSONAL_MST_CCCD_NOT_ALLOWED'
    );
    assertCode(
      () =>
        buildOriginAttestationPayload(
          createGoldenInput({ enterpriseTaxId: '079095001234' })
        ),
      'PERSONAL_MST_CCCD_NOT_ALLOWED'
    );
    assertCode(
      () =>
        buildOriginAttestationPayload({
          ...createGoldenInput(),
          phone: '+84901234567',
        } as BuildOriginAttestationInput),
      'PII_FIELD_NOT_ALLOWED'
    );
  });

  it('evaluates long pathological whitespace and percent inputs in linear time (ReDoS regression)', () => {
    const startMs = performance.now();

    // Non-control long inputs targeting email ('%') and labeled CCCD/IMEI (' ') scanners
    assertZeroPiiEvidence({ holderName: `${'%'.repeat(5000)}X` });
    assertZeroPiiEvidence({ holderName: `CCCD${' '.repeat(5000)}X` });
    assertZeroPiiEvidence({ holderName: `IMEI${' '.repeat(5000)}X` });

    // Control-char '\t'.repeat(5000) inputs fail closed immediately with PII_VALUE_NOT_ALLOWED
    for (const payload of [
      `CCCD${'\t'.repeat(5000)}X`,
      `IMEI${'\t'.repeat(5000)}X`,
      `${'\t'.repeat(5000)}`,
    ]) {
      assert.throws(
        () => assertZeroPiiEvidence({ holderName: payload }),
        (err: unknown) =>
          err instanceof OriginAttestationValidationError &&
          err.code === 'PII_VALUE_NOT_ALLOWED'
      );
    }

    // Confirm real labeled CCCD/IMEI and email values still reject after linear-time refactor
    assert.throws(
      () => assertZeroPiiEvidence({ holderName: 'cccd: cccd: 079095001234' }),
      (err: unknown) =>
        err instanceof OriginAttestationValidationError &&
        err.code === 'PERSONAL_MST_CCCD_NOT_ALLOWED'
    );
    assert.throws(
      () => assertZeroPiiEvidence({ holderName: 'IMEISV # 3569380356438091' }),
      (err: unknown) =>
        err instanceof OriginAttestationValidationError &&
        err.code === 'PII_VALUE_NOT_ALLOWED'
    );
    assert.throws(
      () => assertZeroPiiEvidence({ holderName: 'info@brand.co.vn' }),
      (err: unknown) =>
        err instanceof OriginAttestationValidationError &&
        err.code === 'PII_VALUE_NOT_ALLOWED'
    );

    const elapsedMs = performance.now() - startMs;
    assert.ok(
      elapsedMs < 500,
      `Expected linear-time PII checks (<500ms), took ${elapsedMs.toFixed(1)}ms`
    );
  });
});
