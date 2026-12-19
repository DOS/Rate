import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DOS_CHAIN_MAINNET_CONFIG,
  DOS_CHAIN_TESTNET_CONFIG,
  MAX_VERIFIED_AT_CLOCK_SKEW_SECONDS,
  MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS,
  OriginAttestationValidationError,
  RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION,
  RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
  assertZeroPiiEvidence,
  buildDosChainAttestationUrl,
  buildDosChainVerifyApiUrl,
  buildOriginAttestationPayload,
  buildOriginEvidencePath,
  canonicalizeJcs,
  canonicalizeJcsBytes,
  computeCertBundleHash,
  computeIssuerOrgHash,
  computeMasterProductHash,
  computeSha256Hex,
  getDosChainConfig,
  isPersonalOrHouseholdMst,
  keccak256Utf8,
  parseOriginEvidenceChainParam,
  parseOriginEvidenceUidParam,
  validateEnterpriseTaxId,
  type BuildOriginAttestationInput,
} from '../product-origin-attestation';

const SAMPLE_MASTER_PRODUCT_ID = '22222222-2222-4222-8222-222222222221';
const SAMPLE_DOS_ORG_ID = '99999999-9999-4999-8999-999999999991';
const SAMPLE_NOW_SEC = 1_800_000_000;
const SAMPLE_EXP_SEC = SAMPLE_NOW_SEC + 86_400 * 30;
const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c' as const;

function createValidInput(
  overrides: Partial<BuildOriginAttestationInput> = {}
): BuildOriginAttestationInput {
  return {
    masterProductId: SAMPLE_MASTER_PRODUCT_ID,
    gtin14: '8934563138165', // valid EAN-13 -> zero-padded to 08934563138165
    originCountry: 'vn',
    dosOrgId: SAMPLE_DOS_ORG_ID,
    enterpriseTaxId: '0312345678', // HCMC 10-digit enterprise MST starting with 03
    now: SAMPLE_NOW_SEC,
    verifiedAt: SAMPLE_NOW_SEC,
    expirationTime: SAMPLE_EXP_SEC,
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

function assertValidationError(
  fn: () => unknown,
  expectedCode: OriginAttestationValidationError['code']
): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(
      err instanceof OriginAttestationValidationError,
      `Expected OriginAttestationValidationError, got ${String(err)}`
    );
    assert.equal(err.code, expectedCode);
    return true;
  });
}

describe('product-origin-attestation (DOS/Rate#4358)', () => {
  describe('Canonical DOS Chain Mainnet (7979) & Testnet (3939) config', () => {
    it('exports canonical contract addresses, genesis hashes, and verify URLs', () => {
      assert.equal(DOS_CHAIN_MAINNET_CONFIG.chainId, 7979);
      assert.equal(
        DOS_CHAIN_MAINNET_CONFIG.contracts.EAS,
        '0x79799066b2b5072E4B154Bedde14Dbc22caa0EA5'
      );
      assert.equal(
        DOS_CHAIN_MAINNET_CONFIG.contracts.SchemaRegistry,
        '0x7979E91c465d3dde4faA7a6601b5b2c1C66c9999'
      );
      assert.equal(
        DOS_CHAIN_MAINNET_CONFIG.contracts.DOSAttester,
        '0x7979f1310d4e608f7E0f75C44228de40DAeAa77E'
      );
      assert.equal(
        DOS_CHAIN_MAINNET_CONFIG.contracts.DOSResolver,
        '0x79792c983a052A24165E988b91690C34f815b055'
      );
      assert.equal(
        DOS_CHAIN_MAINNET_CONFIG.contracts.DOSVerifier,
        '0x797945b5d4bd23c83efe81ca652e66eafd2dc0de'
      );
      assert.equal(
        DOS_CHAIN_MAINNET_CONFIG.verifyApiUrl,
        'https://doschain.com/api/v1/attestation'
      );
      assert.equal(DOS_CHAIN_MAINNET_CONFIG.explorerUrl, 'https://doscan.io');

      assert.equal(DOS_CHAIN_TESTNET_CONFIG.chainId, 3939);
      assert.equal(
        DOS_CHAIN_TESTNET_CONFIG.contracts.EAS,
        '0x393914754BfE6f08915eB4ec5321ADBD5Cff0EA5'
      );
      assert.equal(
        DOS_CHAIN_TESTNET_CONFIG.contracts.SchemaRegistry,
        '0x39396aB64CFC0434C8C75043c2223609e5895C4e'
      );
      assert.equal(
        DOS_CHAIN_TESTNET_CONFIG.contracts.DOSAttester,
        '0x3939Fa6941dd1e5F0859a7eDD79B12192159a77E'
      );
      assert.equal(
        DOS_CHAIN_TESTNET_CONFIG.contracts.DOSResolver,
        '0x39399217BeA8ad60756b6e258Bb453cbD619b055'
      );
      assert.equal(
        DOS_CHAIN_TESTNET_CONFIG.contracts.DOSVerifier,
        '0x3939880B183b8dC3a8b809F7BFEdcF8AfCB0C0de'
      );
      assert.equal(DOS_CHAIN_MAINNET_CONFIG.registeredSchemaUid, null);
      assert.equal(
        DOS_CHAIN_TESTNET_CONFIG.registeredSchemaUid,
        '0x3d3991323a7deff5d6f4f856145e952ca135a7d5c10b974a2ad80d2f2c6758f2'
      );

      assert.equal(getDosChainConfig(7979), DOS_CHAIN_MAINNET_CONFIG);
      assert.equal(getDosChainConfig('mainnet'), DOS_CHAIN_MAINNET_CONFIG);
      assert.equal(getDosChainConfig(3939), DOS_CHAIN_TESTNET_CONFIG);
      assert.equal(getDosChainConfig('testnet'), DOS_CHAIN_TESTNET_CONFIG);

      assert.equal(
        buildOriginEvidencePath(SAMPLE_UID),
        `/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`
      );
      assert.equal(
        buildOriginEvidencePath(SAMPLE_UID, 'mainnet'),
        `/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`
      );
      assert.equal(
        buildOriginEvidencePath(SAMPLE_UID, 'testnet'),
        `/api/v1/rate/origin-evidence/${SAMPLE_UID}.json?chain=testnet`
      );
      assert.equal(parseOriginEvidenceChainParam(undefined), 7979);
      assert.equal(parseOriginEvidenceChainParam(null), 7979);
      assert.equal(parseOriginEvidenceChainParam('mainnet'), 7979);
      assert.equal(parseOriginEvidenceChainParam('MAINNET'), 7979);
      assert.equal(parseOriginEvidenceChainParam('7979'), 7979);
      assert.equal(parseOriginEvidenceChainParam('testnet'), 3939);
      assert.equal(parseOriginEvidenceChainParam('Testnet'), 3939);
      assert.equal(parseOriginEvidenceChainParam('3939'), 3939);
      for (const badChain of ['', ' ', '1', 'sepolia', '7979.0', 7979]) {
        assert.equal(
          parseOriginEvidenceChainParam(badChain),
          null,
          `Expected null for invalid chain ${String(badChain)}`
        );
      }
      assert.equal(
        buildDosChainVerifyApiUrl(SAMPLE_UID, 'mainnet'),
        `https://doschain.com/api/v1/attestation?uid=${SAMPLE_UID}&network=mainnet`
      );
      assert.equal(
        buildDosChainAttestationUrl(SAMPLE_UID, 'testnet'),
        `https://doschain.com/attestation/${SAMPLE_UID}`
      );
    });

    it('parses valid UID path params with or without .json suffix and rejects malformed inputs', () => {
      const upperUid = SAMPLE_UID.toUpperCase().replace('0X', '0x');
      assert.equal(parseOriginEvidenceUidParam(SAMPLE_UID), SAMPLE_UID);
      assert.equal(
        parseOriginEvidenceUidParam(`${SAMPLE_UID}.json`),
        SAMPLE_UID
      );
      assert.equal(parseOriginEvidenceUidParam(`${upperUid}.json`), SAMPLE_UID);

      for (const bad of [
        '',
        '0x1234',
        SAMPLE_UID.slice(2), // missing 0x
        `${SAMPLE_UID}a`, // 65 hex chars
        `${SAMPLE_UID}.txt`,
        `${SAMPLE_UID}.json.json`,
        `${SAMPLE_UID}.JSON`,
        `../${SAMPLE_UID}.json`,
        ` ${SAMPLE_UID} `,
        null,
        undefined,
      ]) {
        assert.equal(
          parseOriginEvidenceUidParam(bad),
          null,
          `Expected null for invalid UID ${String(bad)}`
        );
      }
    });
  });

  describe('RFC 8785 (JCS) canonicalizer and SHA-256 determinism', () => {
    it('sorts object keys by UTF-16 code units per RFC 8785 Section 3.2.3', () => {
      // RFC 8785 Section 3.2.3 canonical sorting example:
      // U+1F600 (surrogate pair D83D DE00) MUST sort before U+FB33 (FB33) in UTF-16!
      const input = {
        '\u20ac': 'Euro Sign',
        '\r': 'Carriage Return',
        '1': 'One',
        '\u0080': 'Control',
        '\ufb33': 'Hebrew Letter Dalet With Dagesh',
        '\ud83d\ude00': 'Emoji: Grinning Face',
      };
      assert.equal(
        canonicalizeJcs(input),
        '{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u20ac":"Euro Sign","\ud83d\ude00":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}'
      );
    });

    it('escapes control chars and quotes properly without escaping forward slash or UTF-8', () => {
      const value = {
        url: 'https://dav.gov.vn/a/b',
        controls: '\u0000\u0007\b\t\n\f\r\u001f"\\',
        vi: 'Công bố sản phẩm Việt Nam',
        negZero: -0,
        small: 1e-7,
        big: 1e21,
        omitted: undefined,
      };
      assert.equal(
        canonicalizeJcs(value),
        '{"big":1e+21,"controls":"\\u0000\\u0007\\b\\t\\n\\f\\r\\u001f\\"\\\\","negZero":0,"small":1e-7,"url":"https://dav.gov.vn/a/b","vi":"Công bố sản phẩm Việt Nam"}'
      );
    });

    it('produces identical SHA-256 hashes regardless of property insertion order', () => {
      const a = {
        z: 1,
        nested: { b: true, a: [3, 2, 1] },
        a: 'hello',
      };
      const b = {
        a: 'hello',
        nested: { a: [3, 2, 1], b: true },
        z: 1,
      };
      assert.equal(canonicalizeJcs(a), canonicalizeJcs(b));
      assert.equal(computeCertBundleHash(a), computeCertBundleHash(b));
      assert.equal(
        computeCertBundleHash(a),
        computeSha256Hex(canonicalizeJcsBytes(a))
      );
    });

    it('fails closed on non-finite numbers, lone surrogates, circular refs, and non-plain objects', () => {
      assertValidationError(
        () => canonicalizeJcs(Number.NaN),
        'INVALID_JCS_VALUE'
      );
      assertValidationError(
        () => canonicalizeJcs(Number.POSITIVE_INFINITY),
        'INVALID_JCS_VALUE'
      );
      assertValidationError(
        () => canonicalizeJcs({ bad: '\uD800' }),
        'INVALID_JCS_VALUE'
      );
      assertValidationError(
        () => canonicalizeJcs([1, undefined, 3]),
        'INVALID_JCS_VALUE'
      );
      assertValidationError(
        () => canonicalizeJcs(new Date()),
        'INVALID_JCS_VALUE'
      );
      assertValidationError(() => canonicalizeJcs(123n), 'INVALID_JCS_VALUE');
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      assertValidationError(() => canonicalizeJcs(cyclic), 'INVALID_JCS_VALUE');
    });
  });

  describe('Ethereum Keccak-256 and domain-separated hashes', () => {
    it('matches standard Ethereum Keccak-256 test vectors (0x01..0x80 padding)', () => {
      assert.equal(
        keccak256Utf8(''),
        '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'
      );
      assert.equal(
        keccak256Utf8('abc'),
        '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45'
      );
      assert.equal(
        keccak256Utf8('testing'),
        '0x5f16f4c7f149ac4f9510d9cf8cf384038ad348b3bcdc01915f95de12df9d1b02'
      );
      // Keccak-256 rate boundary (135, 136, 137 bytes) and multi-block (200 bytes)
      // Cross-verified against viem keccak256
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
      assert.equal(
        keccak256Utf8('a'.repeat(200)),
        '0x96ea54061def936c4be90b518992fdc6f12f535068a256229aca54267b4d084d'
      );
    });

    it('computes domain-separated masterProductHash and issuerOrgHash and rejects raw MSTs', () => {
      const upperUuid = SAMPLE_MASTER_PRODUCT_ID.toUpperCase();
      assert.equal(
        computeMasterProductHash(upperUuid),
        keccak256Utf8(`RATE_PRODUCT_V1:${SAMPLE_MASTER_PRODUCT_ID}`)
      );
      assert.equal(
        computeIssuerOrgHash(SAMPLE_DOS_ORG_ID.toUpperCase()),
        keccak256Utf8(`DOS_ORG_V1:${SAMPLE_DOS_ORG_ID}`)
      );

      // Must reject raw 10-digit enterprise MST and 12-digit personal CCCD MST in dosOrgId
      assertValidationError(
        () => computeIssuerOrgHash('0312345678'),
        'INVALID_DOS_ORG_ID'
      );
      assertValidationError(
        () => computeIssuerOrgHash('079095001234'),
        'PERSONAL_MST_CCCD_NOT_ALLOWED'
      );
      assertValidationError(
        () => computeMasterProductHash('not-a-uuid'),
        'INVALID_MASTER_PRODUCT_ID'
      );
    });
  });

  describe('Zero-PII and Vietnam Circular 86/2024/TT-BTC 12-digit MST guard', () => {
    it('allows 10/13-digit enterprise MSTs and 20-char LEIs while rejecting 12-digit citizen CCCD MSTs', () => {
      assert.equal(validateEnterpriseTaxId('0312345678'), '0312345678');
      assert.equal(validateEnterpriseTaxId('0312345678-001'), '0312345678-001');
      assert.equal(validateEnterpriseTaxId('0312345678001'), '0312345678-001');
      assert.equal(
        validateEnterpriseTaxId('5493001kjtiigc8y1r12'),
        '5493001KJTIIGC8Y1R12'
      );

      assert.equal(isPersonalOrHouseholdMst('079095001234'), true);
      assert.equal(isPersonalOrHouseholdMst('079-095-001-234'), true);
      assert.equal(isPersonalOrHouseholdMst('0312345678'), false);

      for (const personalMst of [
        '079095001234',
        '001099012345',
        '079 095 001 234',
        '079-095-001-234',
      ]) {
        assertValidationError(
          () => validateEnterpriseTaxId(personalMst),
          'PERSONAL_MST_CCCD_NOT_ALLOWED'
        );
      }

      assertValidationError(
        () => validateEnterpriseTaxId('12345'),
        'INVALID_ENTERPRISE_TAX_ID'
      );
    });

    it('rejects forbidden PII fields and PII string values fail-closed', () => {
      for (const forbiddenObj of [
        { imei: '356938035643809' },
        { serialNumber: 'F2LZN123ABCD' },
        { client_ip: '203.0.113.42' },
        { userEmail: 'buyer@example.com' },
        { contact_phone: '+84901234567' },
        { cccd: '079095001234' },
        { personal_mst: '079095001234' },
      ]) {
        assertValidationError(
          () => assertZeroPiiEvidence(forbiddenObj),
          'PII_FIELD_NOT_ALLOWED'
        );
      }

      for (const badText of [
        'Contact support@brand.vn for details',
        'Reported from 203.0.113.10',
        'IPv6 client 2001:db8::1',
        'Call +84 90 123 4567',
        'Hotline 0901234567',
        'IMEI:356938035643809',
        'Device 356938035643809',
      ]) {
        assertValidationError(
          () => assertZeroPiiEvidence({ holderName: badText }),
          'PII_VALUE_NOT_ALLOWED'
        );
      }

      assertValidationError(
        () => assertZeroPiiEvidence({ holderName: 'CCCD: 079095001234' }),
        'PERSONAL_MST_CCCD_NOT_ALLOWED'
      );
      assertValidationError(
        () => assertZeroPiiEvidence({ holderName: '079095001234' }),
        'PERSONAL_MST_CCCD_NOT_ALLOWED'
      );
    });
  });

  describe('buildOriginAttestationPayload (rate.product.origin.v1)', () => {
    it('builds deterministic Tier 1, Tier 2, and Tier 3 payloads with matching JCS SHA-256', () => {
      const builtTier1 = buildOriginAttestationPayload(createValidInput());
      assert.equal(builtTier1.schema, RATE_PRODUCT_ORIGIN_SCHEMA_NAME);
      assert.equal(
        builtTier1.schemaDefinition,
        RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION
      );
      assert.equal(builtTier1.payload.gtin14, '08934563138165');
      assert.equal(builtTier1.payload.originCountry, 'VN');
      assert.equal(builtTier1.payload.originCountryBytes2, '0x564e');
      assert.equal(builtTier1.payload.verifierTier, 1);
      assert.equal(builtTier1.payload.activeCertCount, 1);
      assert.equal(builtTier1.payload.verifiedAt, SAMPLE_NOW_SEC);
      assert.equal(builtTier1.easHeader.expirationTime, SAMPLE_EXP_SEC);
      assert.equal(builtTier1.easHeader.revocable, true);
      assert.equal(
        builtTier1.payload.certBundleHash,
        computeSha256Hex(builtTier1.canonicalJcsBytes)
      );
      assert.equal(
        Buffer.from(builtTier1.canonicalJcsBytes).toString('utf8'),
        builtTier1.canonicalJcsJson
      );

      // Tier 2 (brand_attested)
      const builtTier2 = buildOriginAttestationPayload(
        createValidInput({
          certifications: [
            {
              certType: 'vn_cr_ict',
              certNumber: 'A0123456789012',
              issuingAuthority: 'VNTA',
              verificationStatus: 'brand_attested',
              provenance: 'brand_official',
            },
          ],
        })
      );
      assert.equal(builtTier2.payload.verifierTier, 2);

      // Tier 3 (both authority_matched and brand_attested) with deterministic sorting
      const certA = {
        certType: 'vn_cbmp' as const,
        certNumber: 'CBMP-001/26/CBMP-QLD',
        issuingAuthority: 'DAV',
        verificationStatus: 'authority_matched' as const,
        provenance: 'regulatory_registry' as const,
      };
      const certB = {
        certType: 'vn_cr_ict' as const,
        certNumber: 'A0123456789012',
        issuingAuthority: 'VNTA',
        verificationStatus: 'brand_attested' as const,
        provenance: 'brand_official' as const,
      };
      const builtOrder1 = buildOriginAttestationPayload(
        createValidInput({ certifications: [certA, certB] })
      );
      const builtOrder2 = buildOriginAttestationPayload(
        createValidInput({ certifications: [certB, certA] })
      );
      assert.equal(builtOrder1.payload.verifierTier, 3);
      assert.equal(builtOrder1.payload.activeCertCount, 2);
      assert.equal(builtOrder1.canonicalJcsJson, builtOrder2.canonicalJcsJson);
      assert.equal(
        builtOrder1.payload.certBundleHash,
        builtOrder2.payload.certBundleHash
      );
    });

    it('rejects open_catalog, community_verified, non-verified cert statuses, and activeCertCount < 1', () => {
      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({
              certifications: [
                {
                  certType: 'vn_cbmp',
                  certNumber: 'CBMP-001/26/CBMP-QLD',
                  issuingAuthority: 'DAV',
                  verificationStatus: 'authority_matched',
                  provenance: 'open_catalog',
                },
              ],
            })
          ),
        'DISALLOWED_PROVENANCE'
      );

      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({
              certifications: [
                {
                  certType: 'vn_cbmp',
                  certNumber: 'CBMP-001/26/CBMP-QLD',
                  issuingAuthority: 'DAV',
                  verificationStatus: 'authority_matched',
                  provenance: 'community_verified',
                },
              ],
            })
          ),
        'DISALLOWED_PROVENANCE'
      );

      for (const badStatus of ['format_valid', 'expired', 'revoked'] as const) {
        assertValidationError(
          () =>
            buildOriginAttestationPayload(
              createValidInput({
                certifications: [
                  {
                    certType: 'vn_cbmp',
                    certNumber: 'CBMP-001/26/CBMP-QLD',
                    issuingAuthority: 'DAV',
                    verificationStatus: badStatus,
                    provenance: 'regulatory_registry',
                  },
                ],
              })
            ),
          'DISALLOWED_CERT_STATUS'
        );
      }

      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({ certifications: [] })
          ),
        'INSUFFICIENT_ACTIVE_CERTS'
      );
    });

    it('enforces expirationTime > now + 3600s boundary and cert expiration cap', () => {
      // Exact boundary now + 3600 MUST fail (strict >)
      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({
              expirationTime:
                SAMPLE_NOW_SEC + MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS,
            })
          ),
        'EXPIRATION_TOO_SOON'
      );

      // now + 3601 MUST succeed
      const built = buildOriginAttestationPayload(
        createValidInput({
          expirationTime:
            SAMPLE_NOW_SEC + MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS + 1,
        })
      );
      assert.equal(
        built.easHeader.expirationTime,
        SAMPLE_NOW_SEC + MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS + 1
      );

      // Missing expirationTime when no cert has expiresAt -> EXPIRATION_REQUIRED
      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({
              expirationTime: undefined,
              certifications: [
                {
                  certType: 'vn_cr_ict',
                  certNumber: 'A0123456789012',
                  issuingAuthority: 'VNTA',
                  verificationStatus: 'authority_matched',
                  provenance: 'regulatory_registry',
                },
              ],
            })
          ),
        'EXPIRATION_REQUIRED'
      );

      // Derived expirationTime from earliest cert expiresAt when omitted
      const derived = buildOriginAttestationPayload(
        createValidInput({ expirationTime: undefined })
      );
      assert.equal(
        derived.easHeader.expirationTime,
        Math.floor(Date.parse('2030-01-15T23:59:59Z') / 1000)
      );

      // Explicit expirationTime exceeding earliest cert expiresAt -> rejected
      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({
              expirationTime: Math.floor(
                Date.parse('2035-01-01T00:00:00Z') / 1000
              ),
            })
          ),
        'EXPIRATION_TOO_SOON'
      );

      // verifiedAt within allowed small clock skew (+300s) is accepted
      const withinSkew = buildOriginAttestationPayload(
        createValidInput({
          verifiedAt: SAMPLE_NOW_SEC + MAX_VERIFIED_AT_CLOCK_SKEW_SECONDS,
        })
      );
      assert.equal(
        withinSkew.payload.verifiedAt,
        SAMPLE_NOW_SEC + MAX_VERIFIED_AT_CLOCK_SKEW_SECONDS
      );

      // verifiedAt beyond allowed future clock skew -> INVALID_VERIFIED_AT
      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({
              verifiedAt:
                SAMPLE_NOW_SEC + MAX_VERIFIED_AT_CLOCK_SKEW_SECONDS + 1,
            })
          ),
        'INVALID_VERIFIED_AT'
      );

      // verifiedAt >= expirationTime -> INVALID_VERIFIED_AT
      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({
              verifiedAt: SAMPLE_EXP_SEC,
              expirationTime: SAMPLE_EXP_SEC,
            })
          ),
        'INVALID_VERIFIED_AT'
      );
    });

    it('rejects 12-digit personal MST, IMEI, mismatched verifierTier, and sneaky extra PII keys on input', () => {
      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({ enterpriseTaxId: '079095001234' })
          ),
        'PERSONAL_MST_CCCD_NOT_ALLOWED'
      );

      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({ gtin14: '356938035643809' })
          ),
        'PII_VALUE_NOT_ALLOWED'
      );

      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({ gtin14: '8934563138164' })
          ),
        'INVALID_GTIN'
      );

      assertValidationError(
        () =>
          buildOriginAttestationPayload(createValidInput({ verifierTier: 3 })),
        'INVALID_VERIFIER_TIER'
      );

      // Valid UUIDs whose final 12-hex-char segment coincidentally contains a 10-digit
      // VN-mobile-like sequence or 12 numeric digits must NOT trigger false-positive PII errors
      const uuidWithMobileLikeSegment = buildOriginAttestationPayload(
        createValidInput({
          masterProductId: '22222222-2222-4222-8222-a0912345678b',
          dosOrgId: '99999999-9999-4999-8999-079095001234',
        })
      );
      assert.equal(
        uuidWithMobileLikeSegment.evidenceBundle.masterProductId,
        '22222222-2222-4222-8222-a0912345678b'
      );
      assert.equal(
        uuidWithMobileLikeSegment.evidenceBundle.dosOrgId,
        '99999999-9999-4999-8999-079095001234'
      );

      // Sneaky extra PII property passed on input object must fail closed
      const sneakyInput = {
        ...createValidInput(),
        imei: '356938035643809',
      } as BuildOriginAttestationInput;
      assertValidationError(
        () => buildOriginAttestationPayload(sneakyInput),
        'PII_FIELD_NOT_ALLOWED'
      );

      // Rollover calendar date must be rejected
      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({
              certifications: [
                {
                  certType: 'vn_cbmp',
                  certNumber: 'CBMP-001/26/CBMP-QLD',
                  issuingAuthority: 'DAV',
                  expiresAt: '2026-02-30',
                  verificationStatus: 'authority_matched',
                  provenance: 'regulatory_registry',
                },
              ],
            })
          ),
        'INVALID_CERTIFICATION'
      );

      // Non-string runtime fields from untyped JSON must throw OriginAttestationValidationError (not TypeError)
      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({
              certifications: [
                {
                  certType: 'vn_cbmp',
                  certNumber: 'CBMP-001/26/CBMP-QLD',
                  issuingAuthority: 'DAV',
                  holderName: 12345 as unknown as string,
                  verificationStatus: 'authority_matched',
                  provenance: 'regulatory_registry',
                },
              ],
            })
          ),
        'INVALID_CERTIFICATION'
      );
      assertValidationError(
        () =>
          buildOriginAttestationPayload(
            createValidInput({
              certifications: [
                {
                  certType: 'vn_cbmp',
                  certNumber: 'CBMP-001/26/CBMP-QLD',
                  issuingAuthority: 'DAV',
                  officialLookupUrl: 99999 as unknown as string,
                  verificationStatus: 'authority_matched',
                  provenance: 'regulatory_registry',
                },
              ],
            })
          ),
        'INVALID_CERTIFICATION'
      );
    });
  });
});
