/**
 * Resilient read-only data layer, strict GTIN normalization/checksum verifier,
 * and category-aware Vietnam Decree 43/2017 & 111/2021 regulatory checklist
 * mapper for Product Origin Verification Phase 2 (DOS/Rate#4334, paired with
 * DOS/DOS.Me#2995).
 *
 * Pre-rollout resilience invariant:
 * - Genuine missing-relation errors (`PGRST205`, `42P01`, "could not find the
 *   table", "relation ... does not exist") degrade gracefully to
 *   `{ identifiers: [], certifications: [], schemaReady: false }` so rate.vn
 *   stays 100% healthy BEFORE and AFTER DOS/DOS.Me#2995 rolls out. Column-drift
 *   errors (e.g. `42703 column ... does not exist`) are NOT swallowed so
 *   post-migration regressions stay observable in logs.
 *
 * Privacy & honesty invariants:
 * - Strictly rejects 15-digit IMEI, 16-digit IMEISV, and arbitrary serial
 *   numbers so personal device identifiers are never queried or persisted.
 * - Keeps `gs1_prefix_country` (barcode registrant country) strictly separated
 *   from `country_of_origin` (physical manufacturing country printed on box).
 * - Exposes ratings strictly on the 5-star scale (zero 10-point scores).
 */

import { cache } from 'react';
import { createLogger, serializeError } from './logger';
import {
  ARRAY_INDEX_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  safeIsArray,
  safeIsError,
} from './client-guards';
import { isRateDataUnavailableError } from './isr-guards';
import {
  RATE_CACHE_TAGS,
  productCacheTag,
  withRateDataCache,
} from '../server/rate/cache-tags';
import {
  RateDataUnavailableError,
  getMasterProductCategorySlug,
  getMasterProductHref,
  getRateClient,
  type MasterProduct,
  type RateSchemaClient,
} from './rate-api';
import { resolveCompareEffectiveUserRating } from './rate-domain-core';
import { resolveCompareExpertRating5Shown } from './rate-domain';
import { displayedScore5 } from './rating-display';
import {
  normalizeProductAttestationSummary,
  type DosChainId,
  type ProductAttestationStatus,
  type ProductAttestationSummary,
} from './product-origin-verify-client';
export { formatOriginCountryLabel } from './origin-code-verify';

export type { ProductAttestationSummary };

export const PRODUCT_IDENTIFIER_TYPES = [
  'ean13',
  'ean8',
  'upc_a',
  'gtin14',
  'jan',
  'brand_mpn',
  'sku',
  'market_code',
] as const;

export type ProductIdentifierType = (typeof PRODUCT_IDENTIFIER_TYPES)[number];

export const GTIN_IDENTIFIER_TYPES = [
  'ean13',
  'ean8',
  'upc_a',
  'gtin14',
  'jan',
] as const;

export type GtinIdentifierType = (typeof GTIN_IDENTIFIER_TYPES)[number];

export const PRODUCT_ORIGIN_PROVENANCES = [
  'brand_official',
  'authorized_distributor',
  'regulatory_registry',
  'open_catalog',
  'community_verified',
] as const;

export type ProductOriginProvenance =
  (typeof PRODUCT_ORIGIN_PROVENANCES)[number];

export const PRODUCT_CERTIFICATION_TYPES = [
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
] as const;

export type ProductCertificationType =
  (typeof PRODUCT_CERTIFICATION_TYPES)[number];

export const PRODUCT_CERTIFICATION_STATUSES = [
  'format_valid',
  'authority_matched',
  'brand_attested',
  'expired',
  'revoked',
] as const;

export type ProductCertificationVerificationStatus =
  (typeof PRODUCT_CERTIFICATION_STATUSES)[number];

export interface ProductIdentifierRecord {
  readonly id: string;
  readonly masterProductId: string;
  readonly itemId: string | null;
  readonly identifierType: ProductIdentifierType;
  readonly identifierValue: string;
  readonly normalizedValue: string;
  readonly marketCode: string | null;
  readonly gs1PrefixCountry: string | null;
  readonly countryOfOrigin: string | null;
  readonly authorizedDistributor: string | null;
  readonly provenance: ProductOriginProvenance;
  readonly sourceUrl: string | null;
  readonly verifiedAt: string | null;
}

export interface ProductCertificationRecord {
  readonly id: string;
  readonly masterProductId: string | null;
  readonly itemId: string | null;
  readonly certType: ProductCertificationType;
  readonly certNumber: string;
  readonly issuingAuthority: string;
  readonly holderName: string | null;
  readonly holderBusinessId: string | null;
  readonly issuedAt: string | null;
  readonly expiresAt: string | null;
  readonly vietnameseSubLabelRequired: boolean;
  readonly officialLookupUrl: string | null;
  readonly verificationStatus: ProductCertificationVerificationStatus;
  readonly provenance: ProductOriginProvenance;
  readonly notes: string | null;
  readonly updatedAt?: string | null;
}

export const PRODUCT_ORIGIN_STATUSES = [
  'resolved',
  'conflicted',
  'unknown',
] as const;

export type ProductOriginStatus = (typeof PRODUCT_ORIGIN_STATUSES)[number];

export interface StandaloneOriginProfileRecord {
  readonly masterProductId: string;
  readonly countryOfOrigin: string | null;
  readonly originStatus: ProductOriginStatus;
  readonly conflictingCountries: readonly string[];
  readonly provenance: ProductOriginProvenance;
  readonly sourceUrl: string | null;
  readonly sourceListingCount: number;
  readonly verifiedAt: string | null;
}

export type CanonicalDisplayOriginSource = 'identifier' | 'origin_profile';

export type CanonicalDisplayOrigin =
  | {
      readonly status: 'resolved';
      readonly countryOfOrigin: string;
      readonly provenance: ProductOriginProvenance;
      readonly source: CanonicalDisplayOriginSource;
      readonly sourceUrl: string | null;
      readonly sourceListingCount: number | null;
      readonly verifiedAt: string | null;
      readonly conflictingCountries: readonly [];
    }
  | {
      readonly status: 'conflicted';
      readonly countryOfOrigin: null;
      readonly provenance: ProductOriginProvenance;
      readonly source: 'origin_profile';
      readonly sourceUrl: string | null;
      readonly sourceListingCount: number;
      readonly verifiedAt: string | null;
      readonly conflictingCountries: readonly string[];
    };

export interface ProductOriginProfile {
  readonly identifiers: readonly ProductIdentifierRecord[];
  readonly certifications: readonly ProductCertificationRecord[];
  readonly attestation?: ProductAttestationSummary | null;
  readonly originProfile?: StandaloneOriginProfileRecord | null;
  readonly schemaReady: boolean;
}

export type GtinKind = 'ean8' | 'upc_a' | 'ean13' | 'gtin14';

export type GtinValidationErrorReason =
  | 'empty'
  | 'too_long'
  | 'imei_rejected'
  | 'non_gtin_format'
  | 'invalid_length'
  | 'invalid_checksum';

export type GtinValidationResult =
  | {
      readonly ok: true;
      readonly normalized: string;
      readonly kind: GtinKind;
      readonly candidateNormalizedValues: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: GtinValidationErrorReason;
    };

export interface GtinCatalogLookupMatch {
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
  readonly matchedIdentifier: ProductIdentifierRecord;
  readonly certifications: readonly ProductCertificationRecord[];
  readonly attestation?: ProductAttestationSummary | null;
  readonly originProfile?: StandaloneOriginProfileRecord | null;
  readonly displayOrigin?: CanonicalDisplayOrigin | null;
}

export type GtinCatalogLookupResult =
  | {
      readonly matched: true;
      readonly schemaReady: true;
      readonly gtin: string;
      readonly gtinKind: GtinKind;
      readonly match: GtinCatalogLookupMatch;
    }
  | {
      readonly matched: false;
      readonly schemaReady: boolean;
      readonly gtin: string;
      readonly gtinKind: GtinKind;
      readonly match: null;
    };

export type CategoryRegulatoryProfileKey =
  | 'electronics'
  | 'appliances'
  | 'supplements'
  | 'cosmetics'
  | 'mother_baby'
  | 'general';

export interface CategoryRegulatoryPortalLink {
  readonly id: string;
  readonly labelKey:
    'portalVfa' | 'portalDav' | 'portalVnta' | 'portalEnergy' | 'portalTcvn';
  readonly url: string;
}

export interface CategoryRegulatoryChecklist {
  readonly profileKey: CategoryRegulatoryProfileKey;
  readonly badgeKey:
    | 'guideBadgeElectronics'
    | 'guideBadgeAppliances'
    | 'guideBadgeSupplements'
    | 'guideBadgeCosmetics'
    | 'guideBadgeMotherBaby'
    | 'guideBadgeGeneral';
  readonly itemKeys: readonly string[];
  readonly portals: readonly CategoryRegulatoryPortalLink[];
}

export const EMPTY_PRODUCT_ORIGIN_PROFILE: ProductOriginProfile = {
  identifiers: [],
  certifications: [],
  attestation: null,
  originProfile: null,
  schemaReady: false,
};

/**
 * Duration (in ms) to remember missing-relation (`PGRST205` / `42P01`) errors
 * shared by `getProductOriginProfile` and `lookupMasterProductByGtin` so SSR
 * renders and barcode lookups skip redundant failing PostgREST queries before
 * the schema migration lands while still auto-recovering within 60 seconds
 * after deployment.
 */
export const ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS = 60_000;

const log = createLogger('lib.product-origin-profile');

let originSchemaMissingUntilMs = 0;
let originCertsSchemaMissingUntilMs = 0;
let originAttestationsSchemaMissingUntilMs = 0;
let originProfilesSchemaMissingUntilMs = 0;

function isOriginSchemaMissingCached(nowMs: number = Date.now()): boolean {
  if (originSchemaMissingUntilMs <= 0) return false;
  if (nowMs >= originSchemaMissingUntilMs) {
    originSchemaMissingUntilMs = 0;
    return false;
  }
  return true;
}

function markOriginSchemaMissing(nowMs: number = Date.now()): void {
  originSchemaMissingUntilMs = nowMs + ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS;
}

function isOriginCertsSchemaMissingCached(nowMs: number = Date.now()): boolean {
  if (originCertsSchemaMissingUntilMs <= 0) return false;
  if (nowMs >= originCertsSchemaMissingUntilMs) {
    originCertsSchemaMissingUntilMs = 0;
    return false;
  }
  return true;
}

function markOriginCertsSchemaMissing(nowMs: number = Date.now()): void {
  originCertsSchemaMissingUntilMs = nowMs + ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS;
}

function isOriginAttestationsSchemaMissingCached(
  nowMs: number = Date.now()
): boolean {
  if (originAttestationsSchemaMissingUntilMs <= 0) return false;
  if (nowMs >= originAttestationsSchemaMissingUntilMs) {
    originAttestationsSchemaMissingUntilMs = 0;
    return false;
  }
  return true;
}

function markOriginAttestationsSchemaMissing(nowMs: number = Date.now()): void {
  originAttestationsSchemaMissingUntilMs =
    nowMs + ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS;
}

function isOriginProfilesSchemaMissingCached(
  nowMs: number = Date.now()
): boolean {
  if (originProfilesSchemaMissingUntilMs <= 0) return false;
  if (nowMs >= originProfilesSchemaMissingUntilMs) {
    originProfilesSchemaMissingUntilMs = 0;
    return false;
  }
  return true;
}

function markOriginProfilesSchemaMissing(nowMs: number = Date.now()): void {
  originProfilesSchemaMissingUntilMs =
    nowMs + ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS;
}

/**
 * Resets the in-memory missing-schema TTL caches shared by
 * `getProductOriginProfile` and `lookupMasterProductByGtin`. Intended for unit
 * tests.
 */
export function resetOriginSchemaCacheForTests(): void {
  originSchemaMissingUntilMs = 0;
  originCertsSchemaMissingUntilMs = 0;
  originAttestationsSchemaMissingUntilMs = 0;
  originProfilesSchemaMissingUntilMs = 0;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURE_DIGITS_RE = /^[0-9]+$/;
const DIGITS_AND_SEPARATORS_RE = /^[0-9][0-9\s-]{0,63}$/;
const IMEI_PREFIX_RE = /^(?:IMEISV|IMEI)\s*[:#-]?\s*/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;

const MAX_GTIN_RAW_LEN = 64;
const MAX_IDENTIFIERS_PER_PRODUCT = 50;
export const MAX_CERTIFICATIONS_PER_PRODUCT = 50;
const MAX_ATTESTATIONS_PER_PRODUCT = 10;
const MAX_GTIN_LOOKUP_CANDIDATES = 10;
const MAX_PRODUCT_IMAGE_CANDIDATES = 20;
const MAX_CONFLICTING_COUNTRIES = 10;
const MAX_CONFLICTING_COUNTRIES_SCAN = 32;
const ISO2_COUNTRY_RE = /^[A-Z]{2}$/;
const MISSING_RELATION_MESSAGE_RE =
  /\brelation\b[^\n]{0,200}\bdoes not exist\b/i;
const COLUMN_DRIFT_MESSAGE_RE = /\bcolumn\b/i;

const IDENTIFIER_TYPE_SET: ReadonlySet<string> = new Set(
  PRODUCT_IDENTIFIER_TYPES
);
const PROVENANCE_SET: ReadonlySet<string> = new Set(PRODUCT_ORIGIN_PROVENANCES);
const ORIGIN_STATUS_SET: ReadonlySet<string> = new Set(PRODUCT_ORIGIN_STATUSES);
const CERT_TYPE_SET: ReadonlySet<string> = new Set(PRODUCT_CERTIFICATION_TYPES);
const CERT_STATUS_SET: ReadonlySet<string> = new Set(
  PRODUCT_CERTIFICATION_STATUSES
);

const PROVENANCE_PRIORITY: Readonly<Record<ProductOriginProvenance, number>> = {
  brand_official: 5,
  regulatory_registry: 4,
  authorized_distributor: 3,
  community_verified: 2,
  open_catalog: 1,
};

const AUTHORITATIVE_IDENTIFIER_PROVENANCES: ReadonlySet<ProductOriginProvenance> =
  new Set(['brand_official', 'regulatory_registry']);

const IDENTIFIER_SELECT_COLUMNS =
  'id, master_product_id, item_id, identifier_type, identifier_value, normalized_value, market_code, gs1_prefix_country, country_of_origin, authorized_distributor, provenance, source_url, verified_at, created_at';

const CERTIFICATION_SELECT_COLUMNS =
  'id, master_product_id, item_id, cert_type, cert_number, issuing_authority, holder_name, holder_business_id, issued_at, expires_at, vietnamese_sub_label_required, official_lookup_url, verification_status, provenance, notes, updated_at';

const ATTESTATION_SELECT_COLUMNS =
  'attestation_uid, chain_id, schema_uid, evidence_bundle_hash, tx_hash, verifier_tier, active_cert_count, status, revoked_at, revocation_reason, superseded_by_uid, expires_at, created_at';

const ORIGIN_PROFILE_SELECT_COLUMNS =
  'master_product_id, country_of_origin, origin_status, conflicting_countries, provenance, source_url, source_listing_count, verified_at';

interface ProductOriginProfilesQueryResult {
  readonly data: readonly unknown[] | null;
  readonly error: unknown;
  readonly status?: number | null;
}

interface ProductOriginProfilesQueryBuilder {
  select(columns: string): ProductOriginProfilesQueryBuilder;
  eq(column: string, value: string): ProductOriginProfilesQueryBuilder;
  limit(count: number): PromiseLike<ProductOriginProfilesQueryResult>;
}

interface RateOriginProfilesTableClient {
  from(table: 'product_origin_profiles'): ProductOriginProfilesQueryBuilder;
}

const ATTESTATION_STATUS_PRIORITY: Readonly<
  Record<ProductAttestationStatus, number>
> = {
  active: 4,
  regulatory_revoked: 3,
  expired: 2,
  superseded: 1,
};

const MASTER_PRODUCT_LOOKUP_COLUMNS =
  'id, slug, name, brand, model, category_id, status, thumbnail, images, rating_score, user_rating_weighted, average_rating, expert_rating, total_reviews, authentic_review_count, min_price, merchant_count, metadata, specifications';

function sanitizeText(value: unknown, maxLen = 500): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function sanitizeExternalHttpUrl(value: unknown): string | null {
  const cleaned = sanitizeText(value, 1000);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwnProperty(
  record: Record<string, unknown>,
  key: string
): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function sanitizeProductThumbnailUrl(value: unknown): string | null {
  const cleaned = sanitizeText(value, 1000);
  if (!cleaned) return null;
  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(cleaned);
    } catch {
      return null;
    }
    if (
      cleaned.includes('\\') ||
      cleaned.includes('..') ||
      /\s/.test(cleaned) ||
      decoded.startsWith('//') ||
      decoded.includes('\\') ||
      decoded.includes('..') ||
      /\s/.test(decoded)
    ) {
      return null;
    }
    return cleaned;
  }
  return sanitizeExternalHttpUrl(cleaned);
}

function extractFirstValidThumbnailFromList(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const limit = Math.min(value.length, MAX_PRODUCT_IMAGE_CANDIDATES);
  for (let i = 0; i < limit; i += 1) {
    if (!Object.hasOwn(value, i)) continue;
    const sanitized = sanitizeProductThumbnailUrl(value[i]);
    if (sanitized) return sanitized;
  }
  return null;
}

function extractMasterProductThumbnailUrl(
  masterRow: MasterProduct
): string | null {
  if (!masterRow || typeof masterRow !== 'object') return null;
  const row = masterRow as unknown as Record<string, unknown>;

  const directThumb = sanitizeProductThumbnailUrl(
    readOwnProperty(row, 'thumbnail')
  );
  if (directThumb) return directThumb;

  const listThumb = extractFirstValidThumbnailFromList(
    readOwnProperty(row, 'images')
  );
  if (listThumb) return listThumb;

  const meta = readOwnProperty(row, 'metadata');
  if (!isPlainObject(meta)) return null;

  for (const key of [
    'thumbnail_url',
    'thumbnailUrl',
    'thumbnail',
    'image_url',
    'imageUrl',
    'image',
  ] as const) {
    const candidate = sanitizeProductThumbnailUrl(readOwnProperty(meta, key));
    if (candidate) return candidate;
  }

  return extractFirstValidThumbnailFromList(readOwnProperty(meta, 'images'));
}

function parsePositiveIntegerCount(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const truncated = Math.trunc(value);
    return truncated > 0 ? truncated : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d{1,9}$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function extractMasterProductMerchantCount(
  masterRow: MasterProduct
): number | null {
  if (!masterRow || typeof masterRow !== 'object') return null;
  const row = masterRow as unknown as Record<string, unknown>;

  const rawDirect = readOwnProperty(row, 'merchant_count');
  if (rawDirect !== null && rawDirect !== undefined) {
    return parsePositiveIntegerCount(rawDirect);
  }

  const meta = readOwnProperty(row, 'metadata');
  if (!isPlainObject(meta)) return null;

  for (const key of ['merchant_count', 'merchantCount'] as const) {
    const rawMeta = readOwnProperty(meta, key);
    if (rawMeta !== null && rawMeta !== undefined) {
      return parsePositiveIntegerCount(rawMeta);
    }
  }

  return null;
}

function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function isReadableErrorObject(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value) && !safeIsError(value)) {
    return false;
  }
  try {
    if (
      value instanceof Date ||
      value instanceof RegExp ||
      value instanceof Map ||
      value instanceof Set
    ) {
      return false;
    }
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function tryReadOwnProp(
  obj: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (!obj || typeof obj !== 'object' || safeIsArray(obj)) {
    return { ok: false };
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return {
      ok: true,
      present: true,
      value: (obj as Record<string, unknown>)[key],
    };
  } catch {
    return { ok: false };
  }
}

function tryReadErrorOwnOrProtoProp(
  error: Record<string, unknown>,
  key: 'name' | 'message'
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const ownProp = tryReadOwnProp(error, key);
  if (!ownProp.ok) {
    return { ok: false };
  }
  if (ownProp.present) {
    return { ok: true, value: ownProp.value };
  }
  if (!safeIsError(error)) {
    return { ok: true, value: undefined };
  }
  try {
    let proto: object | null = Object.getPrototypeOf(error);
    while (proto && proto !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(proto, key)) {
        const desc = Object.getOwnPropertyDescriptor(proto, key);
        if (!desc) return { ok: true, value: undefined };
        if ('value' in desc) {
          return { ok: true, value: desc.value };
        }
        if (typeof desc.get === 'function') {
          return { ok: true, value: desc.get.call(error) };
        }
        return { ok: true, value: undefined };
      }
      proto = Object.getPrototypeOf(proto);
    }
    return { ok: true, value: undefined };
  } catch {
    return { ok: false };
  }
}

type ParsedHttpStatus =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false };

function parseHttpStatus(raw: unknown): ParsedHttpStatus {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw >= 600
    ) {
      return { ok: false };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > 16 ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false };
  }
  return { ok: false };
}

function isErrorlessFailureStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    (status < 200 || status === 204 || status === 205 || status >= 300)
  );
}

function isProtocolOrEmptyStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    (status < 200 ||
      status === 204 ||
      status === 205 ||
      (status >= 300 && status < 400))
  );
}

function isDisallowedSchemaMissingStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    (isProtocolOrEmptyStatus(status) ||
      status === 401 ||
      status === 403 ||
      status === 408 ||
      status === 429 ||
      status >= 500)
  );
}

function isOriginSchemaMissingAllowedStatus(
  status: number | undefined
): boolean {
  return status === undefined || status === 404 || status === 400;
}

type EffectiveErrorStatus =
  | {
      readonly ok: true;
      readonly status: number | undefined;
      readonly errorStatus: number | undefined;
      readonly responseStatus: number | undefined;
      readonly hasDisallowedStatus: boolean;
    }
  | { readonly ok: false };

function resolveEffectiveErrorStatus(
  error: unknown,
  responseStatus?: unknown
): EffectiveErrorStatus {
  if (!isReadableErrorObject(error)) {
    return { ok: false };
  }
  const statusProp = tryReadOwnProp(error, 'status');
  if (!statusProp.ok) return { ok: false };
  const errParsed = parseHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  const resParsed = parseHttpStatus(responseStatus);
  if (!errParsed.ok || !resParsed.ok) return { ok: false };

  const errStatus = errParsed.status;
  const resStatus = resParsed.status;
  const errDisallowed = isDisallowedSchemaMissingStatus(errStatus);
  const resDisallowed = isDisallowedSchemaMissingStatus(resStatus);
  const hasDisallowedStatus = errDisallowed || resDisallowed;

  let effectiveStatus: number | undefined;
  if (errStatus !== undefined && errStatus >= 500) {
    effectiveStatus = errStatus;
  } else if (resStatus !== undefined && resStatus >= 500) {
    effectiveStatus = resStatus;
  } else if (errDisallowed) {
    effectiveStatus = errStatus;
  } else if (resDisallowed) {
    effectiveStatus = resStatus;
  } else {
    effectiveStatus = errStatus ?? resStatus;
  }

  return {
    ok: true,
    status: effectiveStatus,
    errorStatus: errStatus,
    responseStatus: resStatus,
    hasDisallowedStatus,
  };
}

type ValidatedPlainList =
  | { readonly ok: true; readonly rows: readonly Record<string, unknown>[] }
  | { readonly ok: false; readonly reason: string };

function validatePlainListData(rawData: unknown): ValidatedPlainList {
  if (!safeIsArray(rawData)) {
    return { ok: false, reason: 'Unexpected non-array query payload' };
  }
  let dataLen: number;
  let ownNames: string[];
  let keys: string[];
  try {
    if (
      Object.getPrototypeOf(rawData) !== Array.prototype ||
      Object.prototype.hasOwnProperty.call(rawData, '__proto__')
    ) {
      return { ok: false, reason: 'Malformed non-plain array payload' };
    }
    const rawLen: unknown = rawData.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > 0xffffffff
    ) {
      return { ok: false, reason: 'Malformed array payload' };
    }
    dataLen = rawLen;
    ownNames = Object.getOwnPropertyNames(rawData);
    keys = Object.keys(rawData);
  } catch {
    return { ok: false, reason: 'Unreadable array payload' };
  }
  if (dataLen === 0) {
    for (let i = 0; i < ownNames.length; i += 1) {
      if (ARRAY_INDEX_RE.test(ownNames[i]!)) {
        return { ok: false, reason: 'Malformed array payload' };
      }
    }
    return { ok: true, rows: [] };
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= dataLen) {
      return { ok: false, reason: 'Malformed array payload' };
    }
    appendItem(indices, index);
  }
  if (indices.length !== dataLen) {
    return { ok: false, reason: 'Malformed sparse array payload' };
  }
  indices.sort((a, b) => a - b);
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    let item: unknown;
    try {
      item = rawData[indices[i]!];
    } catch {
      return { ok: false, reason: 'Unreadable list row payload' };
    }
    if (!isSafePlainRecord(item)) {
      return { ok: false, reason: 'Malformed non-plain row payload' };
    }
    appendItem(rows, item);
  }
  return { ok: true, rows };
}

type ParsedQueryEnvelope =
  | { readonly ok: false; readonly reason: string }
  | {
      readonly ok: true;
      readonly data: readonly Record<string, unknown>[];
      readonly error: null;
      readonly status: number | undefined;
      readonly rawStatus: unknown;
    }
  | {
      readonly ok: true;
      readonly data: null;
      readonly error: unknown;
      readonly status: number | undefined;
      readonly rawStatus: unknown;
    };

function parseQueryEnvelope(raw: unknown): ParsedQueryEnvelope {
  if (!isSafePlainRecord(raw)) {
    return { ok: false, reason: 'Malformed query response envelope' };
  }
  const statusProp = tryReadOwnProp(raw, 'status');
  const errorProp = tryReadOwnProp(raw, 'error');
  const dataProp = tryReadOwnProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return { ok: false, reason: 'Unreadable query response envelope' };
  }
  if (!dataProp.present && !errorProp.present) {
    return { ok: false, reason: 'Empty query response envelope' };
  }
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  const parsedStatus = parseHttpStatus(rawStatus);
  if (!parsedStatus.ok) {
    return {
      ok: false,
      reason:
        Object.is(rawStatus, 0) || Object.is(rawStatus, -0)
          ? 'HTTP 0'
          : 'Invalid query response HTTP status',
    };
  }
  const rawError = errorProp.present ? errorProp.value : null;
  const hasExplicitError = rawError !== null && rawError !== undefined;
  if (hasExplicitError) {
    if (!rawError || !isReadableErrorObject(rawError)) {
      return { ok: false, reason: 'Malformed query error payload' };
    }
    const effective = resolveEffectiveErrorStatus(rawError, rawStatus);
    if (!effective.ok) {
      return { ok: false, reason: 'Invalid query error HTTP status' };
    }
    if (
      isProtocolOrEmptyStatus(effective.errorStatus) ||
      isProtocolOrEmptyStatus(effective.responseStatus)
    ) {
      const badStatus = isProtocolOrEmptyStatus(effective.responseStatus)
        ? effective.responseStatus
        : effective.errorStatus;
      return { ok: false, reason: `HTTP ${badStatus}` };
    }
    return {
      ok: true,
      data: null,
      error: rawError,
      status: parsedStatus.status,
      rawStatus,
    };
  }
  if (!dataProp.present) {
    return { ok: false, reason: 'Malformed query response envelope' };
  }
  if (isErrorlessFailureStatus(parsedStatus.status)) {
    return { ok: false, reason: `HTTP ${parsedStatus.status}` };
  }
  const validatedList = validatePlainListData(dataProp.value);
  if (!validatedList.ok) {
    return { ok: false, reason: validatedList.reason };
  }
  return {
    ok: true,
    data: validatedList.rows,
    error: null,
    status: parsedStatus.status,
    rawStatus,
  };
}

/**
 * Returns true ONLY when PostgREST / PostgreSQL signals a genuine missing
 * relation (`PGRST205`, `42P01`, or a missing-relation / missing-table message).
 *
 * `RateDataUnavailableError`, HTTP 1xx/204/205/3xx/401/403/429/5xx responses,
 * non-plain non-`Error` objects (`Date`, `Map`, custom classes), and
 * column-drift errors (e.g. `42703 column ... does not exist` or `PGRST204`
 * missing column in schema cache) return `false` so runtime outages, auth/rate
 * failures, and post-migration schema regressions fail visibly in logs instead
 * of degrading silently or falsely arming missing-relation negative caches.
 */
export function isOriginSchemaMissingError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!isReadableErrorObject(error)) return false;
  if (isRateDataUnavailableError(error)) return false;
  const nameProp = tryReadErrorOwnOrProtoProp(error, 'name');
  if (!nameProp.ok || nameProp.value === 'RateDataUnavailableError') {
    return false;
  }
  const effective = resolveEffectiveErrorStatus(error, responseStatus);
  if (
    !effective.ok ||
    effective.hasDisallowedStatus ||
    !isOriginSchemaMissingAllowedStatus(effective.errorStatus) ||
    !isOriginSchemaMissingAllowedStatus(effective.responseStatus)
  ) {
    return false;
  }
  const codeProp = tryReadOwnProp(error, 'code');
  const messageProp = tryReadErrorOwnOrProtoProp(error, 'message');
  if (!codeProp.ok || !messageProp.ok) return false;
  const code =
    typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : '';
  if (code === 'PGRST205' || code === '42P01') {
    return true;
  }
  if (code.length > 0) {
    return false;
  }
  const message =
    typeof messageProp.value === 'string'
      ? messageProp.value.toLowerCase()
      : '';
  if (!message) return false;
  if (message.includes('could not find the table')) {
    return true;
  }
  return (
    !COLUMN_DRIFT_MESSAGE_RE.test(message) &&
    MISSING_RELATION_MESSAGE_RE.test(message)
  );
}

/**
 * Computes the standard GS1 Mod-10 check digit for EAN-8 (7 data digits),
 * UPC-A (11 data digits), EAN-13 (12 data digits), or GTIN-14 (13 data digits).
 */
export function computeGtinCheckDigit(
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
 * Strictly validates and normalizes a retail GTIN/EAN/UPC lookup code.
 *
 * Accepts ONLY digits-only (with optional whitespace/hyphen separators)
 * EAN-8 (8), UPC-A (12), EAN-13/JAN (13), or GTIN-14 (14) with a valid GS1
 * Mod-10 check digit. Strictly rejects 15-digit IMEI, 16-digit IMEISV, and
 * alphanumeric serial numbers.
 */
export function normalizeGtinQuery(rawInput: unknown): GtinValidationResult {
  if (typeof rawInput !== 'string') {
    return { ok: false, reason: 'empty' };
  }
  const clean = rawInput
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .trim();

  if (!clean) {
    return { ok: false, reason: 'empty' };
  }
  if (clean.length > MAX_GTIN_RAW_LEN) {
    return { ok: false, reason: 'too_long' };
  }

  // Reject explicit IMEI/IMEISV labels immediately.
  if (IMEI_PREFIX_RE.test(clean)) {
    return { ok: false, reason: 'imei_rejected' };
  }

  if (!DIGITS_AND_SEPARATORS_RE.test(clean)) {
    return { ok: false, reason: 'non_gtin_format' };
  }

  const digits = clean.replace(/[\s-]+/g, '');
  if (!PURE_DIGITS_RE.test(digits)) {
    return { ok: false, reason: 'non_gtin_format' };
  }

  // Strictly reject 15-digit IMEI and 16-digit IMEISV.
  if (digits.length === 15 || digits.length === 16) {
    return { ok: false, reason: 'imei_rejected' };
  }

  let kind: GtinKind;
  if (digits.length === 8) {
    kind = 'ean8';
  } else if (digits.length === 12) {
    kind = 'upc_a';
  } else if (digits.length === 13) {
    kind = 'ean13';
  } else if (digits.length === 14) {
    kind = 'gtin14';
  } else {
    return { ok: false, reason: 'invalid_length' };
  }

  const expectedCheck = computeGtinCheckDigit(digits.slice(0, -1));
  const actualCheck = digits.charCodeAt(digits.length - 1) - 48;
  if (expectedCheck === null || expectedCheck !== actualCheck) {
    return { ok: false, reason: 'invalid_checksum' };
  }

  const candidates = new Set<string>([digits]);
  if (kind === 'ean8') {
    // Expand canonical 12/13/14-digit zero-padded GTIN representations for EAN-8
    // (symmetric with zero-padded upc_a / ean13 / gtin14 -> ean8 expansion).
    candidates.add(digits.padStart(12, '0'));
    candidates.add(digits.padStart(13, '0'));
    candidates.add(digits.padStart(14, '0'));
  } else if (kind === 'upc_a' || kind === 'ean13' || kind === 'gtin14') {
    // Expand canonical leading-zero GTIN equivalences across 12/13/14-digit forms.
    const gtin14 = digits.padStart(14, '0');
    candidates.add(gtin14);
    if (gtin14.startsWith('0')) {
      candidates.add(gtin14.slice(1));
    }
    if (gtin14.startsWith('00')) {
      candidates.add(gtin14.slice(2));
    }
    if (gtin14.startsWith('000000')) {
      const ean8Form = gtin14.slice(6);
      const ean8ExpectedCheck = computeGtinCheckDigit(ean8Form.slice(0, -1));
      const ean8ActualCheck = ean8Form.charCodeAt(ean8Form.length - 1) - 48;
      if (ean8ExpectedCheck !== null && ean8ExpectedCheck === ean8ActualCheck) {
        candidates.add(ean8Form);
      }
    }
  }

  return {
    ok: true,
    normalized: digits,
    kind,
    candidateNormalizedValues: [...candidates],
  };
}

function normalizeIdentifierRow(raw: unknown): ProductIdentifierRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const id = sanitizeText(row.id, 64);
  const masterProductId = sanitizeText(row.master_product_id, 64);
  const rawType = sanitizeText(row.identifier_type, 32);
  const identifierValue = sanitizeText(row.identifier_value, 128);
  const normalizedValue = sanitizeText(row.normalized_value, 128);
  if (
    !id ||
    !masterProductId ||
    !rawType ||
    !IDENTIFIER_TYPE_SET.has(rawType) ||
    !identifierValue ||
    !normalizedValue
  ) {
    return null;
  }

  const rawProvenance = sanitizeText(row.provenance, 32) ?? 'open_catalog';
  const provenance: ProductOriginProvenance = PROVENANCE_SET.has(rawProvenance)
    ? (rawProvenance as ProductOriginProvenance)
    : 'open_catalog';

  return {
    id,
    masterProductId,
    itemId: sanitizeText(row.item_id, 64),
    identifierType: rawType as ProductIdentifierType,
    identifierValue,
    normalizedValue,
    marketCode: sanitizeText(row.market_code, 32),
    gs1PrefixCountry: sanitizeText(row.gs1_prefix_country, 64),
    countryOfOrigin: sanitizeText(row.country_of_origin, 64),
    authorizedDistributor: sanitizeText(row.authorized_distributor, 200),
    provenance,
    sourceUrl: sanitizeExternalHttpUrl(row.source_url),
    verifiedAt: sanitizeText(row.verified_at, 64),
  };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function getTodayIsoDateVn(now: Date = new Date()): string {
  // Asia/Ho_Chi_Minh is fixed UTC+7 (no DST).
  const vnTime = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  return vnTime.toISOString().slice(0, 10);
}

function normalizeCertificationRow(
  raw: unknown,
  todayIsoVn?: string
): ProductCertificationRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const id = sanitizeText(row.id, 64);
  const masterProductId = sanitizeText(row.master_product_id, 64);
  const itemId = sanitizeText(row.item_id, 64);
  const rawType = sanitizeText(row.cert_type, 32);
  const certNumber = sanitizeText(row.cert_number, 128);
  const issuingAuthority = sanitizeText(row.issuing_authority, 200);
  if (
    !id ||
    (!masterProductId && !itemId) ||
    !rawType ||
    !CERT_TYPE_SET.has(rawType) ||
    !certNumber ||
    !issuingAuthority
  ) {
    return null;
  }

  const expiresAt = sanitizeText(row.expires_at, 32);
  const rawStatus = sanitizeText(row.verification_status, 32) ?? 'format_valid';
  let verificationStatus: ProductCertificationVerificationStatus =
    CERT_STATUS_SET.has(rawStatus)
      ? (rawStatus as ProductCertificationVerificationStatus)
      : 'format_valid';
  if (
    verificationStatus !== 'revoked' &&
    expiresAt &&
    ISO_DATE_RE.test(expiresAt) &&
    expiresAt < (todayIsoVn ?? getTodayIsoDateVn())
  ) {
    verificationStatus = 'expired';
  }

  const rawProvenance = sanitizeText(row.provenance, 32) ?? 'open_catalog';
  const provenance: ProductOriginProvenance = PROVENANCE_SET.has(rawProvenance)
    ? (rawProvenance as ProductOriginProvenance)
    : 'open_catalog';

  const updatedAt = sanitizeText(row.updated_at, 64);

  return {
    id,
    masterProductId,
    itemId,
    certType: rawType as ProductCertificationType,
    certNumber,
    issuingAuthority,
    holderName: sanitizeText(row.holder_name, 200),
    holderBusinessId: sanitizeText(row.holder_business_id, 64),
    issuedAt: sanitizeText(row.issued_at, 32),
    expiresAt,
    vietnameseSubLabelRequired: Boolean(row.vietnamese_sub_label_required),
    officialLookupUrl: sanitizeExternalHttpUrl(row.official_lookup_url),
    verificationStatus,
    provenance,
    notes: sanitizeText(row.notes, 1000),
    ...(updatedAt !== null ? { updatedAt } : {}),
  };
}

function dedupeById<T extends { readonly id: string }>(
  items: readonly T[]
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function compareAsciiAsc(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function parseIsoTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

interface RankedIdentifierLookupCandidate {
  readonly record: ProductIdentifierRecord;
  readonly verifiedAtMs: number | null;
  readonly createdAtMs: number | null;
}

function compareIdentifierLookupCandidates(
  a: RankedIdentifierLookupCandidate,
  b: RankedIdentifierLookupCandidate
): number {
  const provenanceDiff =
    PROVENANCE_PRIORITY[b.record.provenance] -
    PROVENANCE_PRIORITY[a.record.provenance];
  if (provenanceDiff !== 0) return provenanceDiff;

  const aHasVerified = a.verifiedAtMs !== null ? 1 : 0;
  const bHasVerified = b.verifiedAtMs !== null ? 1 : 0;
  if (bHasVerified !== aHasVerified) {
    return bHasVerified - aHasVerified;
  }
  if (
    a.verifiedAtMs !== null &&
    b.verifiedAtMs !== null &&
    b.verifiedAtMs !== a.verifiedAtMs
  ) {
    return b.verifiedAtMs - a.verifiedAtMs;
  }

  const aHasCreated = a.createdAtMs !== null ? 1 : 0;
  const bHasCreated = b.createdAtMs !== null ? 1 : 0;
  if (bHasCreated !== aHasCreated) {
    return bHasCreated - aHasCreated;
  }
  if (
    a.createdAtMs !== null &&
    b.createdAtMs !== null &&
    a.createdAtMs !== b.createdAtMs
  ) {
    return a.createdAtMs - b.createdAtMs;
  }

  return compareAsciiAsc(a.record.id, b.record.id);
}

function sortByProvenanceDesc<
  T extends {
    readonly id: string;
    readonly provenance: ProductOriginProvenance;
  },
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const provenanceDiff =
      PROVENANCE_PRIORITY[b.provenance] - PROVENANCE_PRIORITY[a.provenance];
    if (provenanceDiff !== 0) return provenanceDiff;
    return compareAsciiAsc(a.id, b.id);
  });
}

function readOwnEnvString(
  env: Readonly<Record<string, string | undefined>>,
  key: string
): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(env, key)) return undefined;
  const value = env[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const DEFAULT_DOS_CHAIN_ID: DosChainId = 7979;

/**
 * Resolves the target DOS Chain ID for server attestation lookups.
 * Always forces Mainnet (`7979`) in Production (`VERCEL_ENV === 'production'`,
 * or `APP_ENV === 'production'` when `VERCEL_ENV` is unset) so Testnet (`3939`)
 * rows in the shared `rate.product_attestations` table never leak onto
 * Production `rate.vn` even if `NEXT_PUBLIC_DOS_CHAIN_ID` or `DOS_CHAIN_ID`
 * is misconfigured. Non-production environments can opt into Testnet via
 * `DOS_CHAIN_ID=3939` (or `testnet`) or `NEXT_PUBLIC_DOS_CHAIN_ID=3939`.
 */
export function resolveTargetDosChainId(
  env: Readonly<Record<string, string | undefined>> = process.env
): DosChainId {
  const vercelEnv = readOwnEnvString(env, 'VERCEL_ENV')?.toLowerCase();
  const appEnv = readOwnEnvString(env, 'APP_ENV')?.toLowerCase();
  if (
    vercelEnv === 'production' ||
    (vercelEnv === undefined && appEnv === 'production')
  ) {
    return DEFAULT_DOS_CHAIN_ID;
  }

  const raw =
    readOwnEnvString(env, 'DOS_CHAIN_ID') ??
    readOwnEnvString(env, 'NEXT_PUBLIC_DOS_CHAIN_ID');
  if (raw) {
    const normalized = raw.toLowerCase();
    if (normalized === '3939' || normalized === 'testnet') {
      return 3939;
    }
    if (normalized === '7979' || normalized === 'mainnet') {
      return 7979;
    }
  }
  return DEFAULT_DOS_CHAIN_ID;
}

export interface SelectLatestAttestationOptions {
  readonly nowMs?: number;
  readonly preferredChainId?: DosChainId;
  readonly strictChainFilter?: boolean;
}

export function selectLatestAttestationSummary(
  rows: readonly unknown[],
  nowMsOrOptions: number | SelectLatestAttestationOptions = Date.now()
): ProductAttestationSummary | null {
  const nowMs =
    typeof nowMsOrOptions === 'number'
      ? nowMsOrOptions
      : (nowMsOrOptions.nowMs ?? Date.now());
  const preferredChainId: DosChainId =
    typeof nowMsOrOptions === 'number'
      ? DEFAULT_DOS_CHAIN_ID
      : (nowMsOrOptions.preferredChainId ?? DEFAULT_DOS_CHAIN_ID);
  const strictChainFilter =
    typeof nowMsOrOptions === 'number'
      ? false
      : (nowMsOrOptions.strictChainFilter ?? false);

  const candidates: Array<{
    readonly summary: ProductAttestationSummary;
    readonly createdAtMs: number;
  }> = [];

  for (const raw of rows) {
    const summary = normalizeProductAttestationSummary(raw, nowMs);
    if (!summary) continue;
    if (strictChainFilter && summary.chainId !== preferredChainId) {
      continue;
    }
    let createdAtMs = 0;
    if (raw && typeof raw === 'object') {
      const rawCreatedAt = (raw as Record<string, unknown>).created_at;
      if (typeof rawCreatedAt === 'string') {
        const parsed = Date.parse(rawCreatedAt);
        if (Number.isFinite(parsed) && parsed > 0) {
          createdAtMs = parsed;
        }
      }
    }
    candidates.push({ summary, createdAtMs });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aPreferred = a.summary.chainId === preferredChainId ? 1 : 0;
    const bPreferred = b.summary.chainId === preferredChainId ? 1 : 0;
    if (bPreferred !== aPreferred) {
      return bPreferred - aPreferred;
    }
    if (b.summary.chainId !== a.summary.chainId) {
      return b.summary.chainId - a.summary.chainId;
    }
    if (b.createdAtMs !== a.createdAtMs) {
      return b.createdAtMs - a.createdAtMs;
    }
    const prioDiff =
      ATTESTATION_STATUS_PRIORITY[b.summary.status] -
      ATTESTATION_STATUS_PRIORITY[a.summary.status];
    if (prioDiff !== 0) return prioDiff;
    return b.summary.attestationUid.localeCompare(a.summary.attestationUid);
  });

  return candidates[0]?.summary ?? null;
}

interface OptionalOriginQueryResult<T> {
  readonly value: T | null;
  readonly cacheable: boolean;
}

interface ProductOriginProfileFetchResult {
  readonly profile: ProductOriginProfile;
  readonly cacheable: boolean;
  readonly degraded: boolean;
}

export interface ProductOriginProfileResult {
  readonly profile: ProductOriginProfile;
  readonly degraded: boolean;
}

/**
 * Fetches the latest non-PII DOS Chain attestation summary for a master
 * product from `rate.product_attestations`, filtered to the environment's
 * target chain (`7979` Mainnet by default).
 *
 * Isolated missing-table resilience: if `rate.product_attestations` has not
 * rolled out yet (`PGRST205` / `42P01`), arms ONLY
 * `originAttestationsSchemaMissingUntilMs` and returns `{ value: null, cacheable: true }`
 * so primary origin data stays cacheable while the optional table rolls out.
 * Transient / non-schema errors return `{ value: null, cacheable: false }` so
 * partial table outages bypass the 300s Data Cache.
 */
async function fetchLatestProductAttestation(
  client: RateSchemaClient,
  masterProductId: string | null,
  targetChainId: DosChainId = resolveTargetDosChainId()
): Promise<OptionalOriginQueryResult<ProductAttestationSummary>> {
  if (!masterProductId || isOriginAttestationsSchemaMissingCached()) {
    return { value: null, cacheable: true };
  }

  try {
    const rawRes: unknown = await client
      .from('product_attestations')
      .select(ATTESTATION_SELECT_COLUMNS)
      .eq('master_product_id', masterProductId)
      .eq('chain_id', targetChainId)
      .order('created_at', { ascending: false })
      .order('attestation_uid', { ascending: false })
      .limit(MAX_ATTESTATIONS_PER_PRODUCT);

    const parsed = parseQueryEnvelope(rawRes);
    if (!parsed.ok) {
      log.warn('product_attestations query returned malformed envelope', {
        masterProductId,
        chainId: targetChainId,
        reason: parsed.reason,
      });
      return { value: null, cacheable: false };
    }

    if (parsed.error) {
      const schemaMissing = isOriginSchemaMissingError(
        parsed.error,
        parsed.rawStatus
      );
      if (schemaMissing) {
        markOriginAttestationsSchemaMissing();
      }
      log.warn(
        schemaMissing
          ? 'product_attestations schema unavailable'
          : 'product_attestations query failed',
        {
          masterProductId,
          chainId: targetChainId,
          error: serializeError(parsed.error),
        }
      );
      return { value: null, cacheable: schemaMissing };
    }

    if (isErrorlessFailureStatus(parsed.status) || !safeIsArray(parsed.data)) {
      log.warn('product_attestations query degraded without error payload', {
        masterProductId,
        chainId: targetChainId,
        status: parsed.status,
      });
      return { value: null, cacheable: false };
    }

    if (parsed.data.length === 0) {
      return { value: null, cacheable: true };
    }

    return {
      value: selectLatestAttestationSummary(parsed.data as unknown[], {
        preferredChainId: targetChainId,
        strictChainFilter: true,
      }),
      cacheable: true,
    };
  } catch (error) {
    const schemaMissing = isOriginSchemaMissingError(error);
    if (schemaMissing) {
      markOriginAttestationsSchemaMissing();
    }
    log.warn(
      schemaMissing
        ? 'product_attestations schema unavailable'
        : 'product_attestations query failed',
      {
        masterProductId,
        chainId: targetChainId,
        error: serializeError(error),
      }
    );
    return { value: null, cacheable: schemaMissing };
  }
}

function parseStrictIso2Country(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return ISO2_COUNTRY_RE.test(value) ? value : null;
}

function parseStrictIso2CountryList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const limit = Math.min(value.length, MAX_CONFLICTING_COUNTRIES_SCAN);
  for (let i = 0; i < limit; i += 1) {
    if (!Object.hasOwn(value, i)) continue;
    const code = parseStrictIso2Country(value[i]);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
    if (out.length >= MAX_CONFLICTING_COUNTRIES) break;
  }
  return out.sort(compareAsciiAsc);
}

function parseNonNegativeIntegerCount(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000) {
      return 0;
    }
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d{1,7}$/.test(trimmed)) return 0;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 1_000_000
      ? parsed
      : 0;
  }
  return 0;
}

/**
 * Strictly validates and normalizes a row from `rate.product_origin_profiles`
 * (DOS/Rate#4419, paired with DOS/DOS.Me#3059).
 *
 * Fail-closed invariants:
 * - `country_of_origin` MUST match strict uppercase ISO-2 (`^[A-Z]{2}$`).
 * - Never emits a `countryOfOrigin` when `origin_status !== 'resolved'`.
 * - Rejects `resolved` rows whose `country_of_origin` is null or invalid ISO-2.
 */
export function normalizeOriginProfileRow(
  raw: unknown
): StandaloneOriginProfileRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;

  const rawMasterId = readOwnProperty(row, 'master_product_id');
  if (!isValidUuid(rawMasterId)) return null;
  const masterProductId = rawMasterId.trim().toLowerCase();

  const rawStatus = sanitizeText(readOwnProperty(row, 'origin_status'), 32);
  if (!rawStatus || !ORIGIN_STATUS_SET.has(rawStatus)) {
    return null;
  }
  const originStatus = rawStatus as ProductOriginStatus;

  const rawProvenance =
    sanitizeText(readOwnProperty(row, 'provenance'), 32) ?? 'open_catalog';
  const provenance: ProductOriginProvenance = PROVENANCE_SET.has(rawProvenance)
    ? (rawProvenance as ProductOriginProvenance)
    : 'open_catalog';

  const sourceUrl = sanitizeExternalHttpUrl(readOwnProperty(row, 'source_url'));
  const sourceListingCount = parseNonNegativeIntegerCount(
    readOwnProperty(row, 'source_listing_count')
  );
  const verifiedAt = sanitizeText(readOwnProperty(row, 'verified_at'), 64);

  if (originStatus === 'resolved') {
    const countryOfOrigin = parseStrictIso2Country(
      readOwnProperty(row, 'country_of_origin')
    );
    if (!countryOfOrigin) {
      return null;
    }
    return {
      masterProductId,
      countryOfOrigin,
      originStatus: 'resolved',
      conflictingCountries: [],
      provenance,
      sourceUrl,
      sourceListingCount,
      verifiedAt,
    };
  }

  if (originStatus === 'conflicted') {
    const conflictingCountries = parseStrictIso2CountryList(
      readOwnProperty(row, 'conflicting_countries')
    );
    return {
      masterProductId,
      countryOfOrigin: null,
      originStatus: 'conflicted',
      conflictingCountries,
      provenance,
      sourceUrl,
      sourceListingCount,
      verifiedAt,
    };
  }

  return {
    masterProductId,
    countryOfOrigin: null,
    originStatus: 'unknown',
    conflictingCountries: [],
    provenance,
    sourceUrl,
    sourceListingCount,
    verifiedAt,
  };
}

/**
 * Resolves the canonical manufacturing origin to display on a product detail
 * page with clear precedence and fail-closed conflict handling (DOS/Rate#4419,
 * DOS/Rate#4428):
 *
 * 1. Authoritative identifier-backed origin (`brand_official` or
 *    `regulatory_registry`) with a non-empty `countryOfOrigin`.
 * 2. Standalone `rate.product_origin_profiles` row, only when no higher-trust
 *    identifier with origin exists (`PROVENANCE_PRIORITY[standalone.provenance]
 *    >= PROVENANCE_PRIORITY[identifiersWithOrigin[0].provenance]`):
 *    - `origin_status === 'resolved'` with strict uppercase ISO-2 code ->
 *      resolved master-level origin.
 *    - `origin_status === 'conflicted'` -> fail-closed `conflicted` state
 *      (`countryOfOrigin: null`), blocking fall-through to equal- or
 *      lower-trust identifiers without hiding higher-trust
 *      `authorized_distributor` or `community_verified` identifier origins.
 *    - `origin_status === 'unknown'` -> falls through to Step 3.
 * 3. Remaining identifier-backed origin (`authorized_distributor` >
 *    `community_verified` > `open_catalog`) with a non-empty `countryOfOrigin`.
 */
export function resolveCanonicalDisplayOrigin(
  profile: ProductOriginProfile | null | undefined
): CanonicalDisplayOrigin | null {
  if (!profile) return null;

  const identifiersWithOrigin = sortByProvenanceDesc(
    profile.identifiers.filter(
      (item) => sanitizeText(item.countryOfOrigin, 64) !== null
    )
  );

  // 1. Authoritative identifier-backed origin (brand_official / regulatory_registry)
  const authoritativeId = identifiersWithOrigin.find((item) =>
    AUTHORITATIVE_IDENTIFIER_PROVENANCES.has(item.provenance)
  );
  if (authoritativeId) {
    const country = sanitizeText(authoritativeId.countryOfOrigin, 64);
    if (country) {
      return {
        status: 'resolved',
        countryOfOrigin: country,
        provenance: authoritativeId.provenance,
        source: 'identifier',
        sourceUrl: authoritativeId.sourceUrl,
        sourceListingCount: null,
        verifiedAt: authoritativeId.verifiedAt,
        conflictingCountries: [],
      };
    }
  }

  // 2. Standalone master-level product_origin_profiles row (only when its
  //    provenance is at least as trustworthy as the top identifier with origin)
  const topIdentifier = identifiersWithOrigin[0];
  const standalone = profile.originProfile ?? null;
  if (
    standalone &&
    (!topIdentifier ||
      PROVENANCE_PRIORITY[standalone.provenance] >=
        PROVENANCE_PRIORITY[topIdentifier.provenance])
  ) {
    if (standalone.originStatus === 'resolved') {
      const strictCountry = parseStrictIso2Country(standalone.countryOfOrigin);
      if (strictCountry) {
        return {
          status: 'resolved',
          countryOfOrigin: strictCountry,
          provenance: standalone.provenance,
          source: 'origin_profile',
          sourceUrl: standalone.sourceUrl,
          sourceListingCount: standalone.sourceListingCount,
          verifiedAt: standalone.verifiedAt,
          conflictingCountries: [],
        };
      }
    } else if (standalone.originStatus === 'conflicted') {
      return {
        status: 'conflicted',
        countryOfOrigin: null,
        provenance: standalone.provenance,
        source: 'origin_profile',
        sourceUrl: standalone.sourceUrl,
        sourceListingCount: standalone.sourceListingCount,
        verifiedAt: standalone.verifiedAt,
        conflictingCountries: parseStrictIso2CountryList(
          standalone.conflictingCountries
        ),
      };
    }
  }

  // 3. Remaining identifier-backed origin (authorized_distributor / community_verified / open_catalog)
  if (topIdentifier) {
    const country = sanitizeText(topIdentifier.countryOfOrigin, 64);
    if (country) {
      return {
        status: 'resolved',
        countryOfOrigin: country,
        provenance: topIdentifier.provenance,
        source: 'identifier',
        sourceUrl: topIdentifier.sourceUrl,
        sourceListingCount: null,
        verifiedAt: topIdentifier.verifiedAt,
        conflictingCountries: [],
      };
    }
  }

  return null;
}

/**
 * Returns true when `ProductOriginRegulatorySection` renders a structured
 * origin (either `resolved` or fail-closed `conflicted`) for the product,
 * allowing PDV spec tables to omit the redundant plain `origin_country`
 * custom-field row. Returns `false` when `originProfile` is absent, `unknown`,
 * or unavailable pre-rollout (`PGRST205`) and no identifier carries origin.
 */
export function hasStructuredDisplayOrigin(
  profile: ProductOriginProfile | null | undefined
): boolean {
  return resolveCanonicalDisplayOrigin(profile) !== null;
}

/**
 * Fetches the standalone master-level origin profile from
 * `rate.product_origin_profiles` (DOS/Rate#4419, paired with DOS/DOS.Me#3059).
 *
 * Isolated missing-table resilience: if `rate.product_origin_profiles` has not
 * rolled out yet (`PGRST205` / `42P01`), arms ONLY
 * `originProfilesSchemaMissingUntilMs` and returns `null` without affecting
 * `product_identifiers`, `product_certifications`, or `product_attestations`.
 * Column-drift errors (`42703`, `PGRST204`) are NOT swallowed into the
 * missing-table TTL and are logged at `error` level for visibility.
 */
async function fetchStandaloneOriginProfile(
  client: RateSchemaClient,
  masterProductId: string | null
): Promise<OptionalOriginQueryResult<StandaloneOriginProfileRecord>> {
  if (!masterProductId || isOriginProfilesSchemaMissingCached()) {
    return { value: null, cacheable: true };
  }

  try {
    const rawRes: unknown = await (
      client as unknown as RateOriginProfilesTableClient
    )
      .from('product_origin_profiles')
      .select(ORIGIN_PROFILE_SELECT_COLUMNS)
      .eq('master_product_id', masterProductId)
      .limit(1);

    const parsed = parseQueryEnvelope(rawRes);
    if (!parsed.ok) {
      log.error('product_origin_profiles query returned malformed envelope', {
        masterProductId,
        reason: parsed.reason,
      });
      return { value: null, cacheable: false };
    }

    if (parsed.error) {
      const schemaMissing = isOriginSchemaMissingError(
        parsed.error,
        parsed.rawStatus
      );
      if (schemaMissing) {
        markOriginProfilesSchemaMissing();
        log.warn('product_origin_profiles schema unavailable', {
          masterProductId,
          error: serializeError(parsed.error),
        });
      } else {
        log.error('product_origin_profiles query failed', {
          masterProductId,
          error: serializeError(parsed.error),
        });
      }
      return { value: null, cacheable: schemaMissing };
    }

    if (isErrorlessFailureStatus(parsed.status) || !safeIsArray(parsed.data)) {
      log.error(
        'product_origin_profiles query degraded without error payload',
        {
          masterProductId,
          status: parsed.status,
        }
      );
      return { value: null, cacheable: false };
    }

    if (parsed.data.length === 0) {
      return { value: null, cacheable: true };
    }

    const normalized = normalizeOriginProfileRow(parsed.data[0]);
    if (!normalized || normalized.masterProductId !== masterProductId) {
      return { value: null, cacheable: true };
    }
    return { value: normalized, cacheable: true };
  } catch (error) {
    const schemaMissing = isOriginSchemaMissingError(error);
    if (schemaMissing) {
      markOriginProfilesSchemaMissing();
      log.warn('product_origin_profiles schema unavailable', {
        masterProductId,
        error: serializeError(error),
      });
    } else {
      log.error('product_origin_profiles query failed', {
        masterProductId,
        error: serializeError(error),
      });
    }
    return { value: null, cacheable: schemaMissing };
  }
}

async function fetchProductOriginProfileWithCacheability(
  masterId: string | null,
  itemId: string | null,
  clientOverride?: RateSchemaClient
): Promise<ProductOriginProfileFetchResult> {
  if (isOriginSchemaMissingCached() || isOriginCertsSchemaMissingCached()) {
    return {
      profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
      cacheable: false,
      degraded: false,
    };
  }

  let client: RateSchemaClient;
  try {
    client = clientOverride ?? getRateClient();
  } catch (error) {
    log.warn('getProductOriginProfile rate client unavailable', {
      masterProductId: masterId,
      itemId,
      error: serializeError(error),
    });
    return {
      profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
      cacheable: false,
      degraded: true,
    };
  }

  try {
    const idQuery = client
      .from('product_identifiers')
      .select(IDENTIFIER_SELECT_COLUMNS)
      .order('verified_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(MAX_IDENTIFIERS_PER_PRODUCT);

    const certQuery = client
      .from('product_certifications')
      .select(CERTIFICATION_SELECT_COLUMNS)
      .limit(MAX_CERTIFICATIONS_PER_PRODUCT);

    if (masterId && itemId) {
      idQuery.or(`master_product_id.eq.${masterId},item_id.eq.${itemId}`);
      certQuery.or(`master_product_id.eq.${masterId},item_id.eq.${itemId}`);
    } else if (masterId) {
      idQuery.eq('master_product_id', masterId);
      certQuery.eq('master_product_id', masterId);
    } else if (itemId) {
      idQuery.eq('item_id', itemId);
      certQuery.eq('item_id', itemId);
    }

    const [idRawRes, certRawRes, attestationResult, originProfileResult] =
      await Promise.all([
        idQuery,
        certQuery,
        fetchLatestProductAttestation(client, masterId),
        fetchStandaloneOriginProfile(client, masterId),
      ]);

    const idParsed = parseQueryEnvelope(idRawRes);
    const certParsed = parseQueryEnvelope(certRawRes);

    const idMissing = Boolean(
      idParsed.ok &&
      idParsed.error &&
      isOriginSchemaMissingError(idParsed.error, idParsed.rawStatus)
    );
    const certMissing = Boolean(
      certParsed.ok &&
      certParsed.error &&
      isOriginSchemaMissingError(certParsed.error, certParsed.rawStatus)
    );
    const idUnexpectedError = !idParsed.ok
      ? { message: idParsed.reason }
      : idParsed.error && !idMissing
        ? idParsed.error
        : !idParsed.error &&
            (isErrorlessFailureStatus(idParsed.status) ||
              !safeIsArray(idParsed.data))
          ? {
              message: isErrorlessFailureStatus(idParsed.status)
                ? `HTTP ${idParsed.status}`
                : 'Unexpected non-array product_identifiers payload',
            }
          : null;
    const certUnexpectedError = !certParsed.ok
      ? { message: certParsed.reason }
      : certParsed.error && !certMissing
        ? certParsed.error
        : !certParsed.error &&
            (isErrorlessFailureStatus(certParsed.status) ||
              !safeIsArray(certParsed.data))
          ? {
              message: isErrorlessFailureStatus(certParsed.status)
                ? `HTTP ${certParsed.status}`
                : 'Unexpected non-array product_certifications payload',
            }
          : null;

    if (idUnexpectedError || certUnexpectedError) {
      log.error('getProductOriginProfile query failed', {
        masterProductId: masterId,
        itemId,
        ...(idUnexpectedError
          ? { identifiersError: serializeError(idUnexpectedError) }
          : {}),
        ...(certUnexpectedError
          ? { certificationsError: serializeError(certUnexpectedError) }
          : {}),
      });
    }

    if (idMissing) {
      markOriginSchemaMissing();
    }
    if (certMissing) {
      markOriginCertsSchemaMissing();
    }
    if (idMissing || certMissing) {
      return {
        profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
        cacheable: false,
        degraded: Boolean(idUnexpectedError || certUnexpectedError),
      };
    }

    if (idUnexpectedError || certUnexpectedError) {
      // Degrade gracefully with schemaReady: false so DB outages or RLS
      // regressions stay observable instead of looking like empty product data.
      return {
        profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
        cacheable: false,
        degraded: true,
      };
    }

    const idRows =
      idParsed.ok && safeIsArray(idParsed.data) ? idParsed.data : [];
    const certRows =
      certParsed.ok && safeIsArray(certParsed.data) ? certParsed.data : [];

    const identifiers = sortByProvenanceDesc(
      dedupeById(
        idRows
          .map(normalizeIdentifierRow)
          .filter((row): row is ProductIdentifierRecord => row !== null)
      )
    );

    const todayVn = getTodayIsoDateVn();
    const certifications = sortByProvenanceDesc(
      dedupeById(
        certRows
          .map((row) => normalizeCertificationRow(row, todayVn))
          .filter((row): row is ProductCertificationRecord => row !== null)
      )
    );

    const cacheable =
      attestationResult.cacheable && originProfileResult.cacheable;
    return {
      profile: {
        identifiers,
        certifications,
        attestation: attestationResult.value,
        originProfile: originProfileResult.value,
        schemaReady: true,
      },
      cacheable,
      degraded: !cacheable,
    };
  } catch (error) {
    if (isOriginSchemaMissingError(error)) {
      markOriginSchemaMissing();
      return {
        profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
        cacheable: false,
        degraded: false,
      };
    }
    log.error('getProductOriginProfile unexpected error', {
      masterProductId: masterId,
      itemId,
      error: serializeError(error),
    });
    return {
      profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
      cacheable: false,
      degraded: true,
    };
  }
}

export const PRODUCT_ORIGIN_CACHE_REVALIDATE_SEC = 1800;

class OriginProfileNotCacheableError extends Error {
  readonly fallback: ProductOriginProfile;
  readonly degraded: boolean;

  constructor(
    fallback: ProductOriginProfile = EMPTY_PRODUCT_ORIGIN_PROFILE,
    degraded = true
  ) {
    super('Product origin profile is unavailable for cross-request caching');
    this.name = 'OriginProfileNotCacheableError';
    this.fallback = fallback;
    this.degraded = degraded;
  }
}

async function fetchCacheableProductOriginProfile(
  masterId: string | null,
  itemId: string | null
): Promise<ProductOriginProfile> {
  const { profile, cacheable, degraded } =
    await fetchProductOriginProfileWithCacheability(masterId, itemId);
  if (!profile.schemaReady || !cacheable) {
    // Fail-closed: throw a sentinel error carrying the live fallback so
    // Next.js Data Cache never caches transient DB errors, partial optional
    // table outages (product_origin_profiles / product_attestations),
    // unavailable clients, or 60s missing-table states for the 300s
    // cross-request revalidate window (DOS/Rate#4504, #4514).
    throw new OriginProfileNotCacheableError(profile, degraded);
  }
  return profile;
}

async function readCachedProductOriginProfileResult(
  masterId: string | null,
  itemId: string | null,
  cacheWrapper: typeof withRateDataCache = withRateDataCache
): Promise<ProductOriginProfileResult> {
  // Preserve 60s missing-table short-circuit before entering Data Cache.
  if (isOriginSchemaMissingCached() || isOriginCertsSchemaMissingCached()) {
    return { profile: EMPTY_PRODUCT_ORIGIN_PROFILE, degraded: false };
  }

  const keyParts = [
    'rate-product-origin-profile',
    masterId ?? 'none',
    itemId ?? 'none',
  ];
  const tags: string[] = [RATE_CACHE_TAGS.PRODUCTS];
  if (masterId) {
    tags.push(productCacheTag(masterId));
  } else if (itemId) {
    tags.push(productCacheTag(itemId));
  }

  try {
    const profile = await cacheWrapper(
      fetchCacheableProductOriginProfile,
      keyParts,
      {
        revalidate: PRODUCT_ORIGIN_CACHE_REVALIDATE_SEC,
        tags,
      }
    )(masterId, itemId);
    return { profile, degraded: false };
  } catch (error) {
    if (error instanceof OriginProfileNotCacheableError) {
      return { profile: error.fallback, degraded: error.degraded };
    }
    log.error('getProductOriginProfile cache wrapper failed', {
      masterProductId: masterId,
      itemId,
      error: serializeError(error),
    });
    return { profile: EMPTY_PRODUCT_ORIGIN_PROFILE, degraded: true };
  }
}

const getCachedProductOriginProfileResult = cache(
  (
    masterId: string | null,
    itemId: string | null
  ): Promise<ProductOriginProfileResult> =>
    readCachedProductOriginProfileResult(masterId, itemId)
);

/**
 * Result-bearing companion to `getProductOriginProfile` that distinguishes
 * genuine pre-rollout missing-table states (`degraded: false`) from transient
 * DB/client failures on primary or optional origin tables (`degraded: true`),
 * allowing CDN-facing routes to emit `Cache-Control: no-store` on degraded
 * reads without disabling caching before optional migrations roll out.
 */
export function getProductOriginProfileResult(params: {
  readonly masterProductId?: string | null;
  readonly itemId?: string | null;
  readonly client?: RateSchemaClient;
  readonly cacheWrapper?: typeof withRateDataCache;
}): Promise<ProductOriginProfileResult> {
  const masterId = isValidUuid(params.masterProductId)
    ? params.masterProductId.trim().toLowerCase()
    : null;
  const itemId = isValidUuid(params.itemId)
    ? params.itemId.trim().toLowerCase()
    : null;

  if (!masterId && !itemId) {
    return Promise.resolve({
      profile: {
        identifiers: [],
        certifications: [],
        attestation: null,
        originProfile: null,
        schemaReady: true,
      },
      degraded: false,
    });
  }

  if (params.client) {
    return fetchProductOriginProfileWithCacheability(
      masterId,
      itemId,
      params.client
    ).then(({ profile, degraded }) => ({ profile, degraded }));
  }

  if (params.cacheWrapper) {
    return readCachedProductOriginProfileResult(
      masterId,
      itemId,
      params.cacheWrapper
    );
  }

  return getCachedProductOriginProfileResult(masterId, itemId);
}

/**
 * Fetches SKU identifiers, standalone master-level origin profiles, DOS Chain
 * attestations, and Vietnam regulatory certifications for a product by
 * `masterProductId` and optional `itemId`.
 *
 * Pre-rollout safe and cached across requests (DOS/Rate#4504):
 * - Default-client public reads are deduplicated per render via `React.cache`
 *   and cached across requests via `withRateDataCache` (`revalidate: 1800`,
 *   tagged with `RATE_CACHE_TAGS.PRODUCTS` and `productCacheTag(masterId)`).
 * - Transient DB errors and genuine missing-relation errors (`PGRST205` /
 *   `42P01`) are never stored in the 300s Data Cache; missing-schema state
 *   stays on the 60s (`ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS`) in-memory TTL.
 * - Calls with an explicit injected `client` bypass caches for test isolation.
 */
export function getProductOriginProfile(params: {
  readonly masterProductId?: string | null;
  readonly itemId?: string | null;
  readonly client?: RateSchemaClient;
  readonly cacheWrapper?: typeof withRateDataCache;
}): Promise<ProductOriginProfile> {
  return getProductOriginProfileResult(params).then((res) => res.profile);
}

/**
 * Looks up a published Rate master product by a normalized retail GTIN/EAN/UPC
 * barcode. Returns ratings strictly on the 5-star scale.
 *
 * Pre-rollout safe: returns `{ matched: false, schemaReady: false }` when the
 * origin tables do not yet exist in the database, sharing the 60s missing-table
 * TTL short-circuit cache with `getProductOriginProfile`.
 */
export async function lookupMasterProductByGtin(
  rawGtin: string,
  options?: {
    readonly client?: RateSchemaClient;
    readonly onCacheability?: (cacheable: boolean) => void;
  }
): Promise<GtinCatalogLookupResult | null> {
  const validated = normalizeGtinQuery(rawGtin);
  if (!validated.ok) return null;

  if (isOriginSchemaMissingCached()) {
    return {
      matched: false,
      schemaReady: false,
      gtin: validated.normalized,
      gtinKind: validated.kind,
      match: null,
    };
  }

  let client: RateSchemaClient;
  try {
    client = options?.client ?? getRateClient();
  } catch (error) {
    const serialized = serializeError(error);
    log.warn('lookupMasterProductByGtin rate client unavailable', {
      gtinKind: validated.kind,
      error: serialized,
    });
    options?.onCacheability?.(false);
    throw new RateDataUnavailableError('rate client', {
      message:
        typeof serialized.message === 'string' && serialized.message.length > 0
          ? serialized.message
          : 'Rate client unavailable',
    });
  }

  let alreadyClassifiedAsOutage = false;
  try {
    const idRawRes: unknown = await client
      .from('product_identifiers')
      .select(IDENTIFIER_SELECT_COLUMNS)
      .in('identifier_type', [...GTIN_IDENTIFIER_TYPES])
      .in('normalized_value', [...validated.candidateNormalizedValues])
      .order('verified_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(MAX_GTIN_LOOKUP_CANDIDATES);

    const idParsed = parseQueryEnvelope(idRawRes);
    if (!idParsed.ok) {
      alreadyClassifiedAsOutage = true;
      throw new RateDataUnavailableError('product_identifiers', {
        message: idParsed.reason,
      });
    }
    if (idParsed.error) {
      if (isOriginSchemaMissingError(idParsed.error, idParsed.rawStatus)) {
        markOriginSchemaMissing();
        log.warn('lookupMasterProductByGtin origin schema unavailable', {
          gtinKind: validated.kind,
          error: serializeError(idParsed.error),
        });
        return {
          matched: false,
          schemaReady: false,
          gtin: validated.normalized,
          gtinKind: validated.kind,
          match: null,
        };
      }
      alreadyClassifiedAsOutage = true;
      const effectiveIdStatus = resolveEffectiveErrorStatus(
        idParsed.error,
        idParsed.rawStatus
      );
      if (!effectiveIdStatus.ok || effectiveIdStatus.hasDisallowedStatus) {
        throw new RateDataUnavailableError('product_identifiers', {
          message:
            effectiveIdStatus.ok && effectiveIdStatus.status !== undefined
              ? `HTTP ${effectiveIdStatus.status}`
              : 'Invalid query response HTTP status',
        });
      }
      throw idParsed.error;
    }
    if (
      isErrorlessFailureStatus(idParsed.status) ||
      !safeIsArray(idParsed.data)
    ) {
      alreadyClassifiedAsOutage = true;
      throw new RateDataUnavailableError('product_identifiers', {
        message: isErrorlessFailureStatus(idParsed.status)
          ? `HTTP ${idParsed.status}`
          : 'Unexpected non-array product_identifiers payload',
      });
    }

    const rankedCandidates: RankedIdentifierLookupCandidate[] = [];
    for (const rawRow of idParsed.data) {
      const record = normalizeIdentifierRow(rawRow);
      if (!record) continue;
      const createdAtMs =
        rawRow && typeof rawRow === 'object'
          ? parseIsoTimestampMs((rawRow as Record<string, unknown>).created_at)
          : null;
      rankedCandidates.push({
        record,
        verifiedAtMs: parseIsoTimestampMs(record.verifiedAt),
        createdAtMs,
      });
    }
    const candidates = rankedCandidates
      .sort(compareIdentifierLookupCandidates)
      .map((entry) => entry.record);

    if (candidates.length === 0) {
      return {
        matched: false,
        schemaReady: true,
        gtin: validated.normalized,
        gtinKind: validated.kind,
        match: null,
      };
    }

    const uniqueMasterIds = [
      ...new Set(candidates.map((row) => row.masterProductId)),
    ];

    const mpRawRes: unknown = await client
      .from('master_products')
      .select(MASTER_PRODUCT_LOOKUP_COLUMNS)
      .in('id', uniqueMasterIds)
      .eq('status', 'published')
      .limit(uniqueMasterIds.length);

    const mpParsed = parseQueryEnvelope(mpRawRes);
    if (!mpParsed.ok) {
      alreadyClassifiedAsOutage = true;
      throw new RateDataUnavailableError('master_products', {
        message: mpParsed.reason,
      });
    }
    if (mpParsed.error) {
      alreadyClassifiedAsOutage = true;
      const effectiveMpStatus = resolveEffectiveErrorStatus(
        mpParsed.error,
        mpParsed.rawStatus
      );
      if (!effectiveMpStatus.ok || effectiveMpStatus.hasDisallowedStatus) {
        throw new RateDataUnavailableError('master_products', {
          message:
            effectiveMpStatus.ok && effectiveMpStatus.status !== undefined
              ? `HTTP ${effectiveMpStatus.status}`
              : 'Invalid query response HTTP status',
        });
      }
      throw mpParsed.error;
    }
    if (
      isErrorlessFailureStatus(mpParsed.status) ||
      !safeIsArray(mpParsed.data)
    ) {
      alreadyClassifiedAsOutage = true;
      throw new RateDataUnavailableError('master_products', {
        message: isErrorlessFailureStatus(mpParsed.status)
          ? `HTTP ${mpParsed.status}`
          : 'Unexpected non-array master_products payload',
      });
    }

    const publishedById = new Map<string, MasterProduct>();
    for (const rawRow of mpParsed.data) {
      if (!rawRow || typeof rawRow !== 'object') continue;
      const row = rawRow as unknown as MasterProduct;
      if (typeof row.id === 'string' && typeof row.slug === 'string') {
        publishedById.set(row.id, row);
      }
    }

    const matchedIdentifier = candidates.find((c) =>
      publishedById.has(c.masterProductId)
    );
    if (!matchedIdentifier) {
      return {
        matched: false,
        schemaReady: true,
        gtin: validated.normalized,
        gtinKind: validated.kind,
        match: null,
      };
    }

    const masterRow = publishedById.get(matchedIdentifier.masterProductId)!;

    // Fetch certifications, sibling identifiers, standalone origin profile,
    // and latest DOS Chain attestation in parallel gracefully (never fail
    // lookup if an optional table is missing or throws). Any transient
    // non-schema error marks the response non-cacheable so edge CDN never
    // caches an incomplete certifications list or partial origin precedence.
    // Deterministic verification_status + id ordering stabilizes truncation at
    // MAX_CERTIFICATIONS_PER_PRODUCT before provenance sorting.
    const certsPromise = (async (): Promise<{
      readonly value: ProductCertificationRecord[];
      readonly cacheable: boolean;
    }> => {
      if (isOriginCertsSchemaMissingCached()) {
        return { value: [], cacheable: true };
      }
      try {
        let certQuery = client
          .from('product_certifications')
          .select(CERTIFICATION_SELECT_COLUMNS);
        if (
          matchedIdentifier.itemId &&
          isValidUuid(matchedIdentifier.itemId) &&
          isValidUuid(masterRow.id)
        ) {
          certQuery = certQuery.or(
            `master_product_id.eq.${masterRow.id},item_id.eq.${matchedIdentifier.itemId}`
          );
        } else {
          certQuery = certQuery.eq('master_product_id', masterRow.id);
        }
        const certRawRes: unknown = await certQuery
          .order('verification_status')
          .order('id')
          .limit(MAX_CERTIFICATIONS_PER_PRODUCT);

        const certParsed = parseQueryEnvelope(certRawRes);
        if (!certParsed.ok) {
          log.warn(
            'lookupMasterProductByGtin certifications returned malformed envelope',
            {
              masterProductId: masterRow.id,
              reason: certParsed.reason,
            }
          );
          return { value: [], cacheable: false };
        }
        if (certParsed.error) {
          const certsSchemaMissing = isOriginSchemaMissingError(
            certParsed.error,
            certParsed.rawStatus
          );
          if (certsSchemaMissing) {
            markOriginCertsSchemaMissing();
          }
          log.warn(
            certsSchemaMissing
              ? 'lookupMasterProductByGtin certifications schema unavailable'
              : 'lookupMasterProductByGtin certifications query failed',
            {
              masterProductId: masterRow.id,
              error: serializeError(certParsed.error),
            }
          );
          return { value: [], cacheable: certsSchemaMissing };
        }
        if (
          isErrorlessFailureStatus(certParsed.status) ||
          !safeIsArray(certParsed.data)
        ) {
          log.warn(
            'lookupMasterProductByGtin certifications degraded without error payload',
            {
              masterProductId: masterRow.id,
              status: certParsed.status,
            }
          );
          return { value: [], cacheable: false };
        }
        const todayVn = getTodayIsoDateVn();
        return {
          value: sortByProvenanceDesc(
            dedupeById(
              certParsed.data
                .map((row) => normalizeCertificationRow(row, todayVn))
                .filter(
                  (row): row is ProductCertificationRecord => row !== null
                )
            )
          ),
          cacheable: true,
        };
      } catch (certError) {
        const certsSchemaMissing = isOriginSchemaMissingError(certError);
        if (certsSchemaMissing) {
          markOriginCertsSchemaMissing();
        }
        log.warn(
          certsSchemaMissing
            ? 'lookupMasterProductByGtin certifications schema unavailable'
            : 'lookupMasterProductByGtin certifications query failed',
          {
            masterProductId: masterRow.id,
            error: serializeError(certError),
          }
        );
        return { value: [], cacheable: certsSchemaMissing };
      }
    })();

    const siblingIdentifiersPromise = (async (): Promise<{
      readonly value: ProductIdentifierRecord[];
      readonly cacheable: boolean;
    }> => {
      try {
        const siblingRawRes: unknown = await client
          .from('product_identifiers')
          .select(IDENTIFIER_SELECT_COLUMNS)
          .eq('master_product_id', masterRow.id)
          .order('verified_at', { ascending: false, nullsFirst: false })
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .limit(MAX_IDENTIFIERS_PER_PRODUCT);

        const siblingParsed = parseQueryEnvelope(siblingRawRes);
        if (!siblingParsed.ok) {
          log.warn(
            'lookupMasterProductByGtin sibling identifiers returned malformed envelope',
            {
              masterProductId: masterRow.id,
              reason: siblingParsed.reason,
            }
          );
          return { value: [matchedIdentifier], cacheable: false };
        }
        if (siblingParsed.error) {
          const schemaMissing = isOriginSchemaMissingError(
            siblingParsed.error,
            siblingParsed.rawStatus
          );
          if (schemaMissing) {
            markOriginSchemaMissing();
          }
          log.warn(
            schemaMissing
              ? 'lookupMasterProductByGtin sibling identifiers schema unavailable'
              : 'lookupMasterProductByGtin sibling identifiers query failed',
            {
              masterProductId: masterRow.id,
              error: serializeError(siblingParsed.error),
            }
          );
          return { value: [matchedIdentifier], cacheable: schemaMissing };
        }
        if (
          isErrorlessFailureStatus(siblingParsed.status) ||
          !safeIsArray(siblingParsed.data)
        ) {
          log.warn(
            'lookupMasterProductByGtin sibling identifiers degraded without error payload',
            {
              masterProductId: masterRow.id,
              status: siblingParsed.status,
            }
          );
          return { value: [matchedIdentifier], cacheable: false };
        }

        const siblings = siblingParsed.data
          .map(normalizeIdentifierRow)
          .filter(
            (row): row is ProductIdentifierRecord =>
              row !== null && row.masterProductId === masterRow.id
          );

        return {
          value: dedupeById([matchedIdentifier, ...siblings]),
          cacheable: true,
        };
      } catch (siblingError) {
        const schemaMissing = isOriginSchemaMissingError(siblingError);
        if (schemaMissing) {
          markOriginSchemaMissing();
        }
        log.warn(
          schemaMissing
            ? 'lookupMasterProductByGtin sibling identifiers schema unavailable'
            : 'lookupMasterProductByGtin sibling identifiers query failed',
          {
            masterProductId: masterRow.id,
            error: serializeError(siblingError),
          }
        );
        return { value: [matchedIdentifier], cacheable: schemaMissing };
      }
    })();

    const normalizedMasterId = isValidUuid(masterRow.id)
      ? masterRow.id.trim().toLowerCase()
      : null;

    const [
      certsResult,
      siblingIdsResult,
      attestationResult,
      originProfileResult,
    ] = await Promise.all([
      certsPromise,
      siblingIdentifiersPromise,
      fetchLatestProductAttestation(client, normalizedMasterId),
      fetchStandaloneOriginProfile(client, normalizedMasterId),
    ]);
    const certifications = certsResult.value;
    const allMasterIdentifiers = siblingIdsResult.value;
    const attestation = attestationResult.value;
    const originProfile = originProfileResult.value;
    options?.onCacheability?.(
      certsResult.cacheable &&
        siblingIdsResult.cacheable &&
        attestationResult.cacheable &&
        originProfileResult.cacheable
    );
    const displayOrigin = resolveCanonicalDisplayOrigin({
      identifiers: allMasterIdentifiers,
      certifications,
      originProfile,
      attestation,
      schemaReady: true,
    });

    const categorySlug = getMasterProductCategorySlug(masterRow);
    const href = getMasterProductHref(masterRow);
    const thumbnailUrl = extractMasterProductThumbnailUrl(masterRow);
    const rawUserRating = resolveCompareEffectiveUserRating(masterRow);
    const userRating5 =
      rawUserRating > 0 ? displayedScore5(rawUserRating) : null;
    const expertRating5 = resolveCompareExpertRating5Shown(masterRow);
    const rawMinPrice = Number(masterRow.min_price);
    const minPriceVnd =
      Number.isFinite(rawMinPrice) && rawMinPrice > 0
        ? Math.round(rawMinPrice)
        : null;
    const merchantCount = extractMasterProductMerchantCount(masterRow);
    const rawReviews = Number(
      masterRow.authentic_review_count ?? masterRow.total_reviews ?? 0
    );
    const totalReviews =
      Number.isFinite(rawReviews) && rawReviews > 0
        ? Math.trunc(rawReviews)
        : 0;

    return {
      matched: true,
      schemaReady: true,
      gtin: validated.normalized,
      gtinKind: validated.kind,
      match: {
        masterProductId: masterRow.id,
        slug: masterRow.slug,
        name: masterRow.name,
        brand: sanitizeText(masterRow.brand, 120),
        categorySlug,
        href,
        thumbnailUrl,
        userRating5,
        expertRating5,
        totalReviews,
        minPriceVnd,
        merchantCount,
        matchedIdentifier,
        certifications,
        attestation,
        originProfile,
        displayOrigin,
      },
    };
  } catch (error) {
    if (!alreadyClassifiedAsOutage && isOriginSchemaMissingError(error)) {
      markOriginSchemaMissing();
      log.warn('lookupMasterProductByGtin origin schema unavailable', {
        gtinKind: validated.kind,
        error: serializeError(error),
      });
      return {
        matched: false,
        schemaReady: false,
        gtin: validated.normalized,
        gtinKind: validated.kind,
        match: null,
      };
    }
    log.error('lookupMasterProductByGtin query failed', {
      gtinKind: validated.kind,
      error: serializeError(error),
    });
    throw error;
  }
}

const ELECTRONICS_SLUGS: ReadonlySet<string> = new Set([
  'smartphones',
  'laptops',
  'tablets',
  'earbuds',
  'smartwatches',
  'cameras',
  'monitors',
]);

const APPLIANCE_SLUGS: ReadonlySet<string> = new Set([
  'tvs',
  'air-conditioners',
  'air-purifiers',
  'refrigerators',
  'washing-machines',
]);

/**
 * Returns a category-aware Vietnam Decree 43/2017 & 111/2021 packaging and
 * regulatory verification checklist for day-1 product pages (and fallback when
 * structured identifier/certification rows are not yet populated).
 */
export function getCategoryRegulatoryChecklist(
  categorySlug: string | null | undefined
): CategoryRegulatoryChecklist {
  const normalized =
    typeof categorySlug === 'string' ? categorySlug.trim().toLowerCase() : '';

  if (ELECTRONICS_SLUGS.has(normalized)) {
    return {
      profileKey: 'electronics',
      badgeKey: 'guideBadgeElectronics',
      itemKeys: [
        'guideElectronicsCrIct',
        'guideElectronicsMarketCode',
        'guideElectronicsSubLabel',
      ],
      portals: [
        {
          id: 'vnta',
          labelKey: 'portalVnta',
          url: 'https://vnta.gov.vn',
        },
      ],
    };
  }

  if (APPLIANCE_SLUGS.has(normalized)) {
    return {
      profileKey: 'appliances',
      badgeKey: 'guideBadgeAppliances',
      itemKeys: [
        'guideAppliancesEnergyLabel',
        'guideAppliancesCrSafety',
        'guideAppliancesSubLabel',
      ],
      portals: [
        {
          id: 'energy',
          labelKey: 'portalEnergy',
          url: 'https://tietkiemnangluong.com.vn',
        },
      ],
    };
  }

  if (normalized === 'supplements') {
    return {
      profileKey: 'supplements',
      badgeKey: 'guideBadgeSupplements',
      itemKeys: [
        'guideSupplementsAttp',
        'guideSupplementsSubLabel',
        'guideSupplementsLotExp',
      ],
      portals: [
        {
          id: 'vfa',
          labelKey: 'portalVfa',
          url: 'https://nghidinh15.vfa.gov.vn',
        },
      ],
    };
  }

  if (normalized === 'cosmetics') {
    return {
      profileKey: 'cosmetics',
      badgeKey: 'guideBadgeCosmetics',
      itemKeys: [
        'guideCosmeticsCbmp',
        'guideCosmeticsSubLabel',
        'guideCosmeticsBatchExp',
      ],
      portals: [
        {
          id: 'dav',
          labelKey: 'portalDav',
          url: 'https://dichvucong.dav.gov.vn',
        },
      ],
    };
  }

  if (normalized === 'mother-baby') {
    return {
      profileKey: 'mother_baby',
      badgeKey: 'guideBadgeMotherBaby',
      itemKeys: [
        'guideMotherBabyCrAttp',
        'guideMotherBabySubLabel',
        'guideMotherBabySeal',
      ],
      portals: [
        {
          id: 'vfa',
          labelKey: 'portalVfa',
          url: 'https://nghidinh15.vfa.gov.vn',
        },
        {
          id: 'tcvn',
          labelKey: 'portalTcvn',
          url: 'https://tcvn.gov.vn',
        },
      ],
    };
  }

  return {
    profileKey: 'general',
    badgeKey: 'guideBadgeGeneral',
    itemKeys: [
      'guideGeneralBarcode',
      'guideGeneralSubLabel',
      'guideGeneralDistributor',
    ],
    portals: [],
  };
}
