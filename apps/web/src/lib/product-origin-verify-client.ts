/**
 * Browser-safe Phase 3 DOS Chain Product Origin Verification library
 * (DOS/Rate#4365, paired with DOS/Rate#4358).
 *
 * Strictly zero Node-only imports (`node:crypto`, `Buffer`) and zero server DB
 * imports so it can be imported safely by Client Components, API helpers, and
 * Node unit tests alike.
 *
 * Security & privacy invariants:
 * - Fail-closed on ANY mismatch or error (wrong chainId/EAS link, wrong
 *   DOSAttester address, wrong schemaUid/schemaString, mismatched
 *   masterProductHash or gtin14, tampered raw JCS bytes failing Web Crypto
 *   SHA-256 against on-chain `certBundleHash`, revoked/superseded/expired
 *   states, HTTP failures, or timeouts).
 * - Computes SHA-256 directly over exact raw `ArrayBuffer` bytes from
 *   `/api/v1/rate/origin-evidence/<uid>.json?chain=mainnet|testnet` without
 *   re-serializing JSON.
 * - Zero wallets, zero gas, zero PII.
 */

import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from './fetch-response';
import {
  DOS_CHAIN_MAINNET_PUBLIC_META,
  DOS_CHAIN_TESTNET_PUBLIC_META,
  DOS_CHAIN_VERIFY_LABEL_SUFFIXES,
  PRODUCT_ATTESTATION_REVOCATION_REASONS,
  PRODUCT_ATTESTATION_STATUSES,
  buildDosChainAttestationUrl,
  buildDosChainTxUrl,
  buildDosChainVerifyLabels,
  cleanOptionalTimestamp,
  getDosChainNetworkFromChainId,
  normalizeHex32,
  normalizeProductAttestationSummary,
  truncateHexMiddle,
  type DosChainId,
  type DosChainNetworkName,
  type DosChainOriginVerifyLabels,
  type Hex32,
  type HexAddress,
  type HexBytes2,
  type OriginVerifierTier,
  type ProductAttestationRevocationReason,
  type ProductAttestationStatus,
  type ProductAttestationSummary,
} from './product-origin-verify-meta';

export {
  DOS_CHAIN_VERIFY_LABEL_SUFFIXES,
  PRODUCT_ATTESTATION_REVOCATION_REASONS,
  PRODUCT_ATTESTATION_STATUSES,
  buildDosChainAttestationUrl,
  buildDosChainTxUrl,
  buildDosChainVerifyLabels,
  cleanOptionalTimestamp,
  getDosChainNetworkFromChainId,
  normalizeHex32,
  normalizeProductAttestationSummary,
  truncateHexMiddle,
  type DosChainId,
  type DosChainNetworkName,
  type DosChainOriginVerifyLabels,
  type Hex32,
  type HexAddress,
  type HexBytes2,
  type OriginVerifierTier,
  type ProductAttestationRevocationReason,
  type ProductAttestationStatus,
  type ProductAttestationSummary,
};

export const RATE_PRODUCT_ORIGIN_SCHEMA_NAME =
  'rate.product.origin.v1' as const;

export const RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION =
  'bytes32 masterProductHash,string gtin14,bytes2 originCountry,bytes32 certBundleHash,bytes32 issuerOrgHash,uint8 verifierTier,uint8 activeCertCount,uint64 verifiedAt' as const;

export const MASTER_PRODUCT_HASH_PREFIX = 'RATE_PRODUCT_V1:' as const;
export const ISSUER_ORG_HASH_PREFIX = 'DOS_ORG_V1:' as const;

export const DOS_CHAIN_VERIFY_ORIGIN = 'https://doschain.com' as const;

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
  readonly registeredSchemaUid: Hex32 | null;
  readonly schemas: {
    readonly entityFlag: Hex32;
  };
}

/**
 * Canonical DOS Chain Mainnet (7979) constants verified against
 * `DOS-Chain/packages/agent-sdk/src/chains.ts` and
 * `DOS.Me/apps/api/src/modules/attestation/constants/index.ts`.
 */
export const DOS_CHAIN_MAINNET_CONFIG: DosChainNetworkConfig = {
  ...DOS_CHAIN_MAINNET_PUBLIC_META,
  caip2: 'eip155:7979',
  genesisHash:
    '0x3b5fbd6089c79e21843f16384316ad75de4951f8bb2d0f26e3ce12e984e2e82b',
  rpcUrl: 'https://main.doschain.com',
  verifyApiUrl: 'https://doschain.com/api/v1/attestation',
  contracts: {
    EAS: '0x79799066b2b5072E4B154Bedde14Dbc22caa0EA5',
    SchemaRegistry: '0x7979E91c465d3dde4faA7a6601b5b2c1C66c9999',
    Indexer: '0x79790d42648B9Cb2EC1Cda9BAAE9c04cBD731D96',
    DOSAttester: '0x7979f1310d4e608f7E0f75C44228de40DAeAa77E',
    DOSResolver: '0x79792c983a052A24165E988b91690C34f815b055',
    DOSVerifier: '0x797945b5d4bd23c83efe81ca652e66eafd2dc0de',
  },
  // Populated once `rate.product.origin.v1` is registered on DOS Chain Mainnet (DOS/DOS.Me#3008).
  registeredSchemaUid: null,
  schemas: {
    entityFlag:
      '0x59a2a28a81d3ddf7a90c71239597d5ee2dd178f89ac60094a4d1298781241749',
  },
} as const;

/**
 * Canonical DOS Chain Testnet (3939) constants verified against
 * `DOS-Chain/packages/agent-sdk/src/chains.ts` and
 * `DOS.Me/apps/api/src/modules/attestation/constants/index.ts`.
 */
export const DOS_CHAIN_TESTNET_CONFIG: DosChainNetworkConfig = {
  ...DOS_CHAIN_TESTNET_PUBLIC_META,
  caip2: 'eip155:3939',
  genesisHash:
    '0x36f98b2e8b3084d57efc46622a065c2a96ed51aca86ac229bce998be6b8abd2c',
  rpcUrl:
    'https://test.doschain.com/ext/bc/JASJZyVTWR7aviy4eY5yE8AVfdXtH33c1AinvzhLcVBARhcm9/rpc',
  verifyApiUrl: 'https://doschain.com/api/v1/attestation',
  contracts: {
    EAS: '0x393914754BfE6f08915eB4ec5321ADBD5Cff0EA5',
    SchemaRegistry: '0x39396aB64CFC0434C8C75043c2223609e5895C4e',
    Indexer: '0x3939e683a7f898A68CbA74D157222b0e8E8C1d96',
    DOSAttester: '0x3939Fa6941dd1e5F0859a7eDD79B12192159a77E',
    DOSResolver: '0x39399217BeA8ad60756b6e258Bb453cbD619b055',
    DOSVerifier: '0x3939880B183b8dC3a8b809F7BFEdcF8AfCB0C0de',
  },
  // Live registered on Testnet SchemaRegistry (block 424) & allowlisted on
  // DOSAttester (block 425) via DOS/DOS.Me#3008 (pinned in DOS/Rate#4385).
  registeredSchemaUid:
    '0x3d3991323a7deff5d6f4f856145e952ca135a7d5c10b974a2ad80d2f2c6758f2',
  schemas: {
    entityFlag:
      '0xca43cc67ca52f8c3ffb1674481ea7741b47c8d7ae4f6baed7685e2ed58172c65',
  },
} as const;

export const DOS_CHAIN_NETWORKS: Readonly<
  Record<DosChainNetworkName, DosChainNetworkConfig>
> = {
  mainnet: DOS_CHAIN_MAINNET_CONFIG,
  testnet: DOS_CHAIN_TESTNET_CONFIG,
};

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
const HEX_BYTES2_RE = /^0x([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/;
const ISO2_COUNTRY_RE = /^[A-Za-z]{2}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GTIN14_DIGITS_RE = /^\d{14}$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const DEFAULT_VERIFY_TIMEOUT_MS = 10_000;
const DEFAULT_LOOKUP_REFRESH_TIMEOUT_MS = 4_000;
export const MAX_EVIDENCE_BYTES = 512 * 1024;
export const MAX_ORIGIN_VERIFY_JSON_BYTES = 256 * 1024;
const PURE_DIGITS_RE = /^\d+$/;
const ABORTED_READ = Symbol('aborted_read');
const utf8Encoder = new TextEncoder();

function noop(): void {}

export function parseOriginEvidenceUidParam(rawUid: unknown): Hex32 | null {
  if (typeof rawUid !== 'string') return null;
  const match = ATTESTATION_UID_PARAM_RE.exec(rawUid);
  if (!match || !match[1]) return null;
  return match[1].toLowerCase() as Hex32;
}

export function buildOriginEvidencePath(
  uid: Hex32,
  network?: DosChainNetworkName
): string {
  const normalized = normalizeHex32(uid);
  if (!normalized) {
    throw new Error(
      'Attestation UID must be a 32-byte 0x-prefixed hex string.'
    );
  }
  if (network !== undefined) {
    const cfg = getDosChainConfig(network);
    return `/api/v1/rate/origin-evidence/${normalized}.json?chain=${cfg.network}`;
  }
  return `/api/v1/rate/origin-evidence/${normalized}.json`;
}

export function buildDosChainVerifyApiUrl(
  uid: Hex32,
  network: DosChainNetworkName = 'mainnet'
): string {
  const normalized = normalizeHex32(uid);
  if (!normalized) {
    throw new Error(
      'Attestation UID must be a 32-byte 0x-prefixed hex string.'
    );
  }
  const cfg = getDosChainConfig(network);
  const url = new URL(cfg.verifyApiUrl);
  url.searchParams.set('uid', normalized);
  url.searchParams.set('network', cfg.network);
  return url.toString();
}

// =============================================================================
// Pure TypeScript Ethereum Keccak-256 (Browser-safe, zero Node dependencies)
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

    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const srcIdx = x + 5 * y;
        const dstIdx = y + 5 * ((2 * x + 3 * y) % 5);
        b[dstIdx] = rotl64(state[srcIdx]!, KECCAK_ROT[srcIdx]!);
      }
    }

    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x += 1) {
        state[x + y] =
          b[x + y]! ^ (~b[((x + 1) % 5) + y]! & MASK64 & b[((x + 2) % 5) + y]!);
      }
    }

    state[0] = state[0]! ^ KECCAK_RC[round]!;
  }
}

export function keccak256Bytes(bytes: Uint8Array): Hex32 {
  const rate = 136;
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

export function keccak256Utf8Browser(input: string): Hex32 | null {
  if (typeof input !== 'string' || LONE_SURROGATE_RE.test(input)) {
    return null;
  }
  return keccak256Bytes(utf8Encoder.encode(input));
}

export function computeMasterProductHashBrowser(
  masterProductId: string
): Hex32 | null {
  if (typeof masterProductId !== 'string') return null;
  const normalized = masterProductId.trim().toLowerCase();
  if (!UUID_RE.test(normalized)) return null;
  return keccak256Utf8Browser(`${MASTER_PRODUCT_HASH_PREFIX}${normalized}`);
}

// =============================================================================
// Defensive Summary Normalizer (supports both DB snake_case & API camelCase)
// =============================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function isEmptyOrZeroSentinelTimestamp(value: unknown): boolean {
  if (value === null || value === undefined || value === 0) return true;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' || /^0+$/.test(trimmed);
  }
  return false;
}

function parseSmallIntRange(
  value: unknown,
  min: number,
  max: number
): number | null {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < min || value > max) return null;
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d{1,5}$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) return null;
    return parsed;
  }
  return null;
}

// =============================================================================
// Fail-Closed Client-Side 1-Click Cryptographic Verification
// =============================================================================

export type OriginProofVerificationStatus =
  'verified' | 'revoked' | 'expired' | 'mismatch' | 'unavailable';

export type OriginProofFailureReason =
  | 'INVALID_SUMMARY'
  | 'CRYPTO_UNAVAILABLE'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'REFRESH_RATE_LIMITED'
  | 'ATTESTATION_HTTP_ERROR'
  | 'EVIDENCE_HTTP_ERROR'
  | 'ATTESTATION_NOT_FOUND'
  | 'INVALID_ATTESTATION_PAYLOAD'
  | 'INVALID_EVIDENCE_JSON'
  | 'UID_MISMATCH'
  | 'CHAIN_MISMATCH'
  | 'ATTESTER_MISMATCH'
  | 'SCHEMA_MISMATCH'
  | 'MASTER_PRODUCT_HASH_MISMATCH'
  | 'GTIN_MISMATCH'
  | 'SUMMARY_MISMATCH'
  | 'BUNDLE_HASH_MISMATCH'
  | 'ONCHAIN_REVOKED'
  | 'DB_REGULATORY_REVOKED'
  | 'DB_SUPERSEDED'
  | 'ONCHAIN_EXPIRED';

export interface VerifyOriginProofClientInput {
  readonly summary: ProductAttestationSummary;
  readonly expectedMasterProductId?: string | null;
  readonly expectedGtin?: string | null;
  readonly expectedGtins?: readonly string[] | null;
  readonly registeredSchemaUid?: string | null;
  readonly evidenceBaseUrl?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly subtleImpl?: Pick<SubtleCrypto, 'digest'>;
  readonly nowMs?: number;
}

export interface OriginProofVerificationResult {
  readonly status: OriginProofVerificationStatus;
  readonly ok: boolean;
  readonly reason: OriginProofFailureReason | null;
  readonly network: DosChainNetworkName;
  readonly chainId: DosChainId;
  readonly attestationUid: Hex32;
  readonly computedSha256: Hex32 | null;
  readonly onChainCertBundleHash: Hex32 | null;
  readonly onChainStatus: 'valid' | 'revoked' | 'expired' | 'not_found' | null;
  readonly attester: string | null;
  readonly schemaUid: Hex32 | null;
  readonly gtin14: string | null;
  readonly originCountry: string | null;
  readonly verifierTier: OriginVerifierTier | null;
  readonly activeCertCount: number | null;
  readonly verifiedAt: number | null;
  readonly timeCreated: string | null;
  readonly expirationTime: string | null;
  readonly revocationTime: string | null;
  readonly attestationUrl: string;
  readonly txUrl: string;
  readonly evidenceUrl: string;
  readonly evidenceCertificationsCount: number | null;
}

function bytesToHex32(buffer: ArrayBuffer): Hex32 | null {
  const bytes = new Uint8Array(buffer);
  if (bytes.length !== 32) return null;
  let hex = '0x';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex as Hex32;
}

function normalizeSchemaString(raw: string): string {
  return raw
    .trim()
    .replace(/\s*,\s*/g, ',')
    .replace(/\s+/g, ' ');
}

function decodeOriginCountryField(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (ISO2_COUNTRY_RE.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  const hexMatch = HEX_BYTES2_RE.exec(trimmed);
  if (hexMatch && hexMatch[1] && hexMatch[2]) {
    const c0 = Number.parseInt(hexMatch[1], 16);
    const c1 = Number.parseInt(hexMatch[2], 16);
    const str = String.fromCharCode(c0, c1);
    if (ISO2_COUNTRY_RE.test(str)) {
      return str.toUpperCase();
    }
  }
  return null;
}

function parsePositiveUnixSeconds(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,15}$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function normalizeExpectedGtin14(raw: string): string | null {
  const digits = raw.replace(/[\s-]+/g, '');
  if (
    !/^\d+$/.test(digits) ||
    (digits.length !== 8 &&
      digits.length !== 12 &&
      digits.length !== 13 &&
      digits.length !== 14)
  ) {
    return null;
  }
  return digits.padStart(14, '0');
}

function parseChainIdValue(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 16);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
    if (/^\d{1,10}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
  }
  return null;
}

function matchesExpectedEasContractLink(
  rawLink: unknown,
  cfg: DosChainNetworkConfig
): boolean {
  if (typeof rawLink !== 'string') return false;
  const trimmed = rawLink.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const expected = new URL(`${cfg.explorerUrl}/address/${cfg.contracts.EAS}`);
    return (
      parsed.origin.toLowerCase() === expected.origin.toLowerCase() &&
      parsed.pathname.toLowerCase() === expected.pathname.toLowerCase()
    );
  } catch {
    return false;
  }
}

type BoundedBytesReadResult =
  | { readonly kind: 'ok'; readonly bytes: Uint8Array }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'error' };

type BoundedJsonReadResult =
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'invalid_json' }
  | { readonly kind: 'error' };

function parseDeclaredContentLength(res: Response): number | null {
  let rawContentLength: string | null = null;
  try {
    rawContentLength = res.headers?.get?.('content-length') ?? null;
  } catch {
    rawContentLength = null;
  }
  if (typeof rawContentLength !== 'string') return null;
  const trimmed = rawContentLength.trim();
  if (!trimmed || !PURE_DIGITS_RE.test(trimmed)) return null;
  const declared = Number(trimmed);
  if (!Number.isSafeInteger(declared)) {
    return Number.POSITIVE_INFINITY;
  }
  return declared;
}

function createAbortRace(
  signal: AbortSignal | undefined,
  onAbortCallback?: () => void
): {
  readonly promise: Promise<typeof ABORTED_READ> | null;
  readonly cleanup: () => void;
} {
  if (!signal) {
    return { promise: null, cleanup: noop };
  }
  let onAbort: (() => void) | null = null;
  const promise = new Promise<typeof ABORTED_READ>((resolve) => {
    if (signal.aborted) {
      onAbortCallback?.();
      resolve(ABORTED_READ);
      return;
    }
    onAbort = () => {
      onAbortCallback?.();
      resolve(ABORTED_READ);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return {
    promise,
    cleanup: () => {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
    },
  };
}

async function readBoundedResponseBytes(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<BoundedBytesReadResult> {
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return { kind: 'aborted' };
  }

  const declared = parseDeclaredContentLength(res);
  if (declared !== null && declared > maxBytes) {
    cancelUnreadResponseBody(res);
    return { kind: 'too_large' };
  }

  let body: ReadableStream<Uint8Array> | null | undefined;
  try {
    body = res.body;
  } catch {
    body = null;
  }

  if (body != null) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      if (typeof body.getReader !== 'function') {
        cancelUnreadResponseBody(res);
        return { kind: 'error' };
      }
      reader = body.getReader();
      if (!reader || typeof reader.read !== 'function') {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(res);
        return { kind: 'error' };
      }
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(res);
      return { kind: 'error' };
    }

    let cancelled = false;
    const cancelOnce = (): void => {
      if (cancelled) return;
      cancelled = true;
      cancelStreamReaderBestEffort(reader);
    };

    const abortRace = createAbortRace(signal, cancelOnce);
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      for (;;) {
        if (signal?.aborted) {
          cancelOnce();
          return { kind: 'aborted' };
        }
        const readPromise = Promise.resolve(reader.read());
        if (abortRace.promise) {
          readPromise.then(noop, noop);
        }
        const raced = abortRace.promise
          ? await Promise.race([readPromise, abortRace.promise])
          : await readPromise;
        if (raced === ABORTED_READ || signal?.aborted) {
          cancelOnce();
          return { kind: 'aborted' };
        }
        if (typeof raced !== 'object' || raced === null) {
          cancelOnce();
          return { kind: 'error' };
        }
        if (raced.done) break;
        const chunk = raced.value;
        if (!(chunk instanceof Uint8Array)) {
          cancelOnce();
          return { kind: 'error' };
        }
        const chunkLen = chunk.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelOnce();
          return { kind: 'error' };
        }
        totalBytes += chunkLen;
        if (totalBytes > maxBytes) {
          cancelOnce();
          return { kind: 'too_large' };
        }
        chunks.push(chunk);
      }
    } catch {
      cancelOnce();
      return { kind: signal?.aborted ? 'aborted' : 'error' };
    } finally {
      abortRace.cleanup();
      releaseStreamReaderLockBestEffort(reader);
    }

    if (signal?.aborted) {
      return { kind: 'aborted' };
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: 'ok', bytes: combined };
  }

  // Fallback for minimal mock responses without a ReadableStream body.
  const abortRace = createAbortRace(signal);
  try {
    if (typeof res.arrayBuffer === 'function') {
      const bufPromise = Promise.resolve(res.arrayBuffer());
      if (abortRace.promise) {
        bufPromise.then(noop, noop);
      }
      const raced = abortRace.promise
        ? await Promise.race([bufPromise, abortRace.promise])
        : await bufPromise;
      if (raced === ABORTED_READ || signal?.aborted) {
        return { kind: 'aborted' };
      }
      if (!(raced instanceof ArrayBuffer)) {
        return { kind: 'error' };
      }
      if (raced.byteLength > maxBytes) {
        return { kind: 'too_large' };
      }
      return { kind: 'ok', bytes: new Uint8Array(raced) };
    }
    if (typeof res.text === 'function') {
      const textPromise = Promise.resolve(res.text());
      if (abortRace.promise) {
        textPromise.then(noop, noop);
      }
      const raced = abortRace.promise
        ? await Promise.race([textPromise, abortRace.promise])
        : await textPromise;
      if (raced === ABORTED_READ || signal?.aborted) {
        return { kind: 'aborted' };
      }
      if (typeof raced !== 'string') {
        return { kind: 'error' };
      }
      const encoded = utf8Encoder.encode(raced);
      if (encoded.byteLength > maxBytes) {
        return { kind: 'too_large' };
      }
      return { kind: 'ok', bytes: encoded };
    }
    return { kind: 'error' };
  } catch {
    return { kind: signal?.aborted ? 'aborted' : 'error' };
  } finally {
    abortRace.cleanup();
  }
}

async function readBoundedJsonResponse(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<BoundedJsonReadResult> {
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return { kind: 'aborted' };
  }

  const declared = parseDeclaredContentLength(res);
  if (declared !== null && declared > maxBytes) {
    cancelUnreadResponseBody(res);
    return { kind: 'too_large' };
  }

  let body: ReadableStream<Uint8Array> | null | undefined;
  try {
    body = res.body;
  } catch {
    body = null;
  }

  if (body != null) {
    const byteResult = await readBoundedResponseBytes(res, maxBytes, signal);
    if (byteResult.kind !== 'ok') {
      return byteResult;
    }
    try {
      const decoded = new TextDecoder('utf-8', {
        fatal: true,
      }).decode(byteResult.bytes);
      return { kind: 'ok', value: JSON.parse(decoded) as unknown };
    } catch {
      return { kind: 'invalid_json' };
    }
  }

  // Fallback for minimal mock responses without a ReadableStream body.
  const abortRace = createAbortRace(signal);
  try {
    if (typeof res.json === 'function') {
      const jsonPromise = Promise.resolve(res.json());
      if (abortRace.promise) {
        jsonPromise.then(noop, noop);
      }
      const raced = abortRace.promise
        ? await Promise.race([jsonPromise, abortRace.promise])
        : await jsonPromise;
      if (raced === ABORTED_READ || signal?.aborted) {
        return { kind: 'aborted' };
      }
      return { kind: 'ok', value: raced };
    }
    if (typeof res.text === 'function') {
      const textPromise = Promise.resolve(res.text());
      if (abortRace.promise) {
        textPromise.then(noop, noop);
      }
      const raced = abortRace.promise
        ? await Promise.race([textPromise, abortRace.promise])
        : await textPromise;
      if (raced === ABORTED_READ || signal?.aborted) {
        return { kind: 'aborted' };
      }
      if (typeof raced !== 'string') {
        return { kind: 'error' };
      }
      if (utf8Encoder.encode(raced).byteLength > maxBytes) {
        return { kind: 'too_large' };
      }
      try {
        return { kind: 'ok', value: JSON.parse(raced) as unknown };
      } catch {
        return { kind: 'invalid_json' };
      }
    }
    return { kind: 'error' };
  } catch (err: unknown) {
    if (signal?.aborted) {
      return { kind: 'aborted' };
    }
    if (err instanceof SyntaxError) {
      return { kind: 'invalid_json' };
    }
    return { kind: 'error' };
  } finally {
    abortRace.cleanup();
  }
}

/**
 * Pure, testable, fail-closed client verifier for Phase 3 DOS Chain product
 * origin attestations (0 wallets, 0 gas).
 *
 * Fetches:
 * 1. `https://doschain.com/api/v1/attestation?uid=<uid>&network=mainnet|testnet`
 * 2. `/api/v1/rate/origin-evidence/<uid>.json?chain=mainnet|testnet` as raw `ArrayBuffer`
 *
 * Verifies:
 * - `uid`, `chainId` (and/or `links.easContract`), `attester === DOSAttester`,
 *   `schemaUid`, and `schemaString`
 * - `SHA-256(rawEvidenceBytes) === decodedPayload.certBundleHash === summary.evidenceBundleHash`
 * - `masterProductHash` and `gtin14` binding against both evidence JSON and
 *   optional caller expectations (`expectedMasterProductId`, `expectedGtin`)
 * - On-chain & DB revocation / expiration states (fail-closed, never green if
 *   revoked, superseded, expired, tampered, or unreachable).
 */
export async function verifyOriginProofClient(
  input: VerifyOriginProofClientInput
): Promise<OriginProofVerificationResult> {
  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
      ? input.nowMs
      : Date.now();
  const normalizedSummary = normalizeProductAttestationSummary(
    input.summary,
    nowMs
  );

  const fallbackChainId: DosChainId =
    input.summary?.chainId === 3939 ? 3939 : 7979;
  const fallbackConfig = getDosChainConfig(fallbackChainId);
  const fallbackUid =
    normalizeHex32(input.summary?.attestationUid) ??
    ('0x0000000000000000000000000000000000000000000000000000000000000000' as Hex32);

  const makeResult = (
    partial: Partial<OriginProofVerificationResult> & {
      readonly status: OriginProofVerificationStatus;
      readonly ok: boolean;
      readonly reason: OriginProofFailureReason | null;
    }
  ): OriginProofVerificationResult => {
    const cfg = normalizedSummary
      ? getDosChainConfig(normalizedSummary.chainId)
      : fallbackConfig;
    const uid = normalizedSummary?.attestationUid ?? fallbackUid;
    const txHash = normalizedSummary?.txHash ?? fallbackUid;
    const evidencePath = buildOriginEvidencePath(uid, cfg.network);
    const base =
      typeof input.evidenceBaseUrl === 'string' &&
      input.evidenceBaseUrl.trim().length > 0
        ? input.evidenceBaseUrl.trim().replace(/\/+$/, '')
        : '';
    return {
      network: cfg.network,
      chainId: cfg.chainId,
      attestationUid: uid,
      computedSha256: null,
      onChainCertBundleHash: null,
      onChainStatus: null,
      attester: null,
      schemaUid: null,
      gtin14: null,
      originCountry: null,
      verifierTier: null,
      activeCertCount: null,
      verifiedAt: null,
      timeCreated: null,
      expirationTime: null,
      revocationTime: null,
      attestationUrl: buildDosChainAttestationUrl(uid, cfg.network),
      txUrl: buildDosChainTxUrl(txHash, cfg.network),
      evidenceUrl: `${base}${evidencePath}`,
      evidenceCertificationsCount: null,
      ...partial,
    };
  };

  if (!normalizedSummary) {
    return makeResult({
      status: 'mismatch',
      ok: false,
      reason: 'INVALID_SUMMARY',
    });
  }

  const subtle =
    input.subtleImpl ??
    (typeof globalThis.crypto !== 'undefined'
      ? globalThis.crypto.subtle
      : undefined);
  if (!subtle || typeof subtle.digest !== 'function') {
    return makeResult({
      status: 'unavailable',
      ok: false,
      reason: 'CRYPTO_UNAVAILABLE',
    });
  }

  const cfg = getDosChainConfig(normalizedSummary.chainId);
  const verifyApiUrl = buildDosChainVerifyApiUrl(
    normalizedSummary.attestationUid,
    cfg.network
  );
  const evidencePath = buildOriginEvidencePath(
    normalizedSummary.attestationUid,
    cfg.network
  );
  const base =
    typeof input.evidenceBaseUrl === 'string' &&
    input.evidenceBaseUrl.trim().length > 0
      ? input.evidenceBaseUrl.trim().replace(/\/+$/, '')
      : '';
  const evidenceUrl = `${base}${evidencePath}`;

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return makeResult({
      status: 'unavailable',
      ok: false,
      reason: 'NETWORK_ERROR',
    });
  }

  const timeoutMs =
    typeof input.timeoutMs === 'number' &&
    Number.isFinite(input.timeoutMs) &&
    input.timeoutMs > 0
      ? input.timeoutMs
      : DEFAULT_VERIFY_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  const externalSignal = input.signal;

  const onExternalAbort = () => {
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      return makeResult({
        status: 'unavailable',
        ok: false,
        reason: 'NETWORK_ERROR',
      });
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let attestationRes: Response;
  let evidenceRes: Response;
  let resolvedAttestationRes: Response | undefined;
  let resolvedEvidenceRes: Response | undefined;
  let fetchFailed = false;
  const cancelResolvedSiblingsOnce = (): void => {
    if (resolvedAttestationRes) {
      const target = resolvedAttestationRes;
      resolvedAttestationRes = undefined;
      cancelUnreadResponseBody(target);
    }
    if (resolvedEvidenceRes) {
      const target = resolvedEvidenceRes;
      resolvedEvidenceRes = undefined;
      cancelUnreadResponseBody(target);
    }
  };
  try {
    const attestationFetch = Promise.resolve()
      .then(() =>
        fetchFn(verifyApiUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal,
        })
      )
      .then(
        (res) => {
          if (fetchFailed || controller.signal.aborted) {
            cancelUnreadResponseBody(res);
          } else {
            resolvedAttestationRes = res;
          }
          return res;
        },
        (err) => {
          fetchFailed = true;
          controller.abort();
          cancelResolvedSiblingsOnce();
          throw err;
        }
      );

    const evidenceFetch = Promise.resolve()
      .then(() =>
        fetchFn(evidenceUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        })
      )
      .then(
        (res) => {
          if (fetchFailed || controller.signal.aborted) {
            cancelUnreadResponseBody(res);
          } else {
            resolvedEvidenceRes = res;
          }
          return res;
        },
        (err) => {
          fetchFailed = true;
          controller.abort();
          cancelResolvedSiblingsOnce();
          throw err;
        }
      );

    [attestationRes, evidenceRes] = await Promise.all([
      attestationFetch,
      evidenceFetch,
    ]);
  } catch {
    cancelResolvedSiblingsOnce();
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
    return makeResult({
      status: 'unavailable',
      ok: false,
      reason: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
    });
  }

  let attestationRawJson: unknown;
  let rawEvidenceBuffer: ArrayBuffer;
  let evidenceHeaderHash: Hex32 | null = null;
  let evidenceErrorCode: string | null = null;

  const readController = new AbortController();
  const onOuterAbortForReads = () => {
    readController.abort();
  };
  if (controller.signal.aborted) {
    readController.abort();
  } else {
    controller.signal.addEventListener('abort', onOuterAbortForReads, {
      once: true,
    });
  }

  try {
    if (attestationRes.status === 404) {
      cancelUnreadResponseBody(attestationRes);
      cancelUnreadResponseBody(evidenceRes);
      return makeResult({
        status: 'mismatch',
        ok: false,
        reason: 'ATTESTATION_NOT_FOUND',
        onChainStatus: 'not_found',
      });
    }
    if (!attestationRes.ok) {
      cancelUnreadResponseBody(attestationRes);
      cancelUnreadResponseBody(evidenceRes);
      return makeResult({
        status: 'unavailable',
        ok: false,
        reason: 'ATTESTATION_HTTP_ERROR',
      });
    }

    if (!evidenceRes.ok) {
      cancelUnreadResponseBody(attestationRes);
      const errRead = await readBoundedJsonResponse(
        evidenceRes,
        MAX_ORIGIN_VERIFY_JSON_BYTES,
        controller.signal
      );
      if (
        errRead.kind === 'ok' &&
        isPlainObject(errRead.value) &&
        typeof errRead.value.code === 'string'
      ) {
        evidenceErrorCode = errRead.value.code;
      }
      if (evidenceErrorCode === 'EVIDENCE_INTEGRITY_MISMATCH') {
        return makeResult({
          status: 'mismatch',
          ok: false,
          reason: 'BUNDLE_HASH_MISMATCH',
        });
      }
      return makeResult({
        status: 'unavailable',
        ok: false,
        reason: 'EVIDENCE_HTTP_ERROR',
      });
    }

    const rawHeaderSha = evidenceRes.headers?.get?.('x-content-sha256') ?? null;
    if (rawHeaderSha !== null && rawHeaderSha.trim() !== '') {
      evidenceHeaderHash = normalizeHex32(rawHeaderSha);
      if (!evidenceHeaderHash) {
        cancelUnreadResponseBody(attestationRes);
        cancelUnreadResponseBody(evidenceRes);
        return makeResult({
          status: 'mismatch',
          ok: false,
          reason: 'BUNDLE_HASH_MISMATCH',
        });
      }
    }

    const [attestationRead, evidenceRead] = await Promise.all([
      readBoundedJsonResponse(
        attestationRes,
        MAX_ORIGIN_VERIFY_JSON_BYTES,
        readController.signal
      ).then((readResult) => {
        if (readResult.kind !== 'ok') {
          readController.abort();
        }
        return readResult;
      }),
      readBoundedResponseBytes(
        evidenceRes,
        MAX_EVIDENCE_BYTES,
        readController.signal
      ).then((readResult) => {
        if (readResult.kind !== 'ok') {
          readController.abort();
        }
        return readResult;
      }),
    ]);

    if (timedOut) {
      return makeResult({
        status: 'unavailable',
        ok: false,
        reason: 'TIMEOUT',
      });
    }
    if (externalSignal?.aborted) {
      return makeResult({
        status: 'unavailable',
        ok: false,
        reason: 'NETWORK_ERROR',
      });
    }
    if (evidenceRead.kind === 'too_large') {
      return makeResult({
        status: 'mismatch',
        ok: false,
        reason: 'INVALID_EVIDENCE_JSON',
      });
    }
    if (attestationRead.kind === 'too_large') {
      return makeResult({
        status: 'mismatch',
        ok: false,
        reason: 'INVALID_ATTESTATION_PAYLOAD',
      });
    }
    if (attestationRead.kind !== 'ok' || evidenceRead.kind !== 'ok') {
      return makeResult({
        status: 'unavailable',
        ok: false,
        reason: 'NETWORK_ERROR',
      });
    }

    attestationRawJson = attestationRead.value;
    rawEvidenceBuffer =
      evidenceRead.bytes.byteOffset === 0 &&
      evidenceRead.bytes.byteLength === evidenceRead.bytes.buffer.byteLength &&
      evidenceRead.bytes.buffer instanceof ArrayBuffer
        ? evidenceRead.bytes.buffer
        : evidenceRead.bytes.slice().buffer;
  } catch {
    cancelUnreadResponseBody(attestationRes);
    cancelUnreadResponseBody(evidenceRes);
    return makeResult({
      status: 'unavailable',
      ok: false,
      reason: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
    });
  } finally {
    controller.signal.removeEventListener('abort', onOuterAbortForReads);
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }

  // 1. Validate raw evidence bytes & compute SHA-256 via Web Crypto over exact ArrayBuffer
  if (
    !(rawEvidenceBuffer instanceof ArrayBuffer) ||
    rawEvidenceBuffer.byteLength < 2 ||
    rawEvidenceBuffer.byteLength > MAX_EVIDENCE_BYTES
  ) {
    return makeResult({
      status: 'mismatch',
      ok: false,
      reason: 'INVALID_EVIDENCE_JSON',
    });
  }

  let computedSha256: Hex32 | null = null;
  try {
    const digest = await subtle.digest('SHA-256', rawEvidenceBuffer);
    computedSha256 = bytesToHex32(digest);
  } catch {
    return makeResult({
      status: 'unavailable',
      ok: false,
      reason: 'CRYPTO_UNAVAILABLE',
    });
  }

  if (!computedSha256) {
    return makeResult({
      status: 'unavailable',
      ok: false,
      reason: 'CRYPTO_UNAVAILABLE',
    });
  }

  if (evidenceHeaderHash && evidenceHeaderHash !== computedSha256) {
    return makeResult({
      status: 'mismatch',
      ok: false,
      reason: 'BUNDLE_HASH_MISMATCH',
      computedSha256,
    });
  }

  let evidenceObj: Record<string, unknown>;
  try {
    const decodedText = new TextDecoder('utf-8', { fatal: true }).decode(
      rawEvidenceBuffer
    );
    const parsed: unknown = JSON.parse(decodedText);
    if (
      !isPlainObject(parsed) ||
      readOwn(parsed, 'schema') !== RATE_PRODUCT_ORIGIN_SCHEMA_NAME
    ) {
      return makeResult({
        status: 'mismatch',
        ok: false,
        reason: 'INVALID_EVIDENCE_JSON',
        computedSha256,
      });
    }
    evidenceObj = parsed;
  } catch {
    return makeResult({
      status: 'mismatch',
      ok: false,
      reason: 'INVALID_EVIDENCE_JSON',
      computedSha256,
    });
  }

  const evidenceCerts = readOwn(evidenceObj, 'certifications');
  const evidenceCertificationsCount = Array.isArray(evidenceCerts)
    ? evidenceCerts.length
    : null;

  // 2. Parse & fail-closed validate on-chain attestation response
  if (!isPlainObject(attestationRawJson)) {
    return makeResult({
      status: 'mismatch',
      ok: false,
      reason: 'INVALID_ATTESTATION_PAYLOAD',
      computedSha256,
      evidenceCertificationsCount,
    });
  }

  const rawOnChainStatus = readOwn(attestationRawJson, 'status');
  if (rawOnChainStatus === 'not_found') {
    return makeResult({
      status: 'mismatch',
      ok: false,
      reason: 'ATTESTATION_NOT_FOUND',
      onChainStatus: 'not_found',
      computedSha256,
      evidenceCertificationsCount,
    });
  }
  if (
    rawOnChainStatus !== 'valid' &&
    rawOnChainStatus !== 'revoked' &&
    rawOnChainStatus !== 'expired'
  ) {
    return makeResult({
      status: 'mismatch',
      ok: false,
      reason: 'INVALID_ATTESTATION_PAYLOAD',
      computedSha256,
      evidenceCertificationsCount,
    });
  }

  const onChainStatus: 'valid' | 'revoked' | 'expired' = rawOnChainStatus;
  const onChainUid = normalizeHex32(readOwn(attestationRawJson, 'uid'));
  const rawAttester = readOwn(attestationRawJson, 'attester');
  const attester =
    typeof rawAttester === 'string' && rawAttester.trim().length > 0
      ? rawAttester.trim()
      : null;
  const onChainSchemaUid = normalizeHex32(
    readOwn(attestationRawJson, 'schemaUid') ??
      readOwn(attestationRawJson, 'schema')
  );
  const rawSchemaString = readOwn(attestationRawJson, 'schemaString');
  const rawSchemaName = readOwn(attestationRawJson, 'schemaName');
  const timeCreated = cleanOptionalTimestamp(
    readOwn(attestationRawJson, 'timeCreated')
  );
  const rawExpirationTime = readOwn(attestationRawJson, 'expirationTime');
  const rawRevocationTime = readOwn(attestationRawJson, 'revocationTime');
  const expirationTime = cleanOptionalTimestamp(rawExpirationTime);
  const revocationTime = cleanOptionalTimestamp(rawRevocationTime);
  const hasUnparseableExpirationTime =
    !isEmptyOrZeroSentinelTimestamp(rawExpirationTime) &&
    expirationTime === null;
  const hasUnparseableRevocationTime =
    !isEmptyOrZeroSentinelTimestamp(rawRevocationTime) &&
    revocationTime === null;

  const decodedPayloadRaw = readOwn(attestationRawJson, 'decodedPayload');
  const decodedPayload = isPlainObject(decodedPayloadRaw)
    ? decodedPayloadRaw
    : null;

  const onChainMasterProductHash = decodedPayload
    ? normalizeHex32(readOwn(decodedPayload, 'masterProductHash'))
    : null;
  const rawOnChainGtin14 = decodedPayload
    ? readOwn(decodedPayload, 'gtin14')
    : null;
  const onChainGtin14 =
    typeof rawOnChainGtin14 === 'string' &&
    GTIN14_DIGITS_RE.test(rawOnChainGtin14.trim())
      ? rawOnChainGtin14.trim()
      : null;
  const onChainCertBundleHash = decodedPayload
    ? normalizeHex32(readOwn(decodedPayload, 'certBundleHash'))
    : null;
  const onChainOriginCountry = decodedPayload
    ? decodeOriginCountryField(readOwn(decodedPayload, 'originCountry'))
    : null;
  const onChainVerifierTier = decodedPayload
    ? (parseSmallIntRange(
        readOwn(decodedPayload, 'verifierTier'),
        1,
        3
      ) as OriginVerifierTier | null)
    : null;
  const onChainActiveCertCount = decodedPayload
    ? parseSmallIntRange(readOwn(decodedPayload, 'activeCertCount'), 1, 255)
    : null;
  const onChainVerifiedAt = decodedPayload
    ? parsePositiveUnixSeconds(readOwn(decodedPayload, 'verifiedAt'))
    : null;

  const baseDetails = {
    computedSha256,
    onChainCertBundleHash,
    onChainStatus,
    attester,
    schemaUid: onChainSchemaUid,
    gtin14: onChainGtin14,
    originCountry: onChainOriginCountry,
    verifierTier: onChainVerifierTier,
    activeCertCount: onChainActiveCertCount,
    verifiedAt: onChainVerifiedAt,
    timeCreated,
    expirationTime,
    revocationTime,
    evidenceCertificationsCount,
  };

  // 2a. UID match
  if (!onChainUid || onChainUid !== normalizedSummary.attestationUid) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'UID_MISMATCH',
    });
  }

  // 2b. Chain identity verification (explicit chainId and/or EAS contract link)
  const rawChainIdField = readOwn(attestationRawJson, 'chainId');
  const hasExplicitChainId =
    rawChainIdField !== undefined && rawChainIdField !== null;
  const parsedChainId = hasExplicitChainId
    ? parseChainIdValue(rawChainIdField)
    : null;

  const rawLinks = readOwn(attestationRawJson, 'links');
  const rawEasContractLink = isPlainObject(rawLinks)
    ? readOwn(rawLinks, 'easContract')
    : undefined;
  const hasEasContractLink =
    typeof rawEasContractLink === 'string' && rawEasContractLink.trim() !== '';

  if (hasExplicitChainId && parsedChainId !== cfg.chainId) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'CHAIN_MISMATCH',
    });
  }
  if (
    hasEasContractLink &&
    !matchesExpectedEasContractLink(rawEasContractLink, cfg)
  ) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'CHAIN_MISMATCH',
    });
  }
  if (!hasExplicitChainId && !hasEasContractLink) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'CHAIN_MISMATCH',
    });
  }

  // 2c. Attester must strictly match canonical DOSAttester for the target chain
  if (
    !attester ||
    attester.toLowerCase() !== cfg.contracts.DOSAttester.toLowerCase()
  ) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'ATTESTER_MISMATCH',
    });
  }

  // 2d. Schema UID, optional registeredSchemaUid pin, and schemaString/schemaName check
  if (!onChainSchemaUid || onChainSchemaUid !== normalizedSummary.schemaUid) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'SCHEMA_MISMATCH',
    });
  }
  if (onChainSchemaUid === cfg.schemas.entityFlag.toLowerCase()) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'SCHEMA_MISMATCH',
    });
  }
  const configuredSchemaUid =
    input.registeredSchemaUid !== undefined
      ? input.registeredSchemaUid
      : cfg.registeredSchemaUid;
  if (configuredSchemaUid !== undefined && configuredSchemaUid !== null) {
    if (typeof configuredSchemaUid !== 'string') {
      return makeResult({
        ...baseDetails,
        status: 'mismatch',
        ok: false,
        reason: 'SCHEMA_MISMATCH',
      });
    }
    const trimmedConfigured = configuredSchemaUid.trim();
    if (trimmedConfigured.length > 0) {
      const normalizedRegistered = normalizeHex32(trimmedConfigured);
      if (
        !normalizedRegistered ||
        onChainSchemaUid !== normalizedRegistered ||
        normalizedSummary.schemaUid !== normalizedRegistered
      ) {
        return makeResult({
          ...baseDetails,
          status: 'mismatch',
          ok: false,
          reason: 'SCHEMA_MISMATCH',
        });
      }
    }
  }
  if (rawSchemaString !== undefined && rawSchemaString !== null) {
    if (typeof rawSchemaString !== 'string') {
      return makeResult({
        ...baseDetails,
        status: 'mismatch',
        ok: false,
        reason: 'SCHEMA_MISMATCH',
      });
    }
    const normalizedSchemaStr = normalizeSchemaString(rawSchemaString);
    if (
      normalizedSchemaStr !== RATE_PRODUCT_ORIGIN_SCHEMA_NAME &&
      normalizedSchemaStr !== RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION
    ) {
      return makeResult({
        ...baseDetails,
        status: 'mismatch',
        ok: false,
        reason: 'SCHEMA_MISMATCH',
      });
    }
  }
  if (
    rawSchemaName !== undefined &&
    rawSchemaName !== null &&
    (typeof rawSchemaName !== 'string' ||
      rawSchemaName.trim() !== RATE_PRODUCT_ORIGIN_SCHEMA_NAME)
  ) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'SCHEMA_MISMATCH',
    });
  }

  // 2e. Required decoded payload fields
  if (
    !decodedPayload ||
    !onChainMasterProductHash ||
    !onChainGtin14 ||
    !onChainCertBundleHash
  ) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'INVALID_ATTESTATION_PAYLOAD',
    });
  }

  // 2f. Cryptographic SHA-256 verification over exact raw evidence bytes
  if (
    computedSha256 !== onChainCertBundleHash ||
    computedSha256 !== normalizedSummary.evidenceBundleHash
  ) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'BUNDLE_HASH_MISMATCH',
    });
  }

  // 2g. masterProductHash binding against evidence bundle & optional product UUID
  const evidenceMasterProductHash = normalizeHex32(
    readOwn(evidenceObj, 'masterProductHash')
  );
  if (
    !evidenceMasterProductHash ||
    evidenceMasterProductHash !== onChainMasterProductHash
  ) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'MASTER_PRODUCT_HASH_MISMATCH',
    });
  }

  if (
    typeof input.expectedMasterProductId === 'string' &&
    input.expectedMasterProductId.trim().length > 0
  ) {
    const expectedNormalizedId = input.expectedMasterProductId
      .trim()
      .toLowerCase();
    const expectedHash = computeMasterProductHashBrowser(expectedNormalizedId);
    const evidenceProductIdRaw = readOwn(evidenceObj, 'masterProductId');
    const evidenceProductId =
      typeof evidenceProductIdRaw === 'string'
        ? evidenceProductIdRaw.trim().toLowerCase()
        : null;
    if (
      !expectedHash ||
      expectedHash !== onChainMasterProductHash ||
      (evidenceProductId !== null && evidenceProductId !== expectedNormalizedId)
    ) {
      return makeResult({
        ...baseDetails,
        status: 'mismatch',
        ok: false,
        reason: 'MASTER_PRODUCT_HASH_MISMATCH',
      });
    }
  }

  // 2h. gtin14 binding against evidence bundle & optional expected GTIN
  const evidenceGtin14Raw = readOwn(evidenceObj, 'gtin14');
  const evidenceGtin14 =
    typeof evidenceGtin14Raw === 'string' ? evidenceGtin14Raw.trim() : '';
  if (!evidenceGtin14 || evidenceGtin14 !== onChainGtin14) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'GTIN_MISMATCH',
    });
  }

  const expectedGtinCandidates: string[] = [];
  if (
    typeof input.expectedGtin === 'string' &&
    input.expectedGtin.trim().length > 0
  ) {
    expectedGtinCandidates.push(input.expectedGtin);
  }
  if (Array.isArray(input.expectedGtins)) {
    for (const candidate of input.expectedGtins) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        expectedGtinCandidates.push(candidate);
      }
    }
  }
  if (expectedGtinCandidates.length > 0) {
    const matchedExpected = expectedGtinCandidates.some((candidate) => {
      const normalized = normalizeExpectedGtin14(candidate);
      return normalized !== null && normalized === onChainGtin14;
    });
    if (!matchedExpected) {
      return makeResult({
        ...baseDetails,
        status: 'mismatch',
        ok: false,
        reason: 'GTIN_MISMATCH',
      });
    }
  }

  // 3a. On-chain revocation check (runs before DB summary drift checks once
  // cryptographic chain, attester, schema, bundle hash & product bindings pass)
  if (onChainStatus === 'revoked' || revocationTime !== null) {
    return makeResult({
      ...baseDetails,
      status: 'revoked',
      ok: false,
      reason: 'ONCHAIN_REVOKED',
    });
  }
  if (hasUnparseableRevocationTime) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'INVALID_ATTESTATION_PAYLOAD',
    });
  }

  // 2i. Verify DB summary verifierTier & activeCertCount match on-chain truth
  if (
    onChainVerifierTier !== normalizedSummary.verifierTier ||
    onChainActiveCertCount !== normalizedSummary.activeCertCount
  ) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'SUMMARY_MISMATCH',
    });
  }

  // 3b. DB revocation & expiration checks (fail-closed on both on-chain & DB state)
  if (normalizedSummary.status === 'regulatory_revoked') {
    return makeResult({
      ...baseDetails,
      status: 'revoked',
      ok: false,
      reason: 'DB_REGULATORY_REVOKED',
    });
  }

  if (normalizedSummary.status === 'superseded') {
    return makeResult({
      ...baseDetails,
      status: 'revoked',
      ok: false,
      reason: 'DB_SUPERSEDED',
    });
  }

  const onChainExpMs = expirationTime ? Date.parse(expirationTime) : NaN;
  const summaryExpMs = normalizedSummary.expiresAt
    ? Date.parse(normalizedSummary.expiresAt)
    : NaN;
  if (
    onChainStatus === 'expired' ||
    normalizedSummary.status === 'expired' ||
    (Number.isFinite(onChainExpMs) && onChainExpMs <= nowMs) ||
    (Number.isFinite(summaryExpMs) && summaryExpMs <= nowMs)
  ) {
    return makeResult({
      ...baseDetails,
      status: 'expired',
      ok: false,
      reason: 'ONCHAIN_EXPIRED',
    });
  }
  if (hasUnparseableExpirationTime) {
    return makeResult({
      ...baseDetails,
      status: 'mismatch',
      ok: false,
      reason: 'INVALID_ATTESTATION_PAYLOAD',
    });
  }

  return makeResult({
    ...baseDetails,
    status: 'verified',
    ok: true,
    reason: null,
  });
}

// =============================================================================
// Best-Effort Live DB Attestation Refresh (ISR Freshness for Verify Drawer)
// =============================================================================

function computeGtinMod10CheckDigitBrowser(
  digitsWithoutCheck: string
): number | null {
  if (!PURE_DIGITS_RE.test(digitsWithoutCheck)) return null;
  const len = digitsWithoutCheck.length;
  if (len !== 7 && len !== 11 && len !== 12 && len !== 13) return null;
  let sum = 0;
  for (let i = len - 1, posFromRight = 1; i >= 0; i -= 1, posFromRight += 1) {
    const digit = digitsWithoutCheck.charCodeAt(i) - 48;
    sum += posFromRight % 2 === 1 ? digit * 3 : digit;
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * Maximum number of unique candidate GTINs `refreshAttestationSummaryFromOriginLookup`
 * will probe within a single refresh budget when an earlier candidate resolves
 * to a different legacy `masterProductId` or is unmatched (DOS/Rate#4390).
 *
 * Kept strictly bounded (3 candidates -> 3 retries = 9 <= 10 req/min `?fresh=1`
 * limit) to prevent fan-out and protect shared-IP live refresh budgets.
 */
export const MAX_REFRESH_LOOKUP_GTIN_CANDIDATES = 3;

function validateRefreshLookupGtin(raw: string): string | null {
  const digits = raw.replace(/[\s-]+/g, '');
  if (!PURE_DIGITS_RE.test(digits)) return null;
  if (
    digits.length !== 8 &&
    digits.length !== 12 &&
    digits.length !== 13 &&
    digits.length !== 14
  ) {
    return null;
  }
  const expectedCheck = computeGtinMod10CheckDigitBrowser(digits.slice(0, -1));
  const actualCheck = digits.charCodeAt(digits.length - 1) - 48;
  if (expectedCheck === null || expectedCheck !== actualCheck) {
    return null;
  }
  return digits;
}

/**
 * Selects up to `maxCandidates` unique, privacy-safe retail GTINs (8/12/13/14
 * digits with valid GS1 Mod-10 check digit) for live DB attestation refresh.
 *
 * - When an explicit valid `expectedGtin` (e.g. a scanned barcode) is provided,
 *   returns ONLY that validated GTIN without fanning out to extra
 *   `expectedGtins` candidates (DOS/Rate#4395).
 * - Otherwise selects up to `maxCandidates` deduplicated valid GTINs from
 *   `expectedGtins` in priority order (capped at
 *   `MAX_REFRESH_LOOKUP_GTIN_CANDIDATES`) for multi-GTIN PDP callers.
 * - Strictly rejects 15-digit IMEIs, 16-digit IMEISVs, serial numbers, and
 *   malformed codes so sensitive device identifiers never leave the browser.
 */
export function selectRefreshLookupGtins(
  expectedGtin?: string | null,
  expectedGtins?: readonly string[] | null,
  maxCandidates: number = MAX_REFRESH_LOOKUP_GTIN_CANDIDATES
): readonly string[] {
  const limit =
    typeof maxCandidates === 'number' &&
    Number.isFinite(maxCandidates) &&
    maxCandidates > 0
      ? Math.min(Math.trunc(maxCandidates), MAX_REFRESH_LOOKUP_GTIN_CANDIDATES)
      : 0;
  if (limit === 0) return [];

  if (typeof expectedGtin === 'string' && expectedGtin.trim().length > 0) {
    const validatedExplicit = validateRefreshLookupGtin(expectedGtin);
    if (validatedExplicit !== null) {
      return [validatedExplicit];
    }
  }

  const seenGtin14 = new Set<string>();
  const selected: string[] = [];
  if (Array.isArray(expectedGtins)) {
    for (const candidate of expectedGtins) {
      if (selected.length >= limit) break;
      if (typeof candidate !== 'string' || candidate.trim().length === 0) {
        continue;
      }
      const digits = validateRefreshLookupGtin(candidate);
      if (digits === null) continue;
      const canonicalGtin14 = digits.padStart(14, '0');
      if (seenGtin14.has(canonicalGtin14)) continue;
      seenGtin14.add(canonicalGtin14);
      selected.push(digits);
    }
  }
  return selected;
}

/**
 * Selects the first privacy-safe retail GTIN (8/12/13/14 digits with valid GS1
 * Mod-10 check digit) from `expectedGtin` / `expectedGtins`. Strictly rejects
 * 15-digit IMEIs, 16-digit IMEISVs, serial numbers, and malformed codes.
 */
export function selectRefreshLookupGtin(
  expectedGtin?: string | null,
  expectedGtins?: readonly string[] | null
): string | null {
  return selectRefreshLookupGtins(expectedGtin, expectedGtins, 1)[0] ?? null;
}

export interface RefreshAttestationLookupInput {
  readonly currentSummary: ProductAttestationSummary;
  readonly expectedMasterProductId?: string | null;
  readonly expectedGtin?: string | null;
  readonly expectedGtins?: readonly string[] | null;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
}

export interface RefreshAttestationLookupResult {
  readonly summary: ProductAttestationSummary;
  readonly refreshed: boolean;
  readonly uidChanged: boolean;
  readonly refreshThrottled: boolean;
}

export function buildUnavailableOriginProofResult(
  summary: ProductAttestationSummary,
  reason: OriginProofFailureReason = 'NETWORK_ERROR'
): OriginProofVerificationResult {
  const fallbackChainId: DosChainId = summary.chainId === 3939 ? 3939 : 7979;
  const fallbackCfg = getDosChainConfig(fallbackChainId);
  const zeroHex32 =
    '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex32;
  const uid = normalizeHex32(summary.attestationUid) ?? zeroHex32;
  const txHash = normalizeHex32(summary.txHash) ?? zeroHex32;

  return {
    status: 'unavailable',
    ok: false,
    reason,
    network: fallbackCfg.network,
    chainId: fallbackCfg.chainId,
    attestationUid: uid,
    computedSha256: null,
    onChainCertBundleHash: null,
    onChainStatus: null,
    attester: null,
    schemaUid: null,
    gtin14: null,
    originCountry: null,
    verifierTier: null,
    activeCertCount: null,
    verifiedAt: null,
    timeCreated: null,
    expirationTime: null,
    revocationTime: null,
    attestationUrl: buildDosChainAttestationUrl(uid, fallbackCfg.network),
    txUrl: buildDosChainTxUrl(txHash, fallbackCfg.network),
    evidenceUrl: buildOriginEvidencePath(uid, fallbackCfg.network),
    evidenceCertificationsCount: null,
  };
}

/**
 * Pure fail-closed state-transition guard for live DB attestation refreshes
 * (DOS/Rate#4374, DOS/Rate#4385).
 *
 * - Rejects cross-chain swaps (`freshSummary.chainId !== currentSummary.chainId`).
 * - Blocks any non-active -> active regression for the same attestation UID.
 * - Blocks every terminal revocation (`regulatory_revoked` / `revoked`) -> `active`
 *   transition (even across different UIDs).
 * - Allows `superseded` -> `active` ONLY when `currentSummary.supersededByUid`
 *   is a valid non-empty 32-byte hex UID matching `freshSummary.attestationUid`
 *   (case-insensitively) and distinct from `currentSummary.attestationUid`.
 */
export function resolveRefreshedAttestationSummary(
  currentSummary: ProductAttestationSummary,
  freshSummary: ProductAttestationSummary
): RefreshAttestationLookupResult {
  const unchanged: RefreshAttestationLookupResult = {
    summary: currentSummary,
    refreshed: false,
    uidChanged: false,
    refreshThrottled: false,
  };

  if (freshSummary.chainId !== currentSummary.chainId) {
    return unchanged;
  }

  const currentUidLower = currentSummary.attestationUid.toLowerCase();
  const freshUidLower = freshSummary.attestationUid.toLowerCase();
  const sameUid = freshUidLower === currentUidLower;

  const currentStatus =
    typeof currentSummary.status === 'string'
      ? currentSummary.status.trim().toLowerCase()
      : '';
  const freshStatus =
    typeof freshSummary.status === 'string'
      ? freshSummary.status.trim().toLowerCase()
      : '';

  if (freshStatus === 'active') {
    if (sameUid && currentStatus !== 'active') {
      return unchanged;
    }

    if (currentStatus === 'superseded') {
      const expectedReplacementUid = normalizeHex32(
        currentSummary.supersededByUid
      );
      if (!expectedReplacementUid || freshUidLower !== expectedReplacementUid) {
        return unchanged;
      }
    } else if (currentStatus !== 'active' && currentStatus !== 'expired') {
      return unchanged;
    }
  }

  return {
    summary: freshSummary,
    refreshed: true,
    uidChanged: !sameUid,
    refreshThrottled: false,
  };
}

/**
 * Best-effort live DB freshness check against `/api/v1/rate/origin-lookup`
 * when verifying from ISR-cached product pages (`revalidate = 300`).
 *
 * - Immediately detects DB-only `revoked` / `regulatory_revoked`, `superseded`,
 *   or `expired` transitions, as well as a newer replacement attestation UID.
 * - When an explicit valid `expectedGtin` is provided, probes only that
 *   validated GTIN; otherwise iterates up to `MAX_REFRESH_LOOKUP_GTIN_CANDIDATES`
 *   deduplicated valid GTINs from `expectedGtins` sharing a single AbortSignal
 *   and timeout budget when an earlier candidate matches a different legacy
 *   `masterProductId` or is unmatched, failing closed if none match.
 * - Strictly preserves product & chain binding (`expectedMasterProductId` and
 *   `chainId`) before adopting a refreshed summary.
 * - Propagates `refreshThrottled: true` on HTTP 429 so callers fail closed
 *   rather than verifying a potentially stale cached summary (DOS/Rate#4395);
 *   other transient lookup errors return `refreshThrottled: false` with the
 *   original summary so fail-closed on-chain verification still runs.
 */
export async function refreshAttestationSummaryFromOriginLookup(
  input: RefreshAttestationLookupInput
): Promise<RefreshAttestationLookupResult> {
  const unchanged: RefreshAttestationLookupResult = {
    summary: input.currentSummary,
    refreshed: false,
    uidChanged: false,
    refreshThrottled: false,
  };

  const expectedId =
    typeof input.expectedMasterProductId === 'string' &&
    input.expectedMasterProductId.trim().length > 0
      ? input.expectedMasterProductId.trim().toLowerCase()
      : null;
  if (!expectedId) {
    return unchanged;
  }

  const lookupGtins = selectRefreshLookupGtins(
    input.expectedGtin,
    input.expectedGtins
  );
  if (lookupGtins.length === 0 || input.signal?.aborted) {
    return unchanged;
  }

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return unchanged;
  }

  const base =
    typeof input.baseUrl === 'string' && input.baseUrl.trim().length > 0
      ? input.baseUrl.trim().replace(/\/+$/, '')
      : '';

  const timeoutMs =
    typeof input.timeoutMs === 'number' &&
    Number.isFinite(input.timeoutMs) &&
    input.timeoutMs > 0
      ? input.timeoutMs
      : DEFAULT_LOOKUP_REFRESH_TIMEOUT_MS;

  const controller = new AbortController();
  const externalSignal = input.signal;
  const onExternalAbort = () => {
    controller.abort();
  };
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  let res: Response | undefined;
  try {
    for (const lookupGtin of lookupGtins) {
      if (externalSignal?.aborted || controller.signal.aborted) {
        return unchanged;
      }

      const lookupUrl = `${base}/api/v1/rate/origin-lookup?code=${encodeURIComponent(lookupGtin)}&fresh=1`;
      res = undefined;
      res = await fetchFn(lookupUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      });
      if (externalSignal?.aborted || controller.signal.aborted) {
        cancelUnreadResponseBody(res);
        return unchanged;
      }
      if (!res.ok) {
        cancelUnreadResponseBody(res);
        // Server-side 400 (e.g. INVALID_GTIN) does not burn `?fresh=1` quota
        // and only invalidates this single candidate; stop immediately on
        // 429/5xx/other errors so we never fan out against a throttled or
        // unhealthy origin. Propagate `refreshThrottled: true` on 429 so
        // callers fail closed instead of verifying a potentially stale summary
        // (DOS/Rate#4395).
        if (res.status === 400) {
          continue;
        }
        if (res.status === 429) {
          return {
            summary: input.currentSummary,
            refreshed: false,
            uidChanged: false,
            refreshThrottled: true,
          };
        }
        return unchanged;
      }

      const payloadResult = await readBoundedJsonResponse(
        res,
        MAX_ORIGIN_VERIFY_JSON_BYTES,
        controller.signal
      );
      if (
        payloadResult.kind !== 'ok' ||
        externalSignal?.aborted ||
        controller.signal.aborted ||
        !isPlainObject(payloadResult.value)
      ) {
        return unchanged;
      }
      const payload = payloadResult.value;
      if (readOwn(payload, 'ok') !== true) {
        return unchanged;
      }
      const data = readOwn(payload, 'data');
      if (!isPlainObject(data)) {
        return unchanged;
      }
      if (readOwn(data, 'schemaReady') === false) {
        return unchanged;
      }
      if (readOwn(data, 'matched') !== true) {
        continue;
      }
      const match = readOwn(data, 'match');
      if (!isPlainObject(match)) {
        return unchanged;
      }

      const rawMatchId = readOwn(match, 'masterProductId');
      const matchId =
        typeof rawMatchId === 'string' && rawMatchId.trim().length > 0
          ? rawMatchId.trim().toLowerCase()
          : null;
      if (!matchId || matchId !== expectedId) {
        // Legacy cross-master identifier row: fall through to the next bounded
        // candidate GTIN sharing the same AbortSignal/timeout budget.
        continue;
      }

      const rawAtt = readOwn(match, 'attestation');
      if (!isPlainObject(rawAtt)) {
        return unchanged;
      }

      const rawStatus = readOwn(rawAtt, 'status');
      const normalizedInput =
        typeof rawStatus === 'string' &&
        rawStatus.trim().toLowerCase() === 'revoked'
          ? { ...rawAtt, status: 'regulatory_revoked' }
          : rawAtt;

      const freshSummary = normalizeProductAttestationSummary(
        normalizedInput,
        input.nowMs
      );
      if (!freshSummary) {
        return unchanged;
      }

      return resolveRefreshedAttestationSummary(
        input.currentSummary,
        freshSummary
      );
    }

    return unchanged;
  } catch {
    cancelUnreadResponseBody(res);
    return unchanged;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}
