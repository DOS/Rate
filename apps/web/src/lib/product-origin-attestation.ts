/**
 * Phase 3 DOS Chain Option A (MVP) Product Origin Attestation library
 * (DOS/Rate#4358, approved proposal:
 * Docs/Proposals/2026-12-19-xac-thuc-nguon-goc-dos-chain-phase-3.html).
 *
 * Responsibilities:
 * 1. Canonical DOS Chain Mainnet (7979) and Testnet (3939) contract addresses,
 *    genesis hashes, verify API URLs, and explorer URLs matching
 *    DOS-Chain/packages/agent-sdk/src/chains.ts and DOS.Me constants.
 * 2. Deterministic RFC 8785 (JCS) canonical JSON serializer (`canonicalizeJcs`)
 *    and SHA-256 digester (`computeSha256Hex`, `computeCertBundleHash`).
 * 3. Dependency-free Ethereum Keccak-256 (`keccak256Bytes`, `keccak256Utf8`)
 *    for domain-separated `masterProductHash` (`RATE_PRODUCT_V1:`) and
 *    `issuerOrgHash` (`DOS_ORG_V1:`).
 * 4. Fail-closed Zero-PII & Vietnam Circular 86/2024/TT-BTC MST guards:
 *    strictly rejects `open_catalog` / `community_verified`, `activeCertCount < 1`,
 *    `expirationTime <= now + 3600`, IMEI / personal serials / emails / phones /
 *    IPs, and 12-digit personal/household MSTs (citizen CCCDs).
 * 5. Payload builder (`buildOriginAttestationPayload`) matching EAS schema
 *    `rate.product.origin.v1`.
 */

import { createHash } from 'node:crypto';
import {
  PRODUCT_CERTIFICATION_TYPES,
  normalizeGtinQuery,
  sanitizeExternalHttpUrl,
  type ProductCertificationType,
  type ProductCertificationVerificationStatus,
  type ProductOriginProvenance,
} from './product-origin-profile';

export type Hex32 = `0x${string}`;
export type HexAddress = `0x${string}`;
export type HexBytes2 = `0x${string}`;
export type DosChainNetworkName = 'mainnet' | 'testnet';
export type DosChainId = 7979 | 3939;

/**
 * EAS verifierTier scale for `rate.product.origin.v1`:
 * - `1`: Matched against Vietnam regulatory authority registry (`authority_matched`)
 * - `2`: Attested by verified brand/distributor via DOS.Me OrgVerify (`brand_attested`)
 * - `3`: Matched against both authority registry and verified brand/distributor
 */
export type OriginVerifierTier = 1 | 2 | 3;

export const RATE_PRODUCT_ORIGIN_SCHEMA_NAME =
  'rate.product.origin.v1' as const;

export const RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION =
  'bytes32 masterProductHash,string gtin14,bytes2 originCountry,bytes32 certBundleHash,bytes32 issuerOrgHash,uint8 verifierTier,uint8 activeCertCount,uint64 verifiedAt' as const;

export const MASTER_PRODUCT_HASH_PREFIX = 'RATE_PRODUCT_V1:' as const;
export const ISSUER_ORG_HASH_PREFIX = 'DOS_ORG_V1:' as const;

/**
 * Minimum safety lead time (in seconds) required between `now` and
 * `AttestationRequestData.expirationTime` when batching `multiAttest()` calls
 * so near-expiring items cannot revert an entire batch on-chain.
 */
export const MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS = 3600;
export const MAX_VERIFIED_AT_CLOCK_SKEW_SECONDS = 300;
export const MAX_ACTIVE_CERT_COUNT = 255;
export const MAX_JCS_DEPTH = 64;

export interface DosChainContractAddresses {
  readonly EAS: HexAddress;
  readonly SchemaRegistry: HexAddress;
  readonly Indexer: HexAddress;
  readonly DOSAttester: HexAddress;
  readonly DOSResolver: HexAddress;
  readonly DOSVerifier: HexAddress;
}

export interface DosChainNetworkConfig {
  readonly network: DosChainNetworkName;
  readonly label: string;
  readonly chainId: DosChainId;
  readonly caip2: `eip155:${DosChainId}`;
  readonly genesisHash: Hex32;
  readonly rpcUrl: string;
  readonly explorerUrl: string;
  readonly verifyApiUrl: string;
  readonly attestationExplorerBaseUrl: string;
  readonly contracts: DosChainContractAddresses;
  readonly schemas: {
    readonly entityFlag: Hex32;
  };
  /**
   * Optional registered EAS schema UID for `rate.product.origin.v1` on this
   * network (pinned once `DOS/DOS.Me#3008` deploys the schema on-chain).
   * When non-null, fail-closed client verification rejects any mismatch.
   */
  readonly registeredSchemaUid: Hex32 | null;
}

/**
 * Canonical DOS Chain Mainnet (7979) constants verified against
 * `DOS-Chain/packages/agent-sdk/src/chains.ts` and
 * `DOS.Me/apps/api/src/modules/attestation/constants/index.ts`.
 */
export const DOS_CHAIN_MAINNET_CONFIG: DosChainNetworkConfig = {
  network: 'mainnet',
  label: 'DOS Chain Mainnet',
  chainId: 7979,
  caip2: 'eip155:7979',
  genesisHash:
    '0x3b5fbd6089c79e21843f16384316ad75de4951f8bb2d0f26e3ce12e984e2e82b',
  rpcUrl: 'https://main.doschain.com',
  explorerUrl: 'https://doscan.io',
  verifyApiUrl: 'https://doschain.com/api/v1/attestation',
  attestationExplorerBaseUrl: 'https://doschain.com/attestation',
  contracts: {
    EAS: '0x79799066b2b5072E4B154Bedde14Dbc22caa0EA5',
    SchemaRegistry: '0x7979E91c465d3dde4faA7a6601b5b2c1C66c9999',
    Indexer: '0x79790d42648B9Cb2EC1Cda9BAAE9c04cBD731D96',
    DOSAttester: '0x7979f1310d4e608f7E0f75C44228de40DAeAa77E',
    DOSResolver: '0x79792c983a052A24165E988b91690C34f815b055',
    DOSVerifier: '0x797945b5d4bd23c83efe81ca652e66eafd2dc0de',
  },
  schemas: {
    entityFlag:
      '0x59a2a28a81d3ddf7a90c71239597d5ee2dd178f89ac60094a4d1298781241749',
  },
  registeredSchemaUid: null,
} as const;

/**
 * Canonical DOS Chain Testnet (3939) constants verified against
 * `DOS-Chain/packages/agent-sdk/src/chains.ts` and
 * `DOS.Me/apps/api/src/modules/attestation/constants/index.ts`.
 */
export const DOS_CHAIN_TESTNET_CONFIG: DosChainNetworkConfig = {
  network: 'testnet',
  label: 'DOS Chain Testnet',
  chainId: 3939,
  caip2: 'eip155:3939',
  genesisHash:
    '0x36f98b2e8b3084d57efc46622a065c2a96ed51aca86ac229bce998be6b8abd2c',
  rpcUrl:
    'https://test.doschain.com/ext/bc/JASJZyVTWR7aviy4eY5yE8AVfdXtH33c1AinvzhLcVBARhcm9/rpc',
  explorerUrl: 'https://test.doscan.io',
  verifyApiUrl: 'https://doschain.com/api/v1/attestation',
  attestationExplorerBaseUrl: 'https://doschain.com/attestation',
  contracts: {
    EAS: '0x393914754BfE6f08915eB4ec5321ADBD5Cff0EA5',
    SchemaRegistry: '0x39396aB64CFC0434C8C75043c2223609e5895C4e',
    Indexer: '0x3939e683a7f898A68CbA74D157222b0e8E8C1d96',
    DOSAttester: '0x3939Fa6941dd1e5F0859a7eDD79B12192159a77E',
    DOSResolver: '0x39399217BeA8ad60756b6e258Bb453cbD619b055',
    DOSVerifier: '0x3939880B183b8dC3a8b809F7BFEdcF8AfCB0C0de',
  },
  schemas: {
    entityFlag:
      '0xca43cc67ca52f8c3ffb1674481ea7741b47c8d7ae4f6baed7685e2ed58172c65',
  },
  // Live registered on Testnet SchemaRegistry (block 424) & allowlisted on
  // DOSAttester (block 425) via DOS/DOS.Me#3008 (pinned in DOS/Rate#4385).
  registeredSchemaUid:
    '0x3d3991323a7deff5d6f4f856145e952ca135a7d5c10b974a2ad80d2f2c6758f2',
} as const;

export const DOS_CHAIN_NETWORKS: Readonly<
  Record<DosChainNetworkName, DosChainNetworkConfig>
> = {
  mainnet: DOS_CHAIN_MAINNET_CONFIG,
  testnet: DOS_CHAIN_TESTNET_CONFIG,
};

export type OriginAttestationErrorCode =
  | 'INVALID_MASTER_PRODUCT_ID'
  | 'INVALID_DOS_ORG_ID'
  | 'INVALID_GTIN'
  | 'INVALID_ORIGIN_COUNTRY'
  | 'INVALID_VERIFIER_TIER'
  | 'DISALLOWED_PROVENANCE'
  | 'DISALLOWED_CERT_STATUS'
  | 'INSUFFICIENT_ACTIVE_CERTS'
  | 'TOO_MANY_ACTIVE_CERTS'
  | 'EXPIRATION_REQUIRED'
  | 'EXPIRATION_TOO_SOON'
  | 'INVALID_VERIFIED_AT'
  | 'PII_FIELD_NOT_ALLOWED'
  | 'PII_VALUE_NOT_ALLOWED'
  | 'PERSONAL_MST_CCCD_NOT_ALLOWED'
  | 'INVALID_ENTERPRISE_TAX_ID'
  | 'INVALID_CERTIFICATION'
  | 'INVALID_JCS_VALUE'
  | 'INVALID_ATTESTATION_UID';

export class OriginAttestationValidationError extends Error {
  public readonly code: OriginAttestationErrorCode;

  constructor(code: OriginAttestationErrorCode, message: string) {
    super(message);
    this.name = 'OriginAttestationValidationError';
    this.code = code;
  }
}

export interface OriginAttestationCertificationInput {
  readonly certType: ProductCertificationType;
  readonly certNumber: string;
  readonly issuingAuthority: string;
  readonly verificationStatus: ProductCertificationVerificationStatus;
  readonly provenance: ProductOriginProvenance;
  readonly holderName?: string | null;
  readonly issuedAt?: string | null;
  readonly expiresAt?: string | null;
  readonly officialLookupUrl?: string | null;
}

export interface CanonicalOriginCertificationEvidence {
  readonly certType: ProductCertificationType;
  readonly certNumber: string;
  readonly issuingAuthority: string;
  readonly verificationStatus: 'authority_matched' | 'brand_attested';
  readonly provenance:
    'brand_official' | 'authorized_distributor' | 'regulatory_registry';
  readonly holderName?: string;
  readonly issuedAt?: string;
  readonly expiresAt?: string;
  readonly officialLookupUrl?: string;
}

export interface OriginEvidenceBundleV1 {
  readonly schema: typeof RATE_PRODUCT_ORIGIN_SCHEMA_NAME;
  readonly masterProductId: string;
  readonly masterProductHash: Hex32;
  readonly gtin14: string;
  readonly originCountry: string;
  readonly dosOrgId: string;
  readonly issuerOrgHash: Hex32;
  readonly enterpriseTaxId?: string;
  readonly verifierTier: OriginVerifierTier;
  readonly activeCertCount: number;
  readonly verifiedAt: number;
  readonly expirationTime: number;
  readonly certifications: readonly CanonicalOriginCertificationEvidence[];
}

export interface OriginAttestationEasPayload {
  readonly masterProductHash: Hex32;
  readonly gtin14: string;
  readonly originCountry: string;
  readonly originCountryBytes2: HexBytes2;
  readonly certBundleHash: Hex32;
  readonly issuerOrgHash: Hex32;
  readonly verifierTier: OriginVerifierTier;
  readonly activeCertCount: number;
  readonly verifiedAt: number;
}

export interface BuildOriginAttestationInput {
  readonly masterProductId: string;
  readonly gtin14: string;
  readonly originCountry: string;
  readonly dosOrgId: string;
  readonly enterpriseTaxId?: string | null;
  readonly certifications: readonly OriginAttestationCertificationInput[];
  readonly verifierTier?: OriginVerifierTier;
  readonly verifiedAt?: number | Date;
  readonly expirationTime?: number | Date;
  readonly now?: number | Date;
}

export interface BuiltOriginAttestation {
  readonly schema: typeof RATE_PRODUCT_ORIGIN_SCHEMA_NAME;
  readonly schemaDefinition: typeof RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION;
  readonly payload: OriginAttestationEasPayload;
  readonly easHeader: {
    readonly expirationTime: number;
    readonly revocable: true;
  };
  readonly evidenceBundle: OriginEvidenceBundleV1;
  readonly canonicalJcsJson: string;
  readonly canonicalJcsBytes: Uint8Array;
}

export function getDosChainConfig(
  networkOrChainId: DosChainNetworkName | DosChainId
): DosChainNetworkConfig {
  if (networkOrChainId === 'mainnet' || networkOrChainId === 7979) {
    return DOS_CHAIN_MAINNET_CONFIG;
  }
  if (networkOrChainId === 'testnet' || networkOrChainId === 3939) {
    return DOS_CHAIN_TESTNET_CONFIG;
  }
  throw new Error(
    `Unsupported DOS Chain network or chainId: ${String(networkOrChainId)}`
  );
}

const ATTESTATION_UID_PARAM_RE = /^(0x[0-9a-fA-F]{64})(?:\.json)?$/;
const HEX32_RE = /^0x[0-9a-fA-F]{64}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO2_COUNTRY_RE = /^[A-Za-z]{2}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const FORBIDDEN_PROTOTYPE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ELIGIBLE_CERT_PROVENANCES = new Set<ProductOriginProvenance>([
  'brand_official',
  'authorized_distributor',
  'regulatory_registry',
]);

const ELIGIBLE_CERT_STATUSES = new Set<ProductCertificationVerificationStatus>([
  'authority_matched',
  'brand_attested',
]);

const CERT_TYPE_SET = new Set<string>(PRODUCT_CERTIFICATION_TYPES);

/**
 * Normalized (lowercase alphanumeric) field keys strictly forbidden anywhere
 * in attestation inputs or public evidence bundles to uphold Zero-PII and
 * Vietnam Law 43/2026/QH16 + Circular 86/2024/TT-BTC compliance.
 */
const FORBIDDEN_PII_NORMALIZED_KEYS = new Set([
  // Device / unit-level personal identifiers
  'imei',
  'imeisv',
  'serial',
  'serialnumber',
  'serialno',
  'unitserial',
  'deviceserial',
  'macaddress',
  'bluetoothmac',
  'hardwareid',
  // Personal citizen identity & personal/household MSTs
  'cccd',
  'cmnd',
  'nationalid',
  'citizenid',
  'passport',
  'passportnumber',
  'personaltaxid',
  'householdtaxid',
  'personalmst',
  'legalrepid',
  'representativeid',
  'personalidentity',
  // Contact, account, network, location & private commerce PII
  'email',
  'useremail',
  'contactemail',
  'phone',
  'phonenumber',
  'mobile',
  'tel',
  'contactphone',
  'ip',
  'ipaddress',
  'clientip',
  'userip',
  'remoteaddr',
  'userid',
  'buyerid',
  'customerid',
  'accountnumber',
  'bankaccount',
  'gps',
  'latitude',
  'longitude',
  'coordinates',
  'receipt',
  'invoice',
  'personalsignature',
]);

const TAX_OR_ID_KEY_RE = /(?:taxid|mst|businessid|cccd|cmnd)/;

const EMAIL_VALUE_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const IMEI_LABEL_VALUE_RE = /\bIMEIS?V?\s*[:#-]?\s*\d{14,16}\b/i;
const STANDALONE_IMEI_DIGITS_RE = /(?<![\da-fA-F])\d{15,16}(?![\da-fA-F])/;
const IPV4_VALUE_RE =
  /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/;
const IPV6_VALUE_RE =
  /(?:^|[\s([,])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:|:(?::[0-9a-f]{1,4}){1,7}|(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}|fe80:[0-9a-f:]*)(?:$|[\s)\],])/i;
const INTL_PHONE_VALUE_RE =
  /(?:^|[\s([,;:])(?:\+|00)(?:84|1|44|65|81|82|86|33|49|61|66)[\s.-]?\(?\d{2,4}\)?(?:[\s.-]?\d{2,4}){2,3}(?=$|[\s)\],;:])/;
const VN_FORMATTED_PHONE_VALUE_RE =
  /(?<!\d)0(?:3|5|7|8|9)\d[\s.-]\d{3}[\s.-]\d{4}(?!\d)|(?<!\d)0(?:3|5|7|8|9)\d{2}[\s.-]\d{3}[\s.-]\d{3}(?!\d)/;
const VN_COMPACT_MOBILE_RE = /(?<!\d)0(?:3|5|7|8|9)\d{8}(?!\d)/;
const CCCD_LABELED_RE = /\b(?:cccd|cmnd|mst)\s*[:#-]?\s*\d{12}\b/i;

const ENTERPRISE_MST_10_RE = /^\d{10}$/;
const ENTERPRISE_MST_BRANCH_RE = /^(\d{10})-?(\d{3})$/;
const PERSONAL_MST_12_RE = /^\d{12}$/;
const GLEIF_LEI_RE = /^[A-Z0-9]{18}\d{2}$/;

/**
 * Parses and normalizes an attestation UID path parameter accepting either
 * `0x<64-hex>` or `0x<64-hex>.json`. Returns lowercase `0x<64-hex>` or `null`.
 */
export function parseOriginEvidenceUidParam(rawUid: unknown): Hex32 | null {
  if (typeof rawUid !== 'string') return null;
  const match = ATTESTATION_UID_PARAM_RE.exec(rawUid);
  if (!match || !match[1]) return null;
  return match[1].toLowerCase() as Hex32;
}

/**
 * Parses an optional `chain` query parameter for `/api/v1/rate/origin-evidence/[uid]`.
 * - `null` or `undefined` (omitted): defaults to DOS Chain Mainnet (`7979`).
 * - `'mainnet'` or `'7979'` (case-insensitive, trimmed): `7979`.
 * - `'testnet'` or `'3939'` (case-insensitive, trimmed): `3939`.
 * - Any other value (including empty string `""` when `?chain=` is passed): `null`.
 */
export function parseOriginEvidenceChainParam(
  rawChain: unknown
): DosChainId | null {
  if (rawChain === null || rawChain === undefined) {
    return DOS_CHAIN_MAINNET_CONFIG.chainId;
  }
  if (typeof rawChain !== 'string') return null;
  const normalized = rawChain.trim().toLowerCase();
  if (normalized === 'mainnet' || normalized === '7979') {
    return DOS_CHAIN_MAINNET_CONFIG.chainId;
  }
  if (normalized === 'testnet' || normalized === '3939') {
    return DOS_CHAIN_TESTNET_CONFIG.chainId;
  }
  return null;
}

export function normalizeHex32(raw: unknown): Hex32 | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!HEX32_RE.test(trimmed)) return null;
  return trimmed.toLowerCase() as Hex32;
}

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

export function buildOriginEvidencePath(
  uid: Hex32,
  network: DosChainNetworkName = 'mainnet'
): string {
  const normalized = normalizeHex32(uid);
  if (!normalized) {
    throw new OriginAttestationValidationError(
      'INVALID_ATTESTATION_UID',
      'Attestation UID must be a 32-byte 0x-prefixed hex string.'
    );
  }
  const cfg = getDosChainConfig(network);
  const basePath = `/api/v1/rate/origin-evidence/${normalized}.json`;
  return cfg.network === 'testnet' ? `${basePath}?chain=testnet` : basePath;
}

export function buildDosChainVerifyApiUrl(
  uid: Hex32,
  network: DosChainNetworkName = 'mainnet'
): string {
  const normalized = normalizeHex32(uid);
  if (!normalized) {
    throw new OriginAttestationValidationError(
      'INVALID_ATTESTATION_UID',
      'Attestation UID must be a 32-byte 0x-prefixed hex string.'
    );
  }
  const cfg = getDosChainConfig(network);
  const url = new URL(cfg.verifyApiUrl);
  url.searchParams.set('uid', normalized);
  url.searchParams.set('network', cfg.network);
  return url.toString();
}

export function buildDosChainAttestationUrl(
  uid: Hex32,
  network: DosChainNetworkName = 'mainnet'
): string {
  const normalized = normalizeHex32(uid);
  if (!normalized) {
    throw new OriginAttestationValidationError(
      'INVALID_ATTESTATION_UID',
      'Attestation UID must be a 32-byte 0x-prefixed hex string.'
    );
  }
  const cfg = getDosChainConfig(network);
  return `${cfg.attestationExplorerBaseUrl}/${normalized}`;
}

export function buildDosChainTxUrl(
  txHash: Hex32,
  network: DosChainNetworkName = 'mainnet'
): string {
  const normalized = normalizeHex32(txHash);
  if (!normalized) {
    throw new OriginAttestationValidationError(
      'INVALID_ATTESTATION_UID',
      'Transaction hash must be a 32-byte 0x-prefixed hex string.'
    );
  }
  const cfg = getDosChainConfig(network);
  return `${cfg.explorerUrl}/tx/${normalized}`;
}

// =============================================================================
// RFC 8785 (JCS) Deterministic Canonical JSON Serializer & SHA-256
// =============================================================================

function compareUtf16CodeUnits(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i += 1) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serializeJcsString(value: string): string {
  if (LONE_SURROGATE_RE.test(value)) {
    throw new OriginAttestationValidationError(
      'INVALID_JCS_VALUE',
      'RFC 8785 JCS strings must not contain lone UTF-16 surrogates.'
    );
  }
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    switch (code) {
      case 0x22: // "
        out += '\\"';
        break;
      case 0x5c: // \
        out += '\\\\';
        break;
      case 0x08:
        out += '\\b';
        break;
      case 0x0c:
        out += '\\f';
        break;
      case 0x0a:
        out += '\\n';
        break;
      case 0x0d:
        out += '\\r';
        break;
      case 0x09:
        out += '\\t';
        break;
      default:
        if (code < 0x20) {
          out += `\\u${code.toString(16).padStart(4, '0')}`;
        } else {
          out += value[i];
        }
        break;
    }
  }
  out += '"';
  return out;
}

function serializeJcsNode(
  value: unknown,
  seen: Set<object>,
  depth: number
): string {
  if (depth > MAX_JCS_DEPTH) {
    throw new OriginAttestationValidationError(
      'INVALID_JCS_VALUE',
      `RFC 8785 JCS nesting depth exceeded maximum (${MAX_JCS_DEPTH}).`
    );
  }

  if (value === null) return 'null';

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new OriginAttestationValidationError(
          'INVALID_JCS_VALUE',
          'RFC 8785 JCS does not allow NaN or Infinity.'
        );
      }
      // RFC 8785 Section 3.2.2.3: -0 serializes as "0"; ES2015+ Number::toString
      // matches the IEEE-754 shortest round-trip decimal representation.
      return Object.is(value, -0) ? '0' : String(value);
    case 'string':
      return serializeJcsString(value);
    case 'object':
      break;
    default:
      throw new OriginAttestationValidationError(
        'INVALID_JCS_VALUE',
        `RFC 8785 JCS does not allow value of type ${typeof value}.`
      );
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new OriginAttestationValidationError(
      'INVALID_JCS_VALUE',
      'RFC 8785 JCS cannot serialize circular object references.'
    );
  }

  if (Array.isArray(obj)) {
    seen.add(obj);
    try {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        if (!Object.hasOwn(obj, i)) {
          throw new OriginAttestationValidationError(
            'INVALID_JCS_VALUE',
            'RFC 8785 JCS does not allow sparse arrays.'
          );
        }
        const elem = obj[i];
        if (elem === undefined) {
          throw new OriginAttestationValidationError(
            'INVALID_JCS_VALUE',
            'RFC 8785 JCS does not allow undefined elements inside arrays.'
          );
        }
        parts.push(serializeJcsNode(elem, seen, depth + 1));
      }
      return `[${parts.join(',')}]`;
    } finally {
      seen.delete(obj);
    }
  }

  if (!isPlainObject(obj)) {
    throw new OriginAttestationValidationError(
      'INVALID_JCS_VALUE',
      'RFC 8785 JCS only accepts plain JSON objects.'
    );
  }

  seen.add(obj);
  try {
    const ownKeys = Object.keys(obj);
    const validKeys: string[] = [];
    for (const key of ownKeys) {
      if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
        throw new OriginAttestationValidationError(
          'INVALID_JCS_VALUE',
          `Forbidden object property key: ${key}`
        );
      }
      const propVal = obj[key];
      if (propVal === undefined) continue;
      validKeys.push(key);
    }

    // RFC 8785 Section 3.2.3: sort member names by UTF-16 code units.
    validKeys.sort(compareUtf16CodeUnits);

    const entries: string[] = [];
    for (const key of validKeys) {
      const serializedKey = serializeJcsString(key);
      const serializedVal = serializeJcsNode(obj[key], seen, depth + 1);
      entries.push(`${serializedKey}:${serializedVal}`);
    }
    return `{${entries.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Serializes a JSON-compatible value into its exact RFC 8785 (JCS) canonical
 * JSON string with UTF-16 code-unit key ordering and zero insignificant
 * whitespace.
 */
export function canonicalizeJcs(value: unknown): string {
  return serializeJcsNode(value, new Set<object>(), 0);
}

/**
 * Serializes a JSON-compatible value into its exact UTF-8 RFC 8785 (JCS) bytes.
 */
export function canonicalizeJcsBytes(value: unknown): Uint8Array {
  return new Uint8Array(Buffer.from(canonicalizeJcs(value), 'utf8'));
}

/**
 * Computes lowercase `0x`-prefixed SHA-256 hex digest over exact bytes (or
 * UTF-8 string bytes without re-serialization).
 */
export function computeSha256Hex(data: Uint8Array | string): Hex32 {
  const hash = createHash('sha256');
  if (typeof data === 'string') {
    hash.update(data, 'utf8');
  } else {
    hash.update(data);
  }
  return `0x${hash.digest('hex')}` as Hex32;
}

/**
 * Computes the EAS `certBundleHash` (`bytes32`): SHA-256 over the exact UTF-8
 * RFC 8785 (JCS) bytes of the evidence bundle.
 */
export function computeCertBundleHash(bundle: unknown): Hex32 {
  return computeSha256Hex(canonicalizeJcsBytes(bundle));
}

// =============================================================================
// Pure TypeScript Ethereum Keccak-256 (Keccak-f[1600], pad 0x01..0x80)
// =============================================================================

const MASK64 = 0xffffffffffffffffn;

const KECCAK_RC: readonly bigint[] = [
  0x0000000000000001n,
  0x0000000000008082n,
  0x800000000000808an,
  0x8000000080008000n,
  0x000000000000808bn,
  0x0000000080000001n,
  0x8000000080008081n,
  0x8000000000008009n,
  0x000000000000008an,
  0x0000000000000088n,
  0x0000000080008009n,
  0x000000008000000an,
  0x000000008000808bn,
  0x800000000000008bn,
  0x8000000000008089n,
  0x8000000000008003n,
  0x8000000000008002n,
  0x8000000000000080n,
  0x000000000000800an,
  0x800000008000000an,
  0x8000000080008081n,
  0x8000000000008080n,
  0x0000000080000001n,
  0x8000000080008008n,
];

// Rotation offsets indexed by `x + 5 * y`.
const KECCAK_ROT: readonly bigint[] = [
  0n,
  1n,
  62n,
  28n,
  27n,
  36n,
  44n,
  6n,
  55n,
  20n,
  3n,
  10n,
  43n,
  25n,
  39n,
  41n,
  45n,
  15n,
  21n,
  8n,
  18n,
  2n,
  61n,
  56n,
  14n,
];

function rotl64(value: bigint, shift: bigint): bigint {
  if (shift === 0n) return value;
  return ((value << shift) | (value >> (64n - shift))) & MASK64;
}

function keccakF1600(state: BigUint64Array): void {
  const c = new BigUint64Array(5);
  const d = new BigUint64Array(5);
  const b = new BigUint64Array(25);

  for (let round = 0; round < 24; round += 1) {
    // Theta
    for (let x = 0; x < 5; x += 1) {
      c[x] =
        state[x]! ^
        state[x + 5]! ^
        state[x + 10]! ^
        state[x + 15]! ^
        state[x + 20]!;
    }
    for (let x = 0; x < 5; x += 1) {
      d[x] = c[(x + 4) % 5]! ^ rotl64(c[(x + 1) % 5]!, 1n);
    }
    for (let x = 0; x < 5; x += 1) {
      const dx = d[x]!;
      for (let y = 0; y < 25; y += 5) {
        state[x + y] = state[x + y]! ^ dx;
      }
    }

    // Rho and Pi
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const srcIdx = x + 5 * y;
        const dstIdx = y + 5 * ((2 * x + 3 * y) % 5);
        b[dstIdx] = rotl64(state[srcIdx]!, KECCAK_ROT[srcIdx]!);
      }
    }

    // Chi
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x += 1) {
        state[x + y] =
          b[x + y]! ^ (~b[((x + 1) % 5) + y]! & MASK64 & b[((x + 2) % 5) + y]!);
      }
    }

    // Iota
    state[0] = state[0]! ^ KECCAK_RC[round]!;
  }
}

/**
 * Computes Ethereum-compatible Keccak-256 (original Keccak 0x01..0x80 padding,
 * NOT NIST SHA3-256) and returns lowercase `0x`-prefixed 32-byte hex.
 */
export function keccak256Bytes(bytes: Uint8Array): Hex32 {
  const rate = 136; // 1088 bits / 8
  const state = new BigUint64Array(25);

  const absorbBlock = (block: Uint8Array, offset: number): void => {
    for (let lane = 0; lane < 17; lane += 1) {
      const base = offset + lane * 8;
      let v = 0n;
      for (let b = 0; b < 8; b += 1) {
        v |= BigInt(block[base + b]!) << BigInt(b * 8);
      }
      state[lane] = state[lane]! ^ v;
    }
    keccakF1600(state);
  };

  let offset = 0;
  while (offset + rate <= bytes.length) {
    absorbBlock(bytes, offset);
    offset += rate;
  }

  const finalBlock = new Uint8Array(rate);
  const remaining = bytes.length - offset;
  if (remaining > 0) {
    finalBlock.set(bytes.subarray(offset), 0);
  }
  finalBlock[remaining] = (finalBlock[remaining] ?? 0) | 0x01;
  finalBlock[rate - 1] = (finalBlock[rate - 1] ?? 0) | 0x80;
  absorbBlock(finalBlock, 0);

  let hex = '0x';
  for (let lane = 0; lane < 4; lane += 1) {
    const v = state[lane]!;
    for (let b = 0; b < 8; b += 1) {
      const byte = Number((v >> BigInt(b * 8)) & 0xffn);
      hex += byte.toString(16).padStart(2, '0');
    }
  }
  return hex as Hex32;
}

export function keccak256Utf8(input: string): Hex32 {
  if (LONE_SURROGATE_RE.test(input)) {
    throw new OriginAttestationValidationError(
      'INVALID_JCS_VALUE',
      'Input string must not contain lone UTF-16 surrogates.'
    );
  }
  return keccak256Bytes(new Uint8Array(Buffer.from(input, 'utf8')));
}

/**
 * Computes domain-separated `masterProductHash = keccak256("RATE_PRODUCT_V1:" + masterProductId)`.
 */
export function computeMasterProductHash(masterProductId: string): Hex32 {
  if (typeof masterProductId !== 'string') {
    throw new OriginAttestationValidationError(
      'INVALID_MASTER_PRODUCT_ID',
      'masterProductId must be a valid UUID.'
    );
  }
  const normalized = masterProductId.trim().toLowerCase();
  if (!UUID_RE.test(normalized)) {
    throw new OriginAttestationValidationError(
      'INVALID_MASTER_PRODUCT_ID',
      'masterProductId must be a valid UUID.'
    );
  }
  return keccak256Utf8(`${MASTER_PRODUCT_HASH_PREFIX}${normalized}`);
}

/**
 * Computes domain-separated `issuerOrgHash = keccak256("DOS_ORG_V1:" + dosOrgId)`.
 * Strictly requires an opaque UUID issued by DOS.Me OrgVerify and rejects raw
 * tax IDs / 12-digit personal MSTs (citizen CCCDs).
 */
export function computeIssuerOrgHash(dosOrgId: string): Hex32 {
  if (typeof dosOrgId !== 'string') {
    throw new OriginAttestationValidationError(
      'INVALID_DOS_ORG_ID',
      'dosOrgId must be an opaque UUID issued by DOS.Me OrgVerify.'
    );
  }
  const trimmed = dosOrgId.trim();
  const compactDigits = trimmed.replace(/[\s-]+/g, '');
  if (PERSONAL_MST_12_RE.test(compactDigits)) {
    throw new OriginAttestationValidationError(
      'PERSONAL_MST_CCCD_NOT_ALLOWED',
      '12-digit personal/household MST (citizen CCCD under Circular 86/2024/TT-BTC) must never be used as dosOrgId or hashed on-chain.'
    );
  }
  const normalized = trimmed.toLowerCase();
  if (!UUID_RE.test(normalized)) {
    throw new OriginAttestationValidationError(
      'INVALID_DOS_ORG_ID',
      'dosOrgId must be an opaque UUID issued by DOS.Me OrgVerify (never a raw tax ID or MST).'
    );
  }
  return keccak256Utf8(`${ISSUER_ORG_HASH_PREFIX}${normalized}`);
}

// =============================================================================
// Strict Fail-Closed Zero-PII & Vietnam Circular 86/2024/TT-BTC MST Guard
// =============================================================================

/**
 * Returns true if the input represents a 12-digit Vietnam personal or
 * household-business MST (which equals the citizen's 12-digit CCCD per
 * Circular 86/2024/TT-BTC effective July 2025).
 */
export function isPersonalOrHouseholdMst(rawValue: unknown): boolean {
  if (typeof rawValue !== 'string') return false;
  const cleaned = rawValue.trim();
  if (!cleaned || !/^[0-9\s-]+$/.test(cleaned)) return false;
  const digits = cleaned.replace(/[\s-]+/g, '');
  return PERSONAL_MST_12_RE.test(digits);
}

/**
 * Validates an optional public enterprise tax identifier for off-chain
 * evidence bundles.
 * - Allows 10-digit Vietnam enterprise MST, 13-digit branch MST (`XXXXXXXXXX-XXX`),
 *   or 20-character ISO 17442 GLEIF LEI.
 * - Strictly rejects 12-digit personal/household MSTs (citizen CCCDs per
 *   Circular 86/2024/TT-BTC).
 */
export function validateEnterpriseTaxId(rawTaxId: string): string {
  if (typeof rawTaxId !== 'string') {
    throw new OriginAttestationValidationError(
      'INVALID_ENTERPRISE_TAX_ID',
      'enterpriseTaxId must be a valid 10/13-digit enterprise MST or 20-character GLEIF LEI.'
    );
  }
  const trimmed = rawTaxId.trim();
  if (
    !trimmed ||
    LONE_SURROGATE_RE.test(trimmed) ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    throw new OriginAttestationValidationError(
      'INVALID_ENTERPRISE_TAX_ID',
      'enterpriseTaxId must be a clean enterprise MST or LEI string.'
    );
  }

  if (isPersonalOrHouseholdMst(trimmed)) {
    throw new OriginAttestationValidationError(
      'PERSONAL_MST_CCCD_NOT_ALLOWED',
      '12-digit personal/household MST (citizen CCCD per Circular 86/2024/TT-BTC) is forbidden in attestations and public evidence bundles.'
    );
  }

  const compact = trimmed.replace(/\s+/g, '');
  if (ENTERPRISE_MST_10_RE.test(compact)) {
    return compact;
  }
  const branchMatch = ENTERPRISE_MST_BRANCH_RE.exec(compact);
  if (branchMatch && branchMatch[1] && branchMatch[2]) {
    return `${branchMatch[1]}-${branchMatch[2]}`;
  }

  const upper = compact.toUpperCase();
  if (GLEIF_LEI_RE.test(upper)) {
    return upper;
  }

  throw new OriginAttestationValidationError(
    'INVALID_ENTERPRISE_TAX_ID',
    'enterpriseTaxId must be a 10-digit enterprise MST, 13-digit branch MST, or 20-character GLEIF LEI.'
  );
}

function normalizeFieldKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function assertZeroPiiString(
  value: string,
  fieldKey: string,
  path: string
): void {
  if (LONE_SURROGATE_RE.test(value) || CONTROL_CHAR_RE.test(value)) {
    throw new OriginAttestationValidationError(
      'PII_VALUE_NOT_ALLOWED',
      `Evidence field "${path}" contains control characters or lone surrogates.`
    );
  }

  const normalizedKey = normalizeFieldKey(fieldKey);

  // Skip pattern matching for canonical 32-byte hex hashes and canonical UUIDs
  // (random UUID hex segments can coincidentally match 10/12-digit numeric patterns).
  if (HEX32_RE.test(value) || UUID_RE.test(value)) {
    return;
  }

  // Strictly reject 12-digit personal/household MST (CCCD) in tax/org/holder fields
  // or whenever labeled explicitly as CCCD/CMND/MST.
  if (
    CCCD_LABELED_RE.test(value) ||
    (TAX_OR_ID_KEY_RE.test(normalizedKey) && isPersonalOrHouseholdMst(value))
  ) {
    throw new OriginAttestationValidationError(
      'PERSONAL_MST_CCCD_NOT_ALLOWED',
      `Evidence field "${path}" contains a forbidden 12-digit personal/household MST (citizen CCCD per Circular 86/2024/TT-BTC).`
    );
  }

  // Reject bare 12-digit numeric citizen CCCDs in free-text fields (gtin14 is always 14 digits).
  if (
    normalizedKey !== 'gtin14' &&
    normalizedKey !== 'certnumber' &&
    isPersonalOrHouseholdMst(value)
  ) {
    throw new OriginAttestationValidationError(
      'PERSONAL_MST_CCCD_NOT_ALLOWED',
      `Evidence field "${path}" contains a bare 12-digit numeric identifier resembling a personal MST / citizen CCCD.`
    );
  }

  if (EMAIL_VALUE_RE.test(value)) {
    throw new OriginAttestationValidationError(
      'PII_VALUE_NOT_ALLOWED',
      `Evidence field "${path}" contains an email address, which is forbidden in Zero-PII evidence bundles.`
    );
  }

  if (IMEI_LABEL_VALUE_RE.test(value)) {
    throw new OriginAttestationValidationError(
      'PII_VALUE_NOT_ALLOWED',
      `Evidence field "${path}" contains an IMEI/IMEISV identifier, which is forbidden in Zero-PII evidence bundles.`
    );
  }

  // Reject 15-16 digit numeric tokens (IMEI/IMEISV) outside verified http(s) URLs.
  const isHttpUrl = /^https?:\/\//i.test(value);
  if (!isHttpUrl && STANDALONE_IMEI_DIGITS_RE.test(value)) {
    throw new OriginAttestationValidationError(
      'PII_VALUE_NOT_ALLOWED',
      `Evidence field "${path}" contains a 15-16 digit IMEI/IMEISV number, which is forbidden in Zero-PII evidence bundles.`
    );
  }

  if (IPV4_VALUE_RE.test(value) || IPV6_VALUE_RE.test(value)) {
    throw new OriginAttestationValidationError(
      'PII_VALUE_NOT_ALLOWED',
      `Evidence field "${path}" contains an IP address, which is forbidden in Zero-PII evidence bundles.`
    );
  }

  if (
    INTL_PHONE_VALUE_RE.test(value) ||
    VN_FORMATTED_PHONE_VALUE_RE.test(value)
  ) {
    throw new OriginAttestationValidationError(
      'PII_VALUE_NOT_ALLOWED',
      `Evidence field "${path}" contains a phone number, which is forbidden in Zero-PII evidence bundles.`
    );
  }

  // Compact 10-digit VN mobile check: skip only on validated `enterpriseTaxId`
  // where 10-digit HCMC corporate MSTs (e.g. `0312345678`) share prefix `03`.
  if (
    normalizedKey !== 'enterprisetaxid' &&
    normalizedKey !== 'gtin14' &&
    !isHttpUrl &&
    VN_COMPACT_MOBILE_RE.test(value)
  ) {
    throw new OriginAttestationValidationError(
      'PII_VALUE_NOT_ALLOWED',
      `Evidence field "${path}" contains a mobile phone number, which is forbidden in Zero-PII evidence bundles.`
    );
  }
}

function walkZeroPii(
  value: unknown,
  fieldKey: string,
  path: string,
  seen: Set<object>,
  depth: number
): void {
  if (depth > MAX_JCS_DEPTH) {
    throw new OriginAttestationValidationError(
      'INVALID_JCS_VALUE',
      `Evidence object nesting depth exceeded maximum (${MAX_JCS_DEPTH}).`
    );
  }
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    assertZeroPiiString(value, fieldKey, path);
    return;
  }
  if (typeof value !== 'object') return;
  if (value instanceof Date) return;

  if (seen.has(value)) {
    throw new OriginAttestationValidationError(
      'INVALID_JCS_VALUE',
      'Evidence object must not contain circular references.'
    );
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        walkZeroPii(value[i], fieldKey, `${path}[${i}]`, seen, depth + 1);
      }
      return;
    }

    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
        throw new OriginAttestationValidationError(
          'PII_FIELD_NOT_ALLOWED',
          `Forbidden key "${key}" at "${path}".`
        );
      }
      const normalizedKey = normalizeFieldKey(key);
      if (FORBIDDEN_PII_NORMALIZED_KEYS.has(normalizedKey)) {
        throw new OriginAttestationValidationError(
          'PII_FIELD_NOT_ALLOWED',
          `Forbidden PII field "${key}" at "${path}.${key}" is not allowed in Zero-PII attestations.`
        );
      }
      walkZeroPii(record[key], key, `${path}.${key}`, seen, depth + 1);
    }
  } finally {
    seen.delete(value);
  }
}

/**
 * Recursively enforces Zero-PII and Circular 86/2024/TT-BTC personal MST
 * rejection across an evidence object graph. Fails closed by throwing
 * `OriginAttestationValidationError`.
 */
export function assertZeroPiiEvidence(value: unknown): void {
  walkZeroPii(value, 'root', '$', new Set<object>(), 0);
}

// =============================================================================
// EAS `rate.product.origin.v1` Payload Builder
// =============================================================================

function parseUnixSeconds(
  value: number | Date,
  errorCode: OriginAttestationErrorCode,
  label: string
): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new OriginAttestationValidationError(
        errorCode,
        `${label} must be a valid positive date.`
      );
    }
    return Math.floor(ms / 1000);
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new OriginAttestationValidationError(
      errorCode,
      `${label} must be a positive integer Unix timestamp in seconds.`
    );
  }
  return value;
}

function parseCertificationDateToUnixSeconds(
  rawDate: string,
  label: string
): number {
  const trimmed = rawDate.trim();
  if (ISO_DATE_RE.test(trimmed)) {
    // Treat calendar dates as end-of-day UTC and reject rollover dates like 2026-02-30.
    const parsed = Date.parse(`${trimmed}T23:59:59Z`);
    if (
      !Number.isFinite(parsed) ||
      parsed <= 0 ||
      new Date(parsed).toISOString().slice(0, 10) !== trimmed
    ) {
      throw new OriginAttestationValidationError(
        'INVALID_CERTIFICATION',
        `${label} is not a valid calendar date.`
      );
    }
    return Math.floor(parsed / 1000);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new OriginAttestationValidationError(
      'INVALID_CERTIFICATION',
      `${label} must be a valid ISO-8601 date or timestamp.`
    );
  }
  return Math.floor(parsed / 1000);
}

function encodeIso2Bytes2(countryCode: string): HexBytes2 {
  const b0 = countryCode.charCodeAt(0).toString(16).padStart(2, '0');
  const b1 = countryCode.charCodeAt(1).toString(16).padStart(2, '0');
  return `0x${b0}${b1}` as HexBytes2;
}

function cleanRequiredText(
  value: unknown,
  maxLen: number,
  label: string
): string {
  if (typeof value !== 'string') {
    throw new OriginAttestationValidationError(
      'INVALID_CERTIFICATION',
      `${label} must be a non-empty string.`
    );
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > maxLen ||
    LONE_SURROGATE_RE.test(trimmed) ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    throw new OriginAttestationValidationError(
      'INVALID_CERTIFICATION',
      `${label} must be a clean string of length 1..${maxLen}.`
    );
  }
  return trimmed;
}

function normalizeOptionalDateText(
  value: string | null | undefined,
  label: string
): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  parseCertificationDateToUnixSeconds(trimmed, label);
  return trimmed;
}

/**
 * Validates all Zero-PII, provenance, regulatory certification, and expiration
 * invariants and builds the deterministic `rate.product.origin.v1` EAS payload
 * together with its immutable RFC 8785 (JCS) evidence bundle bytes.
 */
export function buildOriginAttestationPayload(
  input: BuildOriginAttestationInput
): BuiltOriginAttestation {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new OriginAttestationValidationError(
      'INVALID_CERTIFICATION',
      'Attestation payload input must be an object.'
    );
  }

  // Fail-closed scan of raw caller input before normalization so sneaky extra
  // PII properties (e.g. `imei`, `email`, `clientIp`) are never silently dropped.
  assertZeroPiiEvidence(input);

  const nowSec =
    input.now === undefined
      ? Math.floor(Date.now() / 1000)
      : parseUnixSeconds(input.now, 'INVALID_VERIFIED_AT', 'now');

  const masterProductHash = computeMasterProductHash(input.masterProductId);
  const normalizedMasterProductId = input.masterProductId.trim().toLowerCase();

  const issuerOrgHash = computeIssuerOrgHash(input.dosOrgId);
  const normalizedDosOrgId = input.dosOrgId.trim().toLowerCase();

  const gtinCheck = normalizeGtinQuery(input.gtin14);
  if (!gtinCheck.ok) {
    throw new OriginAttestationValidationError(
      'INVALID_GTIN',
      `Invalid GTIN for origin attestation (${gtinCheck.reason}).`
    );
  }
  const canonicalGtin14 = gtinCheck.normalized.padStart(14, '0');

  if (typeof input.originCountry !== 'string') {
    throw new OriginAttestationValidationError(
      'INVALID_ORIGIN_COUNTRY',
      'originCountry must be a 2-letter ISO 3166-1 alpha-2 country code.'
    );
  }
  const originCountry = input.originCountry.trim().toUpperCase();
  if (!ISO2_COUNTRY_RE.test(originCountry)) {
    throw new OriginAttestationValidationError(
      'INVALID_ORIGIN_COUNTRY',
      'originCountry must be a 2-letter ISO 3166-1 alpha-2 country code (e.g. VN, FR, JP).'
    );
  }
  const originCountryBytes2 = encodeIso2Bytes2(originCountry);

  const enterpriseTaxId =
    input.enterpriseTaxId !== null && input.enterpriseTaxId !== undefined
      ? validateEnterpriseTaxId(input.enterpriseTaxId)
      : undefined;

  if (!Array.isArray(input.certifications) || input.certifications.length < 1) {
    throw new OriginAttestationValidationError(
      'INSUFFICIENT_ACTIVE_CERTS',
      'At least one verified regulatory certification (activeCertCount >= 1) is required to attest.'
    );
  }
  if (input.certifications.length > MAX_ACTIVE_CERT_COUNT) {
    throw new OriginAttestationValidationError(
      'TOO_MANY_ACTIVE_CERTS',
      `activeCertCount cannot exceed uint8 maximum (${MAX_ACTIVE_CERT_COUNT}).`
    );
  }

  let hasAuthorityMatched = false;
  let hasBrandAttested = false;
  let earliestCertExpiresAtSec: number | null = null;
  const normalizedCerts: CanonicalOriginCertificationEvidence[] = [];

  for (let i = 0; i < input.certifications.length; i += 1) {
    const cert = input.certifications[i];
    if (!cert || typeof cert !== 'object' || Array.isArray(cert)) {
      throw new OriginAttestationValidationError(
        'INVALID_CERTIFICATION',
        `certifications[${i}] must be a valid certification object.`
      );
    }

    if (!CERT_TYPE_SET.has(cert.certType)) {
      throw new OriginAttestationValidationError(
        'INVALID_CERTIFICATION',
        `certifications[${i}].certType is not a recognized certification type.`
      );
    }

    if (!ELIGIBLE_CERT_PROVENANCES.has(cert.provenance)) {
      throw new OriginAttestationValidationError(
        'DISALLOWED_PROVENANCE',
        `Provenance "${String(cert.provenance)}" is forbidden on-chain; open_catalog and community_verified records cannot be attested.`
      );
    }

    if (!ELIGIBLE_CERT_STATUSES.has(cert.verificationStatus)) {
      throw new OriginAttestationValidationError(
        'DISALLOWED_CERT_STATUS',
        `Certification status "${String(cert.verificationStatus)}" is not eligible for active attestation (must be authority_matched or brand_attested).`
      );
    }

    const verificationStatus = cert.verificationStatus as
      'authority_matched' | 'brand_attested';
    const provenance = cert.provenance as
      'brand_official' | 'authorized_distributor' | 'regulatory_registry';

    if (verificationStatus === 'authority_matched') {
      hasAuthorityMatched = true;
    } else if (verificationStatus === 'brand_attested') {
      hasBrandAttested = true;
    }

    const certNumber = cleanRequiredText(
      cert.certNumber,
      128,
      `certifications[${i}].certNumber`
    );
    const issuingAuthority = cleanRequiredText(
      cert.issuingAuthority,
      200,
      `certifications[${i}].issuingAuthority`
    );

    let holderName: string | undefined;
    if (cert.holderName !== null && cert.holderName !== undefined) {
      if (typeof cert.holderName !== 'string') {
        throw new OriginAttestationValidationError(
          'INVALID_CERTIFICATION',
          `certifications[${i}].holderName must be a string when provided.`
        );
      }
      if (cert.holderName.trim() !== '') {
        holderName = cleanRequiredText(
          cert.holderName,
          200,
          `certifications[${i}].holderName`
        );
      }
    }

    const issuedAt = normalizeOptionalDateText(
      cert.issuedAt,
      `certifications[${i}].issuedAt`
    );
    const expiresAt = normalizeOptionalDateText(
      cert.expiresAt,
      `certifications[${i}].expiresAt`
    );

    if (expiresAt !== undefined) {
      const certExpSec = parseCertificationDateToUnixSeconds(
        expiresAt,
        `certifications[${i}].expiresAt`
      );
      if (issuedAt !== undefined) {
        const certIssuedSec = parseCertificationDateToUnixSeconds(
          issuedAt,
          `certifications[${i}].issuedAt`
        );
        if (certExpSec < certIssuedSec) {
          throw new OriginAttestationValidationError(
            'INVALID_CERTIFICATION',
            `certifications[${i}].expiresAt must not be earlier than issuedAt.`
          );
        }
      }
      if (certExpSec <= nowSec + MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS) {
        throw new OriginAttestationValidationError(
          'EXPIRATION_TOO_SOON',
          `certifications[${i}].expiresAt must be strictly greater than now + ${MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS}s.`
        );
      }
      if (
        earliestCertExpiresAtSec === null ||
        certExpSec < earliestCertExpiresAtSec
      ) {
        earliestCertExpiresAtSec = certExpSec;
      }
    }

    let officialLookupUrl: string | undefined;
    if (
      cert.officialLookupUrl !== null &&
      cert.officialLookupUrl !== undefined
    ) {
      if (typeof cert.officialLookupUrl !== 'string') {
        throw new OriginAttestationValidationError(
          'INVALID_CERTIFICATION',
          `certifications[${i}].officialLookupUrl must be a string when provided.`
        );
      }
      if (cert.officialLookupUrl.trim() !== '') {
        const sanitized = sanitizeExternalHttpUrl(cert.officialLookupUrl);
        if (!sanitized) {
          throw new OriginAttestationValidationError(
            'INVALID_CERTIFICATION',
            `certifications[${i}].officialLookupUrl must be a valid http(s) URL without credentials.`
          );
        }
        officialLookupUrl = sanitized;
      }
    }

    normalizedCerts.push({
      certType: cert.certType,
      certNumber,
      issuingAuthority,
      verificationStatus,
      provenance,
      ...(holderName !== undefined ? { holderName } : {}),
      ...(issuedAt !== undefined ? { issuedAt } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(officialLookupUrl !== undefined ? { officialLookupUrl } : {}),
    });
  }

  // Deterministic ordering of certifications inside the canonical evidence bundle.
  normalizedCerts.sort((a, b) => {
    const typeDiff = compareUtf16CodeUnits(a.certType, b.certType);
    if (typeDiff !== 0) return typeDiff;
    const numDiff = compareUtf16CodeUnits(a.certNumber, b.certNumber);
    if (numDiff !== 0) return numDiff;
    return compareUtf16CodeUnits(a.issuingAuthority, b.issuingAuthority);
  });

  const derivedTier: OriginVerifierTier =
    hasAuthorityMatched && hasBrandAttested ? 3 : hasAuthorityMatched ? 1 : 2;

  let verifierTier: OriginVerifierTier;
  if (input.verifierTier === undefined) {
    verifierTier = derivedTier;
  } else {
    if (
      input.verifierTier !== 1 &&
      input.verifierTier !== 2 &&
      input.verifierTier !== 3
    ) {
      throw new OriginAttestationValidationError(
        'INVALID_VERIFIER_TIER',
        'verifierTier must be 1 (authority_matched), 2 (brand_attested), or 3 (both).'
      );
    }
    if (
      (input.verifierTier === 1 && !hasAuthorityMatched) ||
      (input.verifierTier === 2 && !hasBrandAttested) ||
      (input.verifierTier === 3 && (!hasAuthorityMatched || !hasBrandAttested))
    ) {
      throw new OriginAttestationValidationError(
        'INVALID_VERIFIER_TIER',
        `verifierTier ${input.verifierTier} is not supported by the supplied certification verification statuses.`
      );
    }
    verifierTier = input.verifierTier;
  }

  const verifiedAt =
    input.verifiedAt === undefined
      ? nowSec
      : parseUnixSeconds(input.verifiedAt, 'INVALID_VERIFIED_AT', 'verifiedAt');

  if (verifiedAt > nowSec + MAX_VERIFIED_AT_CLOCK_SKEW_SECONDS) {
    throw new OriginAttestationValidationError(
      'INVALID_VERIFIED_AT',
      `verifiedAt must not exceed now + ${MAX_VERIFIED_AT_CLOCK_SKEW_SECONDS}s clock skew.`
    );
  }

  let expirationTime: number;
  if (input.expirationTime !== undefined) {
    expirationTime = parseUnixSeconds(
      input.expirationTime,
      'EXPIRATION_TOO_SOON',
      'expirationTime'
    );
  } else if (earliestCertExpiresAtSec !== null) {
    expirationTime = earliestCertExpiresAtSec;
  } else {
    throw new OriginAttestationValidationError(
      'EXPIRATION_REQUIRED',
      'expirationTime is required when no certification specifies expiresAt.'
    );
  }

  if (expirationTime <= nowSec + MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS) {
    throw new OriginAttestationValidationError(
      'EXPIRATION_TOO_SOON',
      `expirationTime must be strictly greater than now + ${MIN_ATTESTATION_EXPIRATION_LEAD_SECONDS}s (1-hour safety buffer).`
    );
  }

  if (verifiedAt >= expirationTime) {
    throw new OriginAttestationValidationError(
      'INVALID_VERIFIED_AT',
      'verifiedAt must be strictly earlier than expirationTime.'
    );
  }

  if (
    earliestCertExpiresAtSec !== null &&
    expirationTime > earliestCertExpiresAtSec
  ) {
    throw new OriginAttestationValidationError(
      'EXPIRATION_TOO_SOON',
      'expirationTime must not exceed the earliest certification expiresAt timestamp.'
    );
  }

  const activeCertCount = normalizedCerts.length;

  const evidenceBundle: OriginEvidenceBundleV1 = {
    schema: RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
    masterProductId: normalizedMasterProductId,
    masterProductHash,
    gtin14: canonicalGtin14,
    originCountry,
    dosOrgId: normalizedDosOrgId,
    issuerOrgHash,
    ...(enterpriseTaxId !== undefined ? { enterpriseTaxId } : {}),
    verifierTier,
    activeCertCount,
    verifiedAt,
    expirationTime,
    certifications: normalizedCerts,
  };

  assertZeroPiiEvidence(evidenceBundle);

  const canonicalJcsJson = canonicalizeJcs(evidenceBundle);
  const canonicalJcsBytes = new Uint8Array(
    Buffer.from(canonicalJcsJson, 'utf8')
  );
  const certBundleHash = computeSha256Hex(canonicalJcsBytes);

  return {
    schema: RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
    schemaDefinition: RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION,
    payload: {
      masterProductHash,
      gtin14: canonicalGtin14,
      originCountry,
      originCountryBytes2,
      certBundleHash,
      issuerOrgHash,
      verifierTier,
      activeCertCount,
      verifiedAt,
    },
    easHeader: {
      expirationTime,
      revocable: true,
    },
    evidenceBundle,
    canonicalJcsJson,
    canonicalJcsBytes,
  };
}
