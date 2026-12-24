import { cancelUnreadResponseBody } from '@/lib/fetch-response';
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
} from '@/lib/product-origin-verify-client';

const PURE_DIGITS_RE = /^[0-9]+$/;
const GTIN14_INPUT_RE = /^[0-9][0-9\s-]{13,27}$/;
const ISO2_COUNTRY_RE = /^[A-Z]{2}$/;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const MAX_CERTIFICATIONS_SHOWN = 12;
const MAX_CONFLICTING_COUNTRIES = 10;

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
  const clean = value.replace(CONTROL_CHARS_RE, ' ').trim();
  if (!clean) return null;
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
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
  const clean = sanitizeShortText(raw, 500);
  if (!clean) return null;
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
  const clean = sanitizeShortText(raw, 1000);
  if (!clean) return null;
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
  const clean = sanitizeShortText(raw, 1000);
  if (!clean) return null;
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
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.round(value);
}

function parseMatchedIdentifier(
  raw: unknown
): OriginCatalogIdentifierSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawType = sanitizeShortText(rec.identifierType, 32);
  const identifierValue = sanitizeShortText(rec.identifierValue, 128);
  if (!rawType || !ALLOWED_IDENTIFIER_TYPES.has(rawType) || !identifierValue) {
    return null;
  }
  const rawProv = sanitizeShortText(rec.provenance, 32) ?? 'open_catalog';
  const provenance: ProductOriginProvenance = ALLOWED_PROVENANCES.has(rawProv)
    ? (rawProv as ProductOriginProvenance)
    : 'open_catalog';

  return {
    identifierType: rawType as ProductIdentifierType,
    identifierValue,
    marketCode: sanitizeShortText(rec.marketCode, 32),
    gs1PrefixCountry: sanitizeShortText(rec.gs1PrefixCountry, 64),
    countryOfOrigin: sanitizeShortText(rec.countryOfOrigin, 64),
    authorizedDistributor: sanitizeShortText(rec.authorizedDistributor, 200),
    provenance,
    sourceUrl: sanitizeOriginLookupExternalUrl(rec.sourceUrl),
  };
}

function parseStrictIso2(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return ISO2_COUNTRY_RE.test(trimmed) ? trimmed : null;
}

function parseOriginProfile(
  raw: unknown
): OriginCatalogOriginProfileSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawStatus = sanitizeShortText(rec.originStatus, 32);
  if (!rawStatus || !ALLOWED_ORIGIN_STATUSES.has(rawStatus)) return null;
  const originStatus = rawStatus as ProductOriginStatus;

  const rawProv = sanitizeShortText(rec.provenance, 32) ?? 'open_catalog';
  const provenance: ProductOriginProvenance = ALLOWED_PROVENANCES.has(rawProv)
    ? (rawProv as ProductOriginProvenance)
    : 'open_catalog';

  const sourceUrl = sanitizeOriginLookupExternalUrl(rec.sourceUrl);
  const rawCount = rec.sourceListingCount;
  const sourceListingCount =
    typeof rawCount === 'number' &&
    Number.isSafeInteger(rawCount) &&
    rawCount > 0 &&
    rawCount <= 1_000_000
      ? rawCount
      : 0;

  if (originStatus === 'resolved') {
    const countryOfOrigin = parseStrictIso2(rec.countryOfOrigin);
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
    const seen = new Set<string>();
    const conflictingCountries: string[] = [];
    if (Array.isArray(rec.conflictingCountries)) {
      for (const item of rec.conflictingCountries) {
        if (conflictingCountries.length >= MAX_CONFLICTING_COUNTRIES) break;
        const code = parseStrictIso2(item);
        if (!code || seen.has(code)) continue;
        seen.add(code);
        conflictingCountries.push(code);
      }
      conflictingCountries.sort();
    }
    return {
      countryOfOrigin: null,
      originStatus: 'conflicted',
      conflictingCountries,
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
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawStatus = sanitizeShortText(rec.status, 32);
  if (rawStatus !== 'resolved' && rawStatus !== 'conflicted') return null;

  const rawProv = sanitizeShortText(rec.provenance, 32) ?? 'open_catalog';
  const provenance: ProductOriginProvenance = ALLOWED_PROVENANCES.has(rawProv)
    ? (rawProv as ProductOriginProvenance)
    : 'open_catalog';

  const rawSource = sanitizeShortText(rec.source, 32);
  const sourceUrl = sanitizeOriginLookupExternalUrl(rec.sourceUrl);
  const rawCount = rec.sourceListingCount;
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
    const countryOfOrigin =
      rawSource === 'origin_profile'
        ? parseStrictIso2(rec.countryOfOrigin)
        : sanitizeShortText(rec.countryOfOrigin, 64);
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

  const seen = new Set<string>();
  const conflictingCountries: string[] = [];
  if (Array.isArray(rec.conflictingCountries)) {
    for (const item of rec.conflictingCountries) {
      if (conflictingCountries.length >= MAX_CONFLICTING_COUNTRIES) break;
      const code = parseStrictIso2(item);
      if (!code || seen.has(code)) continue;
      seen.add(code);
      conflictingCountries.push(code);
    }
    conflictingCountries.sort();
  }

  return {
    status: 'conflicted',
    countryOfOrigin: null,
    provenance,
    source: 'origin_profile',
    sourceUrl,
    sourceListingCount: validListingCount ?? 0,
    conflictingCountries,
  };
}

function parseCertificationBadges(raw: unknown): OriginCatalogCertBadge[] {
  if (!Array.isArray(raw)) return [];
  const out: OriginCatalogCertBadge[] = [];
  const seenIds = new Set<string>();

  for (const item of raw) {
    if (out.length >= MAX_CERTIFICATIONS_SHOWN) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = sanitizeShortText(rec.id, 64);
    const certNumber = sanitizeShortText(rec.certNumber, 128);
    const issuingAuthority = sanitizeShortText(rec.issuingAuthority, 200);
    if (!id || !certNumber || !issuingAuthority || seenIds.has(id)) continue;

    const rawType = sanitizeShortText(rec.certType, 32) ?? 'other';
    const certType: ProductCertificationType = ALLOWED_CERT_TYPES.has(rawType)
      ? (rawType as ProductCertificationType)
      : 'other';

    const rawStatus =
      sanitizeShortText(rec.verificationStatus, 32) ?? 'format_valid';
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
      holderName: sanitizeShortText(rec.holderName, 200),
      expiresAt: sanitizeShortText(rec.expiresAt, 32),
      vietnameseSubLabelRequired: rec.vietnameseSubLabelRequired === true,
      officialLookupUrl: sanitizeOriginLookupExternalUrl(rec.officialLookupUrl),
      verificationStatus,
    });
  }

  return out;
}

/**
 * Defensively parses the JSON body returned by `GET /api/v1/rate/origin-lookup`.
 */
export function parseOriginLookupPayload(
  gtin: string,
  payload: unknown
): OriginCatalogLookupOutcome {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 'error', gtin };
  }
  const root = payload as Record<string, unknown>;
  if (root.ok !== true || !root.data || typeof root.data !== 'object') {
    return { status: 'error', gtin };
  }

  const data = root.data as Record<string, unknown>;
  const schemaReady = data.schemaReady === true;

  if (data.matched !== true) {
    return { status: 'unmatched', gtin, schemaReady };
  }

  const rawMatch = data.match;
  if (!rawMatch || typeof rawMatch !== 'object' || Array.isArray(rawMatch)) {
    return { status: 'unmatched', gtin, schemaReady };
  }

  const matchRec = rawMatch as Record<string, unknown>;
  const masterProductId = sanitizeShortText(matchRec.masterProductId, 64);
  const slug = sanitizeShortText(matchRec.slug, 200);
  const name = sanitizeShortText(matchRec.name, 240);
  const href = sanitizeOriginLookupHref(matchRec.href);
  if (!masterProductId || !slug || !name || !href) {
    return { status: 'unmatched', gtin, schemaReady };
  }

  const rawTotalReviews =
    typeof matchRec.totalReviews === 'number' &&
    Number.isFinite(matchRec.totalReviews) &&
    matchRec.totalReviews > 0
      ? Math.trunc(matchRec.totalReviews)
      : 0;

  return {
    status: 'matched',
    gtin,
    match: {
      masterProductId,
      slug,
      name,
      brand: sanitizeShortText(matchRec.brand, 120),
      categorySlug: sanitizeShortText(matchRec.categorySlug, 64),
      href,
      thumbnailUrl: sanitizeOriginLookupImageUrl(
        matchRec.thumbnailUrl ?? matchRec.thumbnail_url
      ),
      userRating5: parseSafeRating5(matchRec.userRating5),
      expertRating5: parseSafeRating5(matchRec.expertRating5),
      totalReviews: rawTotalReviews,
      minPriceVnd: parseSafePositiveInt(matchRec.minPriceVnd),
      merchantCount: parseSafePositiveInt(
        matchRec.merchantCount ?? matchRec.merchant_count
      ),
      matchedIdentifier: parseMatchedIdentifier(matchRec.matchedIdentifier),
      certifications: parseCertificationBadges(matchRec.certifications),
      attestation: normalizeProductAttestationSummary(matchRec.attestation),
      originProfile: parseOriginProfile(matchRec.originProfile),
      displayOrigin: parseDisplayOrigin(matchRec.displayOrigin),
    },
  };
}

/**
 * Fetches `GET /api/v1/rate/origin-lookup?code=<gtin>` with AbortController
 * cancellation and graceful error/rate-limit handling. Returns `null` when
 * aborted so callers skip state updates on stale requests.
 */
export async function fetchOriginCatalogLookup(
  gtin: string,
  options?: {
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
  }
): Promise<OriginCatalogLookupOutcome | null> {
  const apiUrl = buildOriginLookupApiUrl(gtin);
  if (!apiUrl) {
    return { status: 'idle' };
  }

  const signal = options?.signal;
  if (signal?.aborted) return null;

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  try {
    const res = await fetchFn(apiUrl, {
      redirect: 'error',
      signal,
    });
    if (signal?.aborted) {
      cancelUnreadResponseBody(res);
      return null;
    }
    if (res.status === 429) {
      cancelUnreadResponseBody(res);
      return { status: 'rate_limited', gtin };
    }
    if (!res.ok) {
      cancelUnreadResponseBody(res);
      return { status: 'error', gtin };
    }
    const json: unknown = await res.json();
    if (signal?.aborted) return null;
    return parseOriginLookupPayload(gtin, json);
  } catch (err) {
    if (
      signal?.aborted ||
      (err &&
        typeof err === 'object' &&
        'name' in err &&
        (err as { name?: unknown }).name === 'AbortError')
    ) {
      return null;
    }
    return { status: 'error', gtin };
  }
}
