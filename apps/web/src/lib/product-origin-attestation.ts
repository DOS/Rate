/**
 * Phase 3 DOS Chain Option A (MVP) Product Origin Attestation library
 * (DOS/Rate#4358, core extracted to `@repo/shared-data/origin` in DOS/Rate#4696).
 *
 * Re-exports the canonical runtime-neutral attestation core from
 * `@repo/shared-data/origin` alongside browser-safe client verifier helpers
 * from `./product-origin-verify-client` for 100% backwards compatibility with
 * all `@repo/web` consumers and unit tests.
 */

export {
  DOS_CHAIN_MAINNET_CONFIG,
  DOS_CHAIN_NETWORKS,
  DOS_CHAIN_TESTNET_CONFIG,
  ISSUER_ORG_HASH_PREFIX,
  MASTER_PRODUCT_HASH_PREFIX,
  MAX_ACTIVE_CERT_COUNT,
  MAX_JCS_DEPTH,
  MAX_VERIFIED_AT_CLOCK_SKEW_SECONDS,
  MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS,
  OriginAttestationValidationError,
  RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION,
  RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
  assertZeroPiiEvidence,
  buildDosChainAttestationUrl,
  buildDosChainTxUrl,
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
  keccak256Bytes,
  keccak256Utf8,
  normalizeHex32,
  parseOriginEvidenceChainParam,
  parseOriginEvidenceUidParam,
  validateEnterpriseTaxId,
  type BuildOriginAttestationInput,
  type BuiltOriginAttestation,
  type CanonicalOriginCertificationEvidence,
  type DosChainContractAddresses,
  type DosChainId,
  type DosChainNetworkConfig,
  type DosChainNetworkName,
  type Hex32,
  type HexAddress,
  type HexBytes2,
  type OriginAttestationCertificationInput,
  type OriginAttestationEasPayload,
  type OriginAttestationErrorCode,
  type OriginEvidenceBundleV1,
  type OriginVerifierTier,
} from '@repo/shared-data/origin';

export {
  DOS_CHAIN_VERIFY_ORIGIN,
  PRODUCT_ATTESTATION_REVOCATION_REASONS,
  PRODUCT_ATTESTATION_STATUSES,
  getDosChainNetworkFromChainId,
  normalizeProductAttestationSummary,
  truncateHexMiddle,
  verifyOriginProofClient,
  type OriginProofFailureReason,
  type OriginProofVerificationResult,
  type OriginProofVerificationStatus,
  type ProductAttestationRevocationReason,
  type ProductAttestationStatus,
  type ProductAttestationSummary,
  type VerifyOriginProofClientInput,
} from './product-origin-verify-client';
