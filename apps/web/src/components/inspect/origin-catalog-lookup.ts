import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import {
  isSensitiveSerialOrImei,
  lookupGs1Prefix,
  sanitizeOriginInput,
  type Gs1PrefixInfo,
  type OriginVerificationResult,
} from '@/lib/origin-code-verify';
import {
  computeGtinMod10CheckDigit,
  type Gs1DigitalLinkResult,
} from '@/lib/origin-gs1-digital-link';
import type {
  ProductCertificationType,
  ProductCertificationVerificationStatus,
  ProductIdentifierType,
  ProductOriginProvenance,
  ProductOriginStatus,
} from '@/lib/product-origin-profile';
import {
  normalizeProductAttestationSummary,
  type ProductAttestationSummary,
} from '@/lib/product-origin-verify-meta';

const PURE_DIGITS_RE = /^[0-9]+$/;
const GTIN14_INPUT_RE = /^[0-9][0-9\s-]{13,27}$/;
const ISO2_COUNTRY_RE = /^[A-Z]{2}$/;
const MAX_CERTIFICATIONS_SHOWN = 12;
const MAX_CERTIFICATIONS_SCAN = 128;
const MAX_CONFLICTING_COUNTRIES = 10;
const MAX_CONFLICTING_COUNTRIES_SCAN = 128;

export const MAX_ORIGIN_LOOKUP_RESPONSE_BYTES = 256 * 1024;
export const ORIGIN_LOOKUP_REQUEST_TIMEOUT_MS = 10_000;
const MAX_ORIGIN_LOOKUP_TIMEOUT_MS = 60_000;
const MAX_CONTENT_TYPE_LENGTH = 512;
const MAX_CONTENT_LENGTH_HEADER_LENGTH = 64;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ALLOWED_RESPONSE_TYPES: ReadonlySet<string> = new Set([
  'basic',
  'cors',
  'default',
]);
const ABORTED_RACE = Symbol('origin_lookup_aborted_race');

function noop(): void {}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function isSignalAbortedSafe(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

function abortControllerBestEffort(
  controller: AbortController | null | undefined
): void {
  if (!controller) return;
  try {
    controller.abort();
  } catch {
    // Ignore abort errors on custom or already-aborted controllers.
  }
}

function resolveOriginLookupTimeoutMs(rawTimeoutMs?: number): number {
  if (
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs >= 1
  ) {
    return Math.min(Math.floor(rawTimeoutMs), MAX_ORIGIN_LOOKUP_TIMEOUT_MS);
  }
  return ORIGIN_LOOKUP_REQUEST_TIMEOUT_MS;
}

function resolveOriginLookupMaxBytes(rawMaxBytes?: number): number {
  if (
    typeof rawMaxBytes === 'number' &&
    Number.isFinite(rawMaxBytes) &&
    rawMaxBytes >= 1
  ) {
    return Math.min(Math.floor(rawMaxBytes), MAX_ORIGIN_LOOKUP_RESPONSE_BYTES);
  }
  return MAX_ORIGIN_LOOKUP_RESPONSE_BYTES;
}

async function raceWithAbortSignal<T>(
  work: () => Promise<T>,
  signal?: AbortSignal
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (isSignalAbortedSafe(signal)) {
    return { aborted: true };
  }

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_RACE> | null = signal
    ? new Promise<typeof ABORTED_RACE>((resolve) => {
        if (isSignalAbortedSafe(signal)) {
          resolve(ABORTED_RACE);
          return;
        }
        onAbort = () => {
          resolve(ABORTED_RACE);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          // Ignore non-standard AbortSignal implementations.
        }
      })
    : null;

  try {
    const workPromise = Promise.resolve(work());
    if (abortPromise) {
      workPromise.then(noop, noop);
      const raced = await Promise.race([workPromise, abortPromise]);
      if (raced === ABORTED_RACE || isSignalAbortedSafe(signal)) {
        return { aborted: true };
      }
      return { aborted: false, value: raced };
    }
    const value = await workPromise;
    if (isSignalAbortedSafe(signal)) {
      return { aborted: true };
    }
    return { aborted: false, value };
  } finally {
    if (signal && onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore non-standard AbortSignal implementations.
      }
    }
  }
}

interface ResponseMetaSnapshot {
  readonly ok: boolean;
  readonly status: number;
  readonly type: string | undefined;
}

function snapshotResponseMeta(
  response: Response | null | undefined
): ResponseMetaSnapshot | null {
  if (
    response === null ||
    response === undefined ||
    typeof response !== 'object'
  ) {
    return null;
  }
  let ok: unknown;
  let status: unknown;
  let type: unknown;
  try {
    ok = response.ok;
    status = response.status;
    type = response.type;
  } catch {
    return null;
  }
  if (
    typeof ok !== 'boolean' ||
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  ) {
    return null;
  }
  if (type !== undefined && typeof type !== 'string') {
    return null;
  }
  return { ok, status, type };
}

function isJsonContentType(
  response: Pick<Response, 'headers'> | null | undefined
): boolean {
  if (
    response === null ||
    response === undefined ||
    typeof response !== 'object'
  ) {
    return false;
  }
  let raw: unknown;
  try {
    const headers = response.headers;
    if (
      headers === null ||
      headers === undefined ||
      typeof headers.get !== 'function'
    ) {
      return false;
    }
    raw = headers.get('content-type');
  } catch {
    return false;
  }
  if (typeof raw !== 'string') {
    return false;
  }
  if (
    raw.length === 0 ||
    raw.length > MAX_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return JSON_MEDIA_TYPE_RE.test(mediaType);
}

function isBoundedContentLengthAllowed(
  response: Response,
  maxBytes: number
): boolean {
  let raw: unknown;
  try {
    const headers = response.headers;
    if (headers === null || headers === undefined) return true;
    if (typeof headers.get !== 'function') return false;
    raw = headers.get('content-length');
  } catch {
    return false;
  }
  if (raw === null || raw === undefined) return true;
  if (typeof raw !== 'string') return false;
  if (
    raw.length > MAX_CONTENT_LENGTH_HEADER_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

function readBoundedOwnArrayElements(
  raw: unknown,
  maxScan: number
): readonly unknown[] {
  if (!safeIsArray(raw)) return [];
  let len: number;
  try {
    const rawLen = raw.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return [];
    }
    len = Math.min(rawLen, maxScan);
  } catch {
    return [];
  }
  const items: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    try {
      if (!Object.hasOwn(raw, String(i))) continue;
      items.push(raw[i]);
    } catch {
      continue;
    }
  }
  return items;
}

const ALLOWED_ORIGIN_STATUSES: ReadonlySet<string> =
  new Set<ProductOriginStatus>(['resolved', 'conflicted', 'unknown']);

const ALLOWED_IDENTIFIER_TYPES: ReadonlySet<string> =
  new Set<ProductIdentifierType>([
    'ean13',
    'ean8',
    'upc_a',
    'gtin14',
    'jan',
    'brand_mpn',
    'sku',
    'market_code',
  ]);

const ALLOWED_PROVENANCES: ReadonlySet<string> =
  new Set<ProductOriginProvenance>([
    'brand_official',
    'authorized_distributor',
    'regulatory_registry',
    'open_catalog',
    'community_verified',
  ]);

const ALLOWED_CERT_TYPES: ReadonlySet<string> =
  new Set<ProductCertificationType>([
    'vn_attp_dksp',
    'vn_attp_self_decl',
    'vn_cbmp',
    'vn_cr_ict',
    'vn_energy_label',
    'vn_medical_device',
    'vn_import_permit',
    'co_cq',
    'gmp_haccp_iso',
    'other',
  ]);

const ALLOWED_CERT_STATUSES: ReadonlySet<string> =
  new Set<ProductCertificationVerificationStatus>([
    'format_valid',
    'authority_matched',
    'brand_attested',
    'expired',
    'revoked',
  ]);

export interface StandaloneGtin14Info {
  readonly normalizedCode: string;
  readonly formattedCode: string;
  readonly validChecksum: true;
  readonly actualCheckDigit: number;
  readonly expectedCheckDigit: number;
  readonly gs1Prefix: Gs1PrefixInfo | null;
}

export interface OriginCatalogCertBadge {
  readonly id: string;
  readonly certType: ProductCertificationType;
  readonly certNumber: string;
  readonly issuingAuthority: string;
  readonly holderName: string | null;
  readonly expiresAt: string | null;
  readonly vietnameseSubLabelRequired: boolean;
  readonly officialLookupUrl: string | null;
  readonly verificationStatus: ProductCertificationVerificationStatus;
}

export interface OriginCatalogIdentifierSummary {
  readonly identifierType: ProductIdentifierType;
  readonly identifierValue: string;
  readonly marketCode: string | null;
  readonly gs1PrefixCountry: string | null;
  readonly countryOfOrigin: string | null;
  readonly authorizedDistributor: string | null;
  readonly provenance: ProductOriginProvenance;
  readonly sourceUrl: string | null;
}

export interface OriginCatalogOriginProfileSummary {
  readonly countryOfOrigin: string | null;
  readonly originStatus: ProductOriginStatus;
  readonly conflictingCountries: readonly string[];
  readonly provenance: ProductOriginProvenance;
  readonly sourceListingCount: number;
  readonly sourceUrl: string | null;
}

export type CatalogDisplayOrigin =
  | {
      readonly status: 'resolved';
      readonly countryOfOrigin: string;
      readonly provenance: ProductOriginProvenance;
      readonly source: 'identifier' | 'origin_profile';
      readonly sourceUrl?: string | null;
      readonly sourceListingCount?: number | null;
      readonly conflictingCountries: readonly [];
    }
  | {
      readonly status: 'conflicted';
      readonly countryOfOrigin: null;
      readonly provenance: ProductOriginProvenance;
      readonly source: 'origin_profile';
      readonly sourceUrl?: string | null;
      readonly sourceListingCount?: number;
      readonly conflictingCountries: readonly string[];
    };

const PROVENANCE_PRIORITY: Readonly<Record<ProductOriginProvenance, number>> = {
  brand_official: 5,
  regulatory_registry: 4,
  authorized_distributor: 3,
  community_verified: 2,
  open_catalog: 1,
};

const AUTHORITATIVE_IDENTIFIER_PROVENANCES: ReadonlySet<ProductOriginProvenance> =
  new Set(['brand_official', 'regulatory_registry']);

/**
 * Resolves the canonical manufacturing origin to display on `/inspect`
 * matching the PDP `resolveCanonicalDisplayOrigin` precedence (DOS/Rate#4419,
 * #4428, #4714):
 * 1. Authoritative identifier (`brand_official` or `regulatory_registry`) with
 *    a non-empty `countryOfOrigin`.
 * 2. Standalone `originProfile` when its provenance is at least as trustworthy
 *    as the identifier's provenance (or when the identifier has no country),
 *    failing closed when `originStatus === 'conflicted'`.
 * 3. Fallback to the identifier's `countryOfOrigin` when `originProfile` is
 *    absent, `unknown`, or lower trust.
 */
export function resolveCatalogDisplayOrigin(
  matchedIdentifier: OriginCatalogIdentifierSummary | null,
  originProfile: OriginCatalogOriginProfileSummary | null | undefined
): CatalogDisplayOrigin | null {
  const identifierCountry = matchedIdentifier?.countryOfOrigin
    ? matchedIdentifier.countryOfOrigin.trim() || null
    : null;

  if (
    matchedIdentifier &&
    identifierCountry &&
    AUTHORITATIVE_IDENTIFIER_PROVENANCES.has(matchedIdentifier.provenance)
  ) {
    return {
      status: 'resolved',
      countryOfOrigin: identifierCountry,
      provenance: matchedIdentifier.provenance,
      source: 'identifier',
      sourceUrl: matchedIdentifier.sourceUrl,
      sourceListingCount: null,
      conflictingCountries: [],
    };
  }

  if (
    originProfile &&
    (!matchedIdentifier ||
      !identifierCountry ||
      PROVENANCE_PRIORITY[originProfile.provenance] >=
        PROVENANCE_PRIORITY[matchedIdentifier.provenance])
  ) {
    if (
      originProfile.originStatus === 'resolved' &&
      originProfile.countryOfOrigin
    ) {
      return {
        status: 'resolved',
        countryOfOrigin: originProfile.countryOfOrigin,
        provenance: originProfile.provenance,
        source: 'origin_profile',
        sourceUrl: originProfile.sourceUrl,
        sourceListingCount: originProfile.sourceListingCount,
        conflictingCountries: [],
      };
    }
    if (originProfile.originStatus === 'conflicted') {
      return {
        status: 'conflicted',
        countryOfOrigin: null,
        provenance: originProfile.provenance,
        source: 'origin_profile',
        sourceUrl: originProfile.sourceUrl,
        sourceListingCount: originProfile.sourceListingCount,
        conflictingCountries: originProfile.conflictingCountries,
      };
    }
  }

  if (matchedIdentifier && identifierCountry) {
    return {
      status: 'resolved',
      countryOfOrigin: identifierCountry,
      provenance: matchedIdentifier.provenance,
      source: 'identifier',
      sourceUrl: matchedIdentifier.sourceUrl,
      sourceListingCount: null,
      conflictingCountries: [],
    };
  }

  return null;
}

export interface OriginCatalogMatchData {
  readonly masterProductId: string;
  readonly slug: string;
  readonly name: string;
  readonly brand: string | null;
  readonly categorySlug: string | null;
  readonly href: string;
  readonly thumbnailUrl: string | null;
  readonly userRating5: number | null;
  readonly expertRating5: number | null;
  readonly totalReviews: number;
  readonly minPriceVnd: number | null;
  readonly merchantCount: number | null;
  readonly matchedIdentifier: OriginCatalogIdentifierSummary | null;
  readonly certifications: readonly OriginCatalogCertBadge[];
  readonly attestation?: ProductAttestationSummary | null;
  readonly originProfile?: OriginCatalogOriginProfileSummary | null;
  readonly displayOrigin?: CatalogDisplayOrigin | null;
}

export type OriginCatalogLookupOutcome =
  | { readonly status: 'idle' }
  | { readonly status: 'loading'; readonly gtin: string }
  | {
      readonly status: 'matched';
      readonly gtin: string;
      readonly match: OriginCatalogMatchData;
    }
  | {
      readonly status: 'unmatched';
      readonly gtin: string;
      readonly schemaReady: boolean;
    }
  | { readonly status: 'rate_limited'; readonly gtin: string }
  | { readonly status: 'error'; readonly gtin: string };

function sanitizeShortText(value: unknown, maxLen = 240): string | null {
  if (typeof value !== 'string') return null;
  const limit =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.min(Math.floor(maxLen), 4_096)
      : 240;
  const bounded = sliceUtf16Safe(value, Math.max(limit * 4, 4_096));
  const clean = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, ' ')
    .trim();
  if (!clean) return null;
  const sliced =
    clean.length > limit ? sliceUtf16Safe(clean, limit).trim() : clean;
  return sliced || null;
}

function isValidCatalogGtinDigits(digits: string): boolean {
  if (!PURE_DIGITS_RE.test(digits)) return false;
  const len = digits.length;
  if (len !== 8 && len !== 12 && len !== 13 && len !== 14) {
    return false;
  }
  if (isSensitiveSerialOrImei(digits)) return false;
  const expected = computeGtinMod10CheckDigit(digits.slice(0, -1));
  if (expected === null) return false;
  return digits.charCodeAt(len - 1) - 48 === expected;
}

function formatGtin14Digits(digits: string): string {
  return `${digits.slice(0, 1)} ${digits.slice(1, 4)} ${digits.slice(4, 8)} ${digits.slice(8, 13)} ${digits.slice(13)}`;
}

/**
 * Recognizes a direct 14-digit GTIN-14 barcode (e.g. ITF-14 outer carton)
 * strictly when it contains only digits/separators and passes GS1 Mod-10
 * validation. Rejects IMEIs (15 digits), IMEISVs (16 digits), and serials.
 */
export function parseStandaloneGtin14(
  rawInput: string
): StandaloneGtin14Info | null {
  const clean = sanitizeOriginInput(rawInput);
  if (!clean || !GTIN14_INPUT_RE.test(clean)) return null;
  const digits = clean.replace(/[\s-]+/g, '');
  if (digits.length !== 14 || !PURE_DIGITS_RE.test(digits)) return null;

  const expectedCheckDigit = computeGtinMod10CheckDigit(digits.slice(0, 13));
  if (expectedCheckDigit === null) return null;
  const actualCheckDigit = digits.charCodeAt(13) - 48;
  if (actualCheckDigit !== expectedCheckDigit) return null;

  return {
    normalizedCode: digits,
    formattedCode: formatGtin14Digits(digits),
    validChecksum: true,
    actualCheckDigit,
    expectedCheckDigit,
    gs1Prefix: lookupGs1Prefix(digits.slice(1)),
  };
}

/**
 * Hard privacy gate for `/api/v1/rate/origin-lookup`:
 * Returns ONLY a validated, digits-only retail GTIN (EAN-8, UPC-A, EAN-13,
 * GTIN-14, or the AI 01 GTIN extracted from a GS1 Digital Link QR).
 *
 * Strictly returns `null` for IMEI, IMEISV, standalone serial numbers,
 * arbitrary QR URLs, plain-text QRs, and barcodes with invalid checksums.
 * Never includes AI 21 serials or query tokens.
 */
export function extractCatalogLookupGtin(
  verification: OriginVerificationResult | null,
  gs1DigitalLink: Gs1DigitalLinkResult | null
): string | null {
  if (!verification) return null;

  if (
    verification.kind === 'ean8' ||
    verification.kind === 'upca' ||
    verification.kind === 'ean13'
  ) {
    if (!verification.validChecksum) return null;
    const digits = verification.normalizedCode;
    return isValidCatalogGtinDigits(digits) ? digits : null;
  }

  if (verification.kind === 'qr_url') {
    if (!gs1DigitalLink || !gs1DigitalLink.gtin.validChecksum) return null;
    // Use strictly the AI 01 GTIN digits; AI 21 serials and query strings are never included.
    const digits = gs1DigitalLink.gtin.normalizedCode;
    return isValidCatalogGtinDigits(digits) ? digits : null;
  }

  if (
    verification.kind === 'qr_text' &&
    verification.subtype === 'plain_text'
  ) {
    const gtin14 = parseStandaloneGtin14(verification.rawInput);
    if (!gtin14) return null;
    return isValidCatalogGtinDigits(gtin14.normalizedCode)
      ? gtin14.normalizedCode
      : null;
  }

  // Strictly block `imei` and any other non-catalog input kind.
  return null;
}

/**
 * Builds the canonical read-only `/api/v1/rate/origin-lookup` URL after
 * re-verifying the GTIN digits (defense in depth against privacy leaks).
 */
export function buildOriginLookupApiUrl(gtin: string): string | null {
  if (!isValidCatalogGtinDigits(gtin)) return null;
  return `/api/v1/rate/origin-lookup?code=${encodeURIComponent(gtin)}`;
}

export function sanitizeOriginLookupHref(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    HAS_CONTROL_CHAR_RE.test(raw)
  ) {
    return null;
  }
  const clean = raw.trim();
  if (!clean || clean.length > 500) return null;
  if (
    !clean.startsWith('/') ||
    clean.startsWith('//') ||
    clean.includes('\\')
  ) {
    return null;
  }
  if (/\s/.test(clean)) return null;
  return clean;
}

export function sanitizeOriginLookupExternalUrl(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    HAS_CONTROL_CHAR_RE.test(raw)
  ) {
    return null;
  }
  const clean = raw.trim();
  if (!clean || clean.length > 1000) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeOriginLookupImageUrl(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    HAS_CONTROL_CHAR_RE.test(raw)
  ) {
    return null;
  }
  const clean = raw.trim();
  if (!clean || clean.length > 1000) return null;
  if (
    clean.startsWith('/') &&
    !clean.startsWith('//') &&
    !clean.includes('\\') &&
    !/\s/.test(clean)
  ) {
    return clean;
  }
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseSafeRating5(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.min(5, value);
}

function parseSafePositiveInt(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : null;
}

function parseMatchedIdentifier(
  raw: unknown
): OriginCatalogIdentifierSummary | null {
  if (!isSafePlainRecord(raw)) return null;
  const rawType = sanitizeShortText(readSafeOwnProp(raw, 'identifierType'), 32);
  const identifierValue = sanitizeShortText(
    readSafeOwnProp(raw, 'identifierValue'),
    128
  );
  if (!rawType || !ALLOWED_IDENTIFIER_TYPES.has(rawType) || !identifierValue) {
    return null;
  }
  const rawProv =
    sanitizeShortText(readSafeOwnProp(raw, 'provenance'), 32) ?? 'open_catalog';
  const provenance: ProductOriginProvenance = ALLOWED_PROVENANCES.has(rawProv)
    ? (rawProv as ProductOriginProvenance)
    : 'open_catalog';

  return {
    identifierType: rawType as ProductIdentifierType,
    identifierValue,
    marketCode: sanitizeShortText(readSafeOwnProp(raw, 'marketCode'), 32),
    gs1PrefixCountry: sanitizeShortText(
      readSafeOwnProp(raw, 'gs1PrefixCountry'),
      64
    ),
    countryOfOrigin: sanitizeShortText(
      readSafeOwnProp(raw, 'countryOfOrigin'),
      64
    ),
    authorizedDistributor: sanitizeShortText(
      readSafeOwnProp(raw, 'authorizedDistributor'),
      200
    ),
    provenance,
    sourceUrl: sanitizeOriginLookupExternalUrl(
      readSafeOwnProp(raw, 'sourceUrl')
    ),
  };
}

function parseStrictIso2(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    HAS_CONTROL_CHAR_RE.test(value)
  ) {
    return null;
  }
  const trimmed = value.trim();
  return ISO2_COUNTRY_RE.test(trimmed) ? trimmed : null;
}

function parseConflictingCountries(raw: unknown): string[] {
  const seen = new Set<string>();
  const conflictingCountries: string[] = [];
  const entries = readBoundedOwnArrayElements(
    raw,
    MAX_CONFLICTING_COUNTRIES_SCAN
  );
  for (const item of entries) {
    if (conflictingCountries.length >= MAX_CONFLICTING_COUNTRIES) break;
    const code = parseStrictIso2(item);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    conflictingCountries.push(code);
  }
  conflictingCountries.sort();
  return conflictingCountries;
}

function parseOriginProfile(
  raw: unknown
): OriginCatalogOriginProfileSummary | null {
  if (!isSafePlainRecord(raw)) return null;
  const rawStatus = sanitizeShortText(readSafeOwnProp(raw, 'originStatus'), 32);
  if (!rawStatus || !ALLOWED_ORIGIN_STATUSES.has(rawStatus)) return null;
  const originStatus = rawStatus as ProductOriginStatus;

  const rawProv =
    sanitizeShortText(readSafeOwnProp(raw, 'provenance'), 32) ?? 'open_catalog';
  const provenance: ProductOriginProvenance = ALLOWED_PROVENANCES.has(rawProv)
    ? (rawProv as ProductOriginProvenance)
    : 'open_catalog';

  const sourceUrl = sanitizeOriginLookupExternalUrl(
    readSafeOwnProp(raw, 'sourceUrl')
  );
  const rawCount = readSafeOwnProp(raw, 'sourceListingCount');
  const sourceListingCount =
    typeof rawCount === 'number' &&
    Number.isSafeInteger(rawCount) &&
    rawCount > 0 &&
    rawCount <= 1_000_000
      ? rawCount
      : 0;

  if (originStatus === 'resolved') {
    const countryOfOrigin = parseStrictIso2(
      readSafeOwnProp(raw, 'countryOfOrigin')
    );
    if (!countryOfOrigin) return null;
    return {
      countryOfOrigin,
      originStatus: 'resolved',
      conflictingCountries: [],
      provenance,
      sourceListingCount,
      sourceUrl,
    };
  }

  if (originStatus === 'conflicted') {
    return {
      countryOfOrigin: null,
      originStatus: 'conflicted',
      conflictingCountries: parseConflictingCountries(
        readSafeOwnProp(raw, 'conflictingCountries')
      ),
      provenance,
      sourceListingCount,
      sourceUrl,
    };
  }

  return {
    countryOfOrigin: null,
    originStatus: 'unknown',
    conflictingCountries: [],
    provenance,
    sourceListingCount,
    sourceUrl,
  };
}

function parseDisplayOrigin(raw: unknown): CatalogDisplayOrigin | null {
  if (!isSafePlainRecord(raw)) return null;
  const rawStatus = sanitizeShortText(readSafeOwnProp(raw, 'status'), 32);
  if (rawStatus !== 'resolved' && rawStatus !== 'conflicted') return null;

  const rawProv =
    sanitizeShortText(readSafeOwnProp(raw, 'provenance'), 32) ?? 'open_catalog';
  const provenance: ProductOriginProvenance = ALLOWED_PROVENANCES.has(rawProv)
    ? (rawProv as ProductOriginProvenance)
    : 'open_catalog';

  const rawSource = sanitizeShortText(readSafeOwnProp(raw, 'source'), 32);
  const sourceUrl = sanitizeOriginLookupExternalUrl(
    readSafeOwnProp(raw, 'sourceUrl')
  );
  const rawCount = readSafeOwnProp(raw, 'sourceListingCount');
  const validListingCount =
    typeof rawCount === 'number' &&
    Number.isSafeInteger(rawCount) &&
    rawCount >= 0 &&
    rawCount <= 1_000_000
      ? rawCount
      : null;

  if (rawStatus === 'resolved') {
    if (rawSource !== 'identifier' && rawSource !== 'origin_profile') {
      return null;
    }
    const rawCountry = readSafeOwnProp(raw, 'countryOfOrigin');
    const countryOfOrigin =
      rawSource === 'origin_profile'
        ? parseStrictIso2(rawCountry)
        : sanitizeShortText(rawCountry, 64);
    if (!countryOfOrigin) return null;
    return {
      status: 'resolved',
      countryOfOrigin,
      provenance,
      source: rawSource,
      sourceUrl,
      sourceListingCount:
        rawSource === 'origin_profile' ? (validListingCount ?? 0) : null,
      conflictingCountries: [],
    };
  }

  if (rawSource !== 'origin_profile') return null;

  return {
    status: 'conflicted',
    countryOfOrigin: null,
    provenance,
    source: 'origin_profile',
    sourceUrl,
    sourceListingCount: validListingCount ?? 0,
    conflictingCountries: parseConflictingCountries(
      readSafeOwnProp(raw, 'conflictingCountries')
    ),
  };
}

function parseCertificationBadges(raw: unknown): OriginCatalogCertBadge[] {
  const entries = readBoundedOwnArrayElements(raw, MAX_CERTIFICATIONS_SCAN);
  if (entries.length === 0) return [];
  const out: OriginCatalogCertBadge[] = [];
  const seenIds = new Set<string>();

  for (const item of entries) {
    if (out.length >= MAX_CERTIFICATIONS_SHOWN) break;
    if (!isSafePlainRecord(item)) continue;
    const id = sanitizeShortText(readSafeOwnProp(item, 'id'), 64);
    const certNumber = sanitizeShortText(
      readSafeOwnProp(item, 'certNumber'),
      128
    );
    const issuingAuthority = sanitizeShortText(
      readSafeOwnProp(item, 'issuingAuthority'),
      200
    );
    if (!id || !certNumber || !issuingAuthority || seenIds.has(id)) continue;

    const rawType =
      sanitizeShortText(readSafeOwnProp(item, 'certType'), 32) ?? 'other';
    const certType: ProductCertificationType = ALLOWED_CERT_TYPES.has(rawType)
      ? (rawType as ProductCertificationType)
      : 'other';

    const rawStatus =
      sanitizeShortText(readSafeOwnProp(item, 'verificationStatus'), 32) ??
      'format_valid';
    const verificationStatus: ProductCertificationVerificationStatus =
      ALLOWED_CERT_STATUSES.has(rawStatus)
        ? (rawStatus as ProductCertificationVerificationStatus)
        : 'format_valid';

    seenIds.add(id);
    out.push({
      id,
      certType,
      certNumber,
      issuingAuthority,
      holderName: sanitizeShortText(readSafeOwnProp(item, 'holderName'), 200),
      expiresAt: sanitizeShortText(readSafeOwnProp(item, 'expiresAt'), 32),
      vietnameseSubLabelRequired:
        readSafeOwnProp(item, 'vietnameseSubLabelRequired') === true,
      officialLookupUrl: sanitizeOriginLookupExternalUrl(
        readSafeOwnProp(item, 'officialLookupUrl')
      ),
      verificationStatus,
    });
  }

  return out;
}

function parseAttestationSummary(
  raw: unknown
): ProductAttestationSummary | null {
  if (!isSafePlainRecord(raw)) return null;
  try {
    return normalizeProductAttestationSummary(raw);
  } catch {
    return null;
  }
}

/**
 * Defensively parses the JSON body returned by `GET /api/v1/rate/origin-lookup`.
 */
export function parseOriginLookupPayload(
  gtin: string,
  payload: unknown
): OriginCatalogLookupOutcome {
  if (!isSafePlainRecord(payload)) {
    return { status: 'error', gtin };
  }
  if (readSafeOwnProp(payload, 'ok') !== true) {
    return { status: 'error', gtin };
  }

  const rawData = readSafeOwnProp(payload, 'data');
  if (!isSafePlainRecord(rawData)) {
    return { status: 'error', gtin };
  }

  const rawMatched = readSafeOwnProp(rawData, 'matched');
  if (typeof rawMatched !== 'boolean') {
    return { status: 'error', gtin };
  }

  if (rawMatched === false) {
    return {
      status: 'unmatched',
      gtin,
      schemaReady: readSafeOwnProp(rawData, 'schemaReady') === true,
    };
  }

  const rawMatch = readSafeOwnProp(rawData, 'match');
  if (!isSafePlainRecord(rawMatch)) {
    return { status: 'error', gtin };
  }

  const masterProductId = sanitizeShortText(
    readSafeOwnProp(rawMatch, 'masterProductId'),
    64
  );
  const slug = sanitizeShortText(readSafeOwnProp(rawMatch, 'slug'), 200);
  const name = sanitizeShortText(readSafeOwnProp(rawMatch, 'name'), 240);
  const href = sanitizeOriginLookupHref(readSafeOwnProp(rawMatch, 'href'));
  if (!masterProductId || !slug || !name || !href) {
    return { status: 'error', gtin };
  }

  const rawTotalReviewsProp = readSafeOwnProp(rawMatch, 'totalReviews');
  const rawTotalReviews =
    typeof rawTotalReviewsProp === 'number' &&
    Number.isFinite(rawTotalReviewsProp) &&
    rawTotalReviewsProp > 0 &&
    rawTotalReviewsProp <= Number.MAX_SAFE_INTEGER
      ? Math.trunc(rawTotalReviewsProp)
      : 0;

  return {
    status: 'matched',
    gtin,
    match: {
      masterProductId,
      slug,
      name,
      brand: sanitizeShortText(readSafeOwnProp(rawMatch, 'brand'), 120),
      categorySlug: sanitizeShortText(
        readSafeOwnProp(rawMatch, 'categorySlug'),
        64
      ),
      href,
      thumbnailUrl: sanitizeOriginLookupImageUrl(
        readSafeOwnProp(rawMatch, 'thumbnailUrl') ??
          readSafeOwnProp(rawMatch, 'thumbnail_url')
      ),
      userRating5: parseSafeRating5(readSafeOwnProp(rawMatch, 'userRating5')),
      expertRating5: parseSafeRating5(
        readSafeOwnProp(rawMatch, 'expertRating5')
      ),
      totalReviews: rawTotalReviews,
      minPriceVnd: parseSafePositiveInt(
        readSafeOwnProp(rawMatch, 'minPriceVnd')
      ),
      merchantCount: parseSafePositiveInt(
        readSafeOwnProp(rawMatch, 'merchantCount') ??
          readSafeOwnProp(rawMatch, 'merchant_count')
      ),
      matchedIdentifier: parseMatchedIdentifier(
        readSafeOwnProp(rawMatch, 'matchedIdentifier')
      ),
      certifications: parseCertificationBadges(
        readSafeOwnProp(rawMatch, 'certifications')
      ),
      attestation: parseAttestationSummary(
        readSafeOwnProp(rawMatch, 'attestation')
      ),
      originProfile: parseOriginProfile(
        readSafeOwnProp(rawMatch, 'originProfile')
      ),
      displayOrigin: parseDisplayOrigin(
        readSafeOwnProp(rawMatch, 'displayOrigin')
      ),
    },
  };
}

/**
 * Fetches `GET /api/v1/rate/origin-lookup?code=<gtin>` with bounded JSON
 * reading, per-request timeout, AbortController cancellation, and fail-closed
 * status/Content-Type/payload handling. Returns `null` ONLY on caller-initiated
 * `options.signal` abort so callers skip state updates on stale requests.
 */
export async function fetchOriginCatalogLookup(
  gtin: string,
  options?: {
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly maxBytes?: number;
  }
): Promise<OriginCatalogLookupOutcome | null> {
  const apiUrl = buildOriginLookupApiUrl(gtin);
  if (!apiUrl) {
    return { status: 'idle' };
  }

  const callerSignal = options?.signal;
  if (isSignalAbortedSafe(callerSignal)) return null;

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { status: 'error', gtin };
  }

  const timeoutMs = resolveOriginLookupTimeoutMs(options?.timeoutMs);
  const maxBytes = resolveOriginLookupMaxBytes(options?.maxBytes);

  const requestController = new AbortController();
  let callerAborted = false;
  let timedOut = false;
  let receivedResponse: Response | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const onCallerAbort = () => {
    callerAborted = true;
    abortControllerBestEffort(requestController);
  };

  if (callerSignal) {
    try {
      if (callerSignal.aborted) {
        return null;
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      if (callerSignal.aborted) {
        callerAborted = true;
        try {
          callerSignal.removeEventListener('abort', onCallerAbort);
        } catch {
          // Ignore non-standard AbortSignal cleanup errors.
        }
        return null;
      }
    } catch {
      if (isSignalAbortedSafe(callerSignal)) {
        return null;
      }
    }
  }

  try {
    timeoutId = setTimeout(() => {
      timedOut = true;
      abortControllerBestEffort(requestController);
    }, timeoutMs);

    const fetchPromise = Promise.resolve().then(() =>
      fetchFn(apiUrl, {
        redirect: 'error',
        signal: requestController.signal,
      })
    );
    fetchPromise.then(noop, noop);

    const racedFetch = await raceWithAbortSignal(
      () => fetchPromise,
      requestController.signal
    );
    if (racedFetch.aborted) {
      fetchPromise.then((lateRes) => {
        cancelUnreadResponseBody(lateRes);
      }, noop);
      if (callerAborted || isSignalAbortedSafe(callerSignal)) {
        return null;
      }
      return { status: 'error', gtin };
    }

    const res = racedFetch.value;
    receivedResponse = res;

    if (callerAborted || isSignalAbortedSafe(callerSignal)) {
      cancelUnreadResponseBody(res);
      return null;
    }

    if (timedOut || isSignalAbortedSafe(requestController.signal)) {
      cancelUnreadResponseBody(res);
      return { status: 'error', gtin };
    }

    const meta = snapshotResponseMeta(res);
    if (!meta) {
      cancelUnreadResponseBody(res);
      return { status: 'error', gtin };
    }

    if (meta.type !== undefined && !ALLOWED_RESPONSE_TYPES.has(meta.type)) {
      cancelUnreadResponseBody(res);
      return { status: 'error', gtin };
    }

    if (meta.ok && (meta.status < 200 || meta.status > 299)) {
      cancelUnreadResponseBody(res);
      return { status: 'error', gtin };
    }

    if (meta.status === 429) {
      cancelUnreadResponseBody(res);
      return { status: 'rate_limited', gtin };
    }

    if (!meta.ok || (meta.status !== 200 && meta.status !== 206)) {
      cancelUnreadResponseBody(res);
      return { status: 'error', gtin };
    }

    if (!isJsonContentType(res)) {
      cancelUnreadResponseBody(res);
      return { status: 'error', gtin };
    }

    if (!isBoundedContentLengthAllowed(res, maxBytes)) {
      cancelUnreadResponseBody(res);
      return { status: 'error', gtin };
    }

    const bounded = await readBoundedJsonResponse(
      res,
      maxBytes,
      requestController.signal
    );

    if (callerAborted || isSignalAbortedSafe(callerSignal)) {
      cancelUnreadResponseBody(res);
      return null;
    }

    if (!bounded.ok) {
      cancelUnreadResponseBody(res);
      return { status: 'error', gtin };
    }

    return parseOriginLookupPayload(gtin, bounded.value);
  } catch {
    if (receivedResponse) {
      cancelUnreadResponseBody(receivedResponse);
    }
    if (callerAborted || isSignalAbortedSafe(callerSignal)) {
      return null;
    }
    return { status: 'error', gtin };
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
    if (callerSignal) {
      try {
        callerSignal.removeEventListener('abort', onCallerAbort);
      } catch {
        // Ignore non-standard AbortSignal cleanup errors.
      }
    }
  }
}
