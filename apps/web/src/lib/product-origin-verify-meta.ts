/**
 * Lightweight, dependency-free DOS Chain origin attestation metadata, URL
 * builders, summary normalizer, and UI label builder (DOS/Rate#4869).
 *
 * Shared by Server Components (`ProductOriginRegulatorySection`), lightweight
 * client facades (`LazyDosChainOriginVerifyDrawer`, `OriginCatalogMatchCard`),
 * and the heavy on-demand verification engine (`product-origin-verify-client.ts`)
 * so PDP and `/inspect` initial bundles never pull Keccak-256, Web Crypto
 * proof verification, or live lookup refresh logic until the user clicks
 * Verify on-chain.
 */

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

export const PRODUCT_ATTESTATION_STATUSES = [
  'active',
  'superseded',
  'regulatory_revoked',
  'expired',
] as const;

export type ProductAttestationStatus =
  (typeof PRODUCT_ATTESTATION_STATUSES)[number];

export const PRODUCT_ATTESTATION_REVOCATION_REASONS = [
  'superseded',
  'regulatory_revoked',
] as const;

export type ProductAttestationRevocationReason =
  (typeof PRODUCT_ATTESTATION_REVOCATION_REASONS)[number];

export interface ProductAttestationSummary {
  readonly attestationUid: Hex32;
  readonly chainId: DosChainId;
  readonly schemaUid: Hex32;
  readonly evidenceBundleHash: Hex32;
  readonly txHash: Hex32;
  readonly verifierTier: OriginVerifierTier;
  readonly activeCertCount: number;
  readonly status: ProductAttestationStatus;
  readonly revokedAt: string | null;
  readonly revocationReason: ProductAttestationRevocationReason | null;
  readonly supersededByUid: Hex32 | null;
  readonly expiresAt: string | null;
}

export interface DosChainPublicMeta {
  readonly network: DosChainNetworkName;
  readonly label: string;
  readonly chainId: DosChainId;
  readonly explorerUrl: string;
  readonly attestationExplorerBaseUrl: string;
}

export const DOS_CHAIN_MAINNET_PUBLIC_META: DosChainPublicMeta = {
  network: 'mainnet',
  label: 'DOS Chain Mainnet',
  chainId: 7979,
  explorerUrl: 'https://doscan.io',
  attestationExplorerBaseUrl: 'https://doschain.com/attestation',
} as const;

export const DOS_CHAIN_TESTNET_PUBLIC_META: DosChainPublicMeta = {
  network: 'testnet',
  label: 'DOS Chain Testnet',
  chainId: 3939,
  explorerUrl: 'https://test.doscan.io',
  attestationExplorerBaseUrl: 'https://doschain.com/attestation',
} as const;

export function getDosChainPublicMeta(
  networkOrChainId: DosChainNetworkName | DosChainId
): DosChainPublicMeta {
  if (networkOrChainId === 'mainnet' || networkOrChainId === 7979) {
    return DOS_CHAIN_MAINNET_PUBLIC_META;
  }
  if (networkOrChainId === 'testnet' || networkOrChainId === 3939) {
    return DOS_CHAIN_TESTNET_PUBLIC_META;
  }
  throw new Error(
    `Unsupported DOS Chain network or chainId: ${String(networkOrChainId)}`
  );
}

export function getDosChainNetworkFromChainId(
  chainId: unknown
): DosChainNetworkName | null {
  if (chainId === 7979) return 'mainnet';
  if (chainId === 3939) return 'testnet';
  return null;
}

const HEX32_RE = /^0x[0-9a-fA-F]{64}$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHARS_RE = /\p{Cc}/u;
const SIGNED_INTEGER_RE = /^-?\d+$/;
const MAX_UNIX_SECONDS_FOR_DATE = 100_000_000_000;

const ATTESTATION_STATUS_SET: ReadonlySet<string> = new Set(
  PRODUCT_ATTESTATION_STATUSES
);
const REVOCATION_REASON_SET: ReadonlySet<string> = new Set(
  PRODUCT_ATTESTATION_REVOCATION_REASONS
);

export function normalizeHex32(raw: unknown): Hex32 | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!HEX32_RE.test(trimmed)) return null;
  return trimmed.toLowerCase() as Hex32;
}

export function truncateHexMiddle(hex: string, head = 10, tail = 8): string {
  if (hex.length <= head + tail + 3) return hex;
  return `${hex.slice(0, head)}...${hex.slice(-tail)}`;
}

export function buildDosChainAttestationUrl(
  uid: Hex32,
  network: DosChainNetworkName = 'mainnet'
): string {
  const normalized = normalizeHex32(uid);
  if (!normalized) {
    throw new Error(
      'Attestation UID must be a 32-byte 0x-prefixed hex string.'
    );
  }
  const meta = getDosChainPublicMeta(network);
  return `${meta.attestationExplorerBaseUrl}/${normalized}`;
}

export function buildDosChainTxUrl(
  txHash: Hex32,
  network: DosChainNetworkName = 'mainnet'
): string {
  const normalized = normalizeHex32(txHash);
  if (!normalized) {
    throw new Error(
      'Transaction hash must be a 32-byte 0x-prefixed hex string.'
    );
  }
  const meta = getDosChainPublicMeta(network);
  return `${meta.explorerUrl}/tx/${normalized}`;
}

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

/**
 * Parses an optional ISO-8601 timestamp or native EAS `uint64` unix-second
 * timestamp (number or numeric string).
 */
export function cleanOptionalTimestamp(value: unknown): string | null {
  if (typeof value === 'number') {
    if (
      !Number.isSafeInteger(value) ||
      value <= 0 ||
      value > MAX_UNIX_SECONDS_FOR_DATE
    ) {
      return null;
    }
    const date = new Date(value * 1000);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 64 ||
    CONTROL_CHARS_RE.test(trimmed) ||
    LONE_SURROGATE_RE.test(trimmed)
  ) {
    return null;
  }
  if (SIGNED_INTEGER_RE.test(trimmed)) {
    if (trimmed.startsWith('-') || /^0+$/.test(trimmed)) {
      return null;
    }
    if (trimmed.length > 11) {
      return null;
    }
    const seconds = Number(trimmed);
    if (
      !Number.isSafeInteger(seconds) ||
      seconds <= 0 ||
      seconds > MAX_UNIX_SECONDS_FOR_DATE
    ) {
      return null;
    }
    const date = new Date(seconds * 1000);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return trimmed;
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

/**
 * Defensively validates and normalizes a non-PII `ProductAttestationSummary`
 * from either snake_case DB rows (`rate.product_attestations`) or camelCase
 * API JSON (`/api/v1/rate/origin-lookup`). Returns `null` on malformed records.
 */
export function normalizeProductAttestationSummary(
  raw: unknown,
  nowMs: number = Date.now()
): ProductAttestationSummary | null {
  if (!isPlainObject(raw)) return null;

  const attestationUid = normalizeHex32(
    readOwn(raw, 'attestationUid') ?? readOwn(raw, 'attestation_uid')
  );
  const rawChainId = readOwn(raw, 'chainId') ?? readOwn(raw, 'chain_id');
  const chainId =
    rawChainId === 7979 || rawChainId === '7979'
      ? 7979
      : rawChainId === 3939 || rawChainId === '3939'
        ? 3939
        : null;
  const schemaUid = normalizeHex32(
    readOwn(raw, 'schemaUid') ?? readOwn(raw, 'schema_uid')
  );
  const evidenceBundleHash = normalizeHex32(
    readOwn(raw, 'evidenceBundleHash') ?? readOwn(raw, 'evidence_bundle_hash')
  );
  const txHash = normalizeHex32(
    readOwn(raw, 'txHash') ?? readOwn(raw, 'tx_hash')
  );
  const verifierTier = parseSmallIntRange(
    readOwn(raw, 'verifierTier') ?? readOwn(raw, 'verifier_tier'),
    1,
    3
  ) as OriginVerifierTier | null;
  const activeCertCount = parseSmallIntRange(
    readOwn(raw, 'activeCertCount') ?? readOwn(raw, 'active_cert_count'),
    1,
    255
  );

  const rawStatus = readOwn(raw, 'status');
  const statusStr =
    typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (
    !attestationUid ||
    chainId === null ||
    !schemaUid ||
    !evidenceBundleHash ||
    !txHash ||
    verifierTier === null ||
    activeCertCount === null ||
    !ATTESTATION_STATUS_SET.has(statusStr)
  ) {
    return null;
  }

  const revokedAt = cleanOptionalTimestamp(
    readOwn(raw, 'revokedAt') ?? readOwn(raw, 'revoked_at')
  );
  const rawReason =
    readOwn(raw, 'revocationReason') ?? readOwn(raw, 'revocation_reason');
  const reasonStr =
    typeof rawReason === 'string' ? rawReason.trim().toLowerCase() : '';
  const revocationReason: ProductAttestationRevocationReason | null =
    REVOCATION_REASON_SET.has(reasonStr)
      ? (reasonStr as ProductAttestationRevocationReason)
      : null;

  const supersededByUid = normalizeHex32(
    readOwn(raw, 'supersededByUid') ?? readOwn(raw, 'superseded_by_uid')
  );
  const expiresAt = cleanOptionalTimestamp(
    readOwn(raw, 'expiresAt') ?? readOwn(raw, 'expires_at')
  );

  let status = statusStr as ProductAttestationStatus;
  if (status === 'active' && expiresAt !== null) {
    const expMs = Date.parse(expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      status = 'expired';
    }
  }

  return {
    attestationUid,
    chainId,
    schemaUid,
    evidenceBundleHash,
    txHash,
    verifierTier,
    activeCertCount,
    status,
    revokedAt,
    revocationReason,
    supersededByUid,
    expiresAt,
  };
}

// =============================================================================
// Shared UI Labels Contract (Server + Client safe)
// =============================================================================

export interface DosChainOriginVerifyLabels {
  readonly badgeActive: string;
  readonly badgeRevoked: string;
  readonly badgeSuperseded: string;
  readonly badgeExpired: string;
  readonly verifyBtn: string;
  readonly verifyAgainBtn: string;
  readonly zeroGasHint: string;
  readonly tier1: string;
  readonly tier2: string;
  readonly tier3: string;
  readonly drawerTitle: string;
  readonly drawerSubtitle: string;
  readonly closeBtn: string;
  readonly verifying: string;
  readonly resultVerifiedTitle: string;
  readonly resultVerifiedDesc: string;
  readonly resultRevokedTitle: string;
  readonly resultRevokedDesc: string;
  readonly resultSupersededTitle: string;
  readonly resultSupersededDesc: string;
  readonly resultExpiredTitle: string;
  readonly resultExpiredDesc: string;
  readonly resultMismatchTitle: string;
  readonly resultMismatchDesc: string;
  readonly resultUnavailableTitle: string;
  readonly resultUnavailableDesc: string;
  readonly resultRateLimitedTitle: string;
  readonly resultRateLimitedDesc: string;
  readonly fieldNetwork: string;
  readonly fieldUid: string;
  readonly fieldLocalSha256: string;
  readonly fieldOnChainHash: string;
  readonly fieldAttester: string;
  readonly fieldSchemaUid: string;
  readonly fieldGtin14: string;
  readonly fieldOriginCountry: string;
  readonly fieldCertCount: string;
  readonly fieldExpiresAt: string;
  readonly fieldRevokedAt: string;
  readonly fieldSupersededBy: string;
  readonly fieldFailureCode: string;
  readonly linkDosChain: string;
  readonly linkDoscanTx: string;
  readonly linkEvidenceJson: string;
  readonly honestyNote: string;
}

export const DOS_CHAIN_VERIFY_LABEL_SUFFIXES = [
  'BadgeActive',
  'BadgeRevoked',
  'BadgeSuperseded',
  'BadgeExpired',
  'VerifyBtn',
  'VerifyAgainBtn',
  'ZeroGasHint',
  'Tier1',
  'Tier2',
  'Tier3',
  'DrawerTitle',
  'DrawerSubtitle',
  'CloseBtn',
  'Verifying',
  'ResultVerifiedTitle',
  'ResultVerifiedDesc',
  'ResultRevokedTitle',
  'ResultRevokedDesc',
  'ResultSupersededTitle',
  'ResultSupersededDesc',
  'ResultExpiredTitle',
  'ResultExpiredDesc',
  'ResultMismatchTitle',
  'ResultMismatchDesc',
  'ResultUnavailableTitle',
  'ResultUnavailableDesc',
  'ResultRateLimitedTitle',
  'ResultRateLimitedDesc',
  'FieldNetwork',
  'FieldUid',
  'FieldLocalSha256',
  'FieldOnChainHash',
  'FieldAttester',
  'FieldSchemaUid',
  'FieldGtin14',
  'FieldOriginCountry',
  'FieldCertCount',
  'FieldExpiresAt',
  'FieldRevokedAt',
  'FieldSupersededBy',
  'FieldFailureCode',
  'LinkDosChain',
  'LinkDoscanTx',
  'LinkEvidenceJson',
  'HonestyNote',
] as const;

export function buildDosChainVerifyLabels(
  t: (key: string) => string,
  prefix: string
): DosChainOriginVerifyLabels {
  const k = (suffix: (typeof DOS_CHAIN_VERIFY_LABEL_SUFFIXES)[number]) =>
    t(`${prefix}${suffix}`);
  return {
    badgeActive: k('BadgeActive'),
    badgeRevoked: k('BadgeRevoked'),
    badgeSuperseded: k('BadgeSuperseded'),
    badgeExpired: k('BadgeExpired'),
    verifyBtn: k('VerifyBtn'),
    verifyAgainBtn: k('VerifyAgainBtn'),
    zeroGasHint: k('ZeroGasHint'),
    tier1: k('Tier1'),
    tier2: k('Tier2'),
    tier3: k('Tier3'),
    drawerTitle: k('DrawerTitle'),
    drawerSubtitle: k('DrawerSubtitle'),
    closeBtn: k('CloseBtn'),
    verifying: k('Verifying'),
    resultVerifiedTitle: k('ResultVerifiedTitle'),
    resultVerifiedDesc: k('ResultVerifiedDesc'),
    resultRevokedTitle: k('ResultRevokedTitle'),
    resultRevokedDesc: k('ResultRevokedDesc'),
    resultSupersededTitle: k('ResultSupersededTitle'),
    resultSupersededDesc: k('ResultSupersededDesc'),
    resultExpiredTitle: k('ResultExpiredTitle'),
    resultExpiredDesc: k('ResultExpiredDesc'),
    resultMismatchTitle: k('ResultMismatchTitle'),
    resultMismatchDesc: k('ResultMismatchDesc'),
    resultUnavailableTitle: k('ResultUnavailableTitle'),
    resultUnavailableDesc: k('ResultUnavailableDesc'),
    resultRateLimitedTitle: k('ResultRateLimitedTitle'),
    resultRateLimitedDesc: k('ResultRateLimitedDesc'),
    fieldNetwork: k('FieldNetwork'),
    fieldUid: k('FieldUid'),
    fieldLocalSha256: k('FieldLocalSha256'),
    fieldOnChainHash: k('FieldOnChainHash'),
    fieldAttester: k('FieldAttester'),
    fieldSchemaUid: k('FieldSchemaUid'),
    fieldGtin14: k('FieldGtin14'),
    fieldOriginCountry: k('FieldOriginCountry'),
    fieldCertCount: k('FieldCertCount'),
    fieldExpiresAt: k('FieldExpiresAt'),
    fieldRevokedAt: k('FieldRevokedAt'),
    fieldSupersededBy: k('FieldSupersededBy'),
    fieldFailureCode: k('FieldFailureCode'),
    linkDosChain: k('LinkDosChain'),
    linkDoscanTx: k('LinkDoscanTx'),
    linkEvidenceJson: k('LinkEvidenceJson'),
    honestyNote: k('HonestyNote'),
  };
}
