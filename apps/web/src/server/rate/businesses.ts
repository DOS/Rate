import 'server-only';
import { randomBytes } from 'node:crypto';
import { revalidateTag } from 'next/cache';
import { cache } from 'react';
import type { NextRequest } from 'next/server';
import {
  ADMIN_BUSINESS_TRANSITION_STATUSES,
  ADMIN_LISTING_TRANSITION_STATUSES,
  BUSINESS_DESCRIPTION_MAX,
  BUSINESS_EMAIL_MAX,
  BUSINESS_LEGAL_NAME_MAX,
  BUSINESS_LISTING_STATUSES,
  BUSINESS_NAME_MAX,
  BUSINESS_PHONE_MAX,
  BUSINESS_TAX_ID_MAX,
  BUSINESS_TYPES,
  BUSINESS_VERIFICATION_STATUSES,
  EXCLUSIVE_LISTING_ROLES,
  LISTING_ADDRESS_MAX,
  LISTING_CATEGORY_SLUG_MAX,
  LISTING_KINDS,
  LISTING_MAX_PRICE_VND,
  LISTING_MODERATION_NOTE_MAX,
  LISTING_PROVINCE_MAX,
  LISTING_RELATIONSHIP_ROLES,
  LISTING_SUMMARY_MAX,
  LISTING_TITLE_MAX,
  SELLER_REPLY_MAX,
  SELLER_REPLY_MIN,
  buildBusinessSlug,
  buildPublicItemHref,
  inferListingKindFromEntityType,
  isBusinessListingStatus,
  isBusinessType,
  isBusinessVerificationStatus,
  isListingKind,
  isListingRelationshipRole,
  isValidPublicBusinessSlug,
  normalizeBusinessDomain,
  normalizeBusinessWebsiteUrl,
  type AdminBusinessListingRow,
  type AdminBusinessRow,
  type AdminBusinessTransitionStatus,
  type AdminListingTransitionStatus,
  type BusinessListingStatus,
  type BusinessMemberRole,
  type BusinessType,
  type BusinessVerificationStatus,
  type ListingKind,
  type OwnerBusinessListing,
  type OwnerBusinessListingCounts,
  type OwnerBusinessReviewItem,
  type OwnerBusinessSummary,
  type OwnerLegacyClaim,
  type PublicBusinessDetail,
  type PublicBusinessListing,
  type PublicBusinessProfile,
} from '@/lib/business-directory';
import {
  BUSINESS_SITEMAP_MAX_ENTRIES,
  computeBusinessAggregateRating,
  type BusinessIdentityInput,
  type BusinessSitemapRowInput,
} from '@/lib/business-seo';
import { isPlainRecord } from '@/lib/client-guards';
import {
  isBuildOrUnconfiguredRateEnv,
  isMissingSchemaTableError,
  isRateDataUnavailableError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import { createLogger, serializeError } from '@/lib/logger';
import type { AggregateRatingJsonLdNode } from '@/lib/seo';
import { DATA_FRESHNESS_HEADER } from './agent-telemetry';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_BASE_EXPOSE_HEADERS,
  PUBLIC_API_RATE_LIMIT_HEADERS,
  type RateLimitCheckResult,
} from './api-handler';
import {
  RATE_CACHE_TAGS,
  businessCacheTag,
  canonicalizeCacheParams,
  merchantCacheTag,
  withRateDataCache,
} from './cache-tags';
import { masterReviewCacheTags } from './review-revalidation';
import {
  getPlacePhotosAdminClient,
  getPlacePhotosReadClient,
  isSchemaUnavailableError,
  isValidUuid,
  sanitizePlacePhotoText,
  verifyPlacePhotoAdminSecret,
  type PlacePhotosAdminClient,
} from './place-photos';
import {
  authenticateRateRequest,
  type AuthenticatedRateRequest,
  type RejectedRateRequest,
} from './request-auth';

export {
  ADMIN_BUSINESS_TRANSITION_STATUSES,
  ADMIN_LISTING_TRANSITION_STATUSES,
  BUSINESS_LISTING_STATUSES,
  BUSINESS_TYPES,
  BUSINESS_VERIFICATION_STATUSES,
  EXCLUSIVE_LISTING_ROLES,
  LISTING_KINDS,
  LISTING_RELATIONSHIP_ROLES,
  buildBusinessSlug,
  normalizeBusinessDomain,
  normalizeBusinessWebsiteUrl,
};

export type BusinessesClient = PlacePhotosAdminClient;

export interface BusinessesTestOverrides {
  adminClient?: BusinessesClient | null;
  readClient?: BusinessesClient | null;
  revalidateTag?: (tag: string, profile: string | { expire?: number }) => void;
  authenticate?: (
    request: Request,
    action: string,
    headers?: Record<string, string>
  ) => Promise<AuthenticatedRateRequest | RejectedRateRequest>;
}

const ALLOWED_PROD_WEB_ORIGINS: ReadonlySet<string> = new Set([
  'https://rate.vn',
  'https://www.rate.vn',
]);
const ALLOWED_DEV_WEB_ORIGINS: ReadonlySet<string> = new Set([
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);

const EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const CATEGORY_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_LOGO_URL_RE = /^https:\/\/[^\s]+$/i;
const SAFE_SEARCH_FILTER_RE = /[^a-zA-Z0-9\p{L}\s._-]/gu;

const PUBLIC_BUSINESS_COLUMNS =
  'id, slug, name, legal_name, primary_type, business_roles, country_code, website_url, primary_domain, additional_domains, logo_url, description, verification_status, domain_verified_at, verified_at, created_at, updated_at';

const OWNER_BUSINESS_COLUMNS =
  'id, slug, name, legal_name, primary_type, business_roles, country_code, website_url, primary_domain, additional_domains, contact_email, contact_phone, tax_id, logo_url, description, verification_status, domain_verified_at, verified_at, created_at, updated_at';

const ADMIN_BUSINESS_COLUMNS =
  'id, slug, name, legal_name, primary_type, business_roles, country_code, website_url, primary_domain, contact_email, contact_phone, tax_id, description, verification_status, domain_verified_at, verified_at, verified_by, created_by, created_at, updated_at';

const PUBLIC_LISTING_COLUMNS =
  'id, business_id, item_id, master_product_id, merchant_id, listing_kind, relationship_role, title, category_slug, summary, website_url, address, province, price_vnd, status, created_at, updated_at';

const OWNER_LISTING_COLUMNS =
  'id, business_id, item_id, master_product_id, merchant_id, claim_id, listing_kind, relationship_role, title, category_slug, summary, website_url, address, province, price_vnd, status, moderation_note, reviewed_at, created_at, updated_at';

const ADMIN_LISTING_COLUMNS =
  'id, business_id, item_id, master_product_id, merchant_id, claim_id, listing_kind, relationship_role, title, category_slug, summary, website_url, address, province, price_vnd, status, moderation_note, reviewed_by, reviewed_at, created_by, created_at, updated_at';

const OWNER_ADMIN_ROLES: ReadonlySet<BusinessMemberRole> = new Set([
  'owner',
  'admin',
]);
const LISTING_MANAGER_ROLES: ReadonlySet<BusinessMemberRole> = new Set([
  'owner',
  'admin',
  'manager',
]);
const REPLY_RESPONDER_ROLES: ReadonlySet<BusinessMemberRole> = new Set([
  'owner',
  'admin',
  'manager',
  'responder',
]);

const log = createLogger('server.rate.businesses');

let testOverrides: BusinessesTestOverrides | null = null;

export const BUSINESS_MUTATION_RATE_LIMIT = 15;
export const BUSINESS_MUTATION_WINDOW_SECONDS = 600;
export const BUSINESS_LISTING_MUTATION_RATE_LIMIT = 30;
export const BUSINESS_LISTING_MUTATION_WINDOW_SECONDS = 600;
export const BUSINESS_REVIEW_REPLY_RATE_LIMIT = 30;
export const BUSINESS_REVIEW_REPLY_WINDOW_SECONDS = 600;

function createBusinessMutationLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: BUSINESS_MUTATION_WINDOW_SECONDS * 1_000,
    maxRequests: BUSINESS_MUTATION_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

function createListingMutationLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: BUSINESS_LISTING_MUTATION_WINDOW_SECONDS * 1_000,
    maxRequests: BUSINESS_LISTING_MUTATION_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

function createReviewReplyLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: BUSINESS_REVIEW_REPLY_WINDOW_SECONDS * 1_000,
    maxRequests: BUSINESS_REVIEW_REPLY_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

let businessMutationLimiter = createBusinessMutationLimiter();
let listingMutationLimiter = createListingMutationLimiter();
let reviewReplyLimiter = createReviewReplyLimiter();

export function setBusinessesTestOverrides(
  overrides: BusinessesTestOverrides | null
): void {
  testOverrides = overrides;
}

export function resetBusinessesTestOverrides(): void {
  testOverrides = null;
}

export function resetBusinessesRateLimitersForTests(): void {
  businessMutationLimiter = createBusinessMutationLimiter();
  listingMutationLimiter = createListingMutationLimiter();
  reviewReplyLimiter = createReviewReplyLimiter();
}

export function checkBusinessMutationRateLimit(
  userId: string
): RateLimitCheckResult & {
  retryAfterSeconds: number;
  windowSeconds: number;
} {
  const result = businessMutationLimiter.check(`biz-mutate:${userId}`);
  return {
    ...result,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: BUSINESS_MUTATION_WINDOW_SECONDS,
  };
}

export function checkBusinessListingMutationRateLimit(
  userId: string
): RateLimitCheckResult & {
  retryAfterSeconds: number;
  windowSeconds: number;
} {
  const result = listingMutationLimiter.check(`biz-listing-mutate:${userId}`);
  return {
    ...result,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
  };
}

export function checkBusinessReviewReplyRateLimit(
  userId: string
): RateLimitCheckResult & {
  retryAfterSeconds: number;
  windowSeconds: number;
} {
  const result = reviewReplyLimiter.check(`biz-review-reply:${userId}`);
  return {
    ...result,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
  };
}

export function getBusinessesReadClient(): BusinessesClient | null {
  if (testOverrides && 'readClient' in testOverrides) {
    return testOverrides.readClient ?? null;
  }
  if (testOverrides && 'adminClient' in testOverrides) {
    return testOverrides.adminClient ?? null;
  }
  return getPlacePhotosReadClient();
}

export function getBusinessesAdminClient(): BusinessesClient | null {
  if (testOverrides && 'adminClient' in testOverrides) {
    return testOverrides.adminClient ?? null;
  }
  return getPlacePhotosAdminClient();
}

export async function authenticateBusinessUser(
  request: Request,
  action: string,
  headers: Record<string, string>
): Promise<AuthenticatedRateRequest | RejectedRateRequest> {
  if (testOverrides?.authenticate) {
    return testOverrides.authenticate(request, action, headers);
  }
  return authenticateRateRequest(request, action, headers);
}

export function verifyBusinessAdminSecret(request: NextRequest): {
  configured: boolean;
  authorized: boolean;
} {
  return verifyPlacePhotoAdminSecret(request);
}

function isAllowedWebOrigin(origin: string): boolean {
  if (ALLOWED_PROD_WEB_ORIGINS.has(origin)) return true;
  if (
    process.env.NODE_ENV !== 'production' &&
    ALLOWED_DEV_WEB_ORIGINS.has(origin)
  ) {
    return true;
  }
  return false;
}

export function buildBusinessApiResponseHeaders(
  request: NextRequest,
  methods: string,
  options?: { readonly publicCache?: boolean }
): {
  headers: Record<string, string>;
  origin: string | null;
  originAllowed: boolean;
} {
  const rawOrigin = request.headers.get('origin');
  const origin = rawOrigin ? sanitizePlacePhotoText(rawOrigin, 256) : null;
  const originAllowed = origin === null || isAllowedWebOrigin(origin);

  const cacheControl =
    options?.publicCache === true
      ? 'public, s-maxage=120, stale-while-revalidate=300'
      : options?.publicCache === false
        ? 'no-store'
        : 'private, no-store';

  const headers: Record<string, string> = {
    'Cache-Control': cacheControl,
    Vary: 'Origin',
    ...(options?.publicCache === true
      ? {
          ...PUBLIC_API_RATE_LIMIT_HEADERS,
          'Access-Control-Expose-Headers': PUBLIC_API_BASE_EXPOSE_HEADERS,
        }
      : options?.publicCache === false
        ? {
            'Access-Control-Expose-Headers': DATA_FRESHNESS_HEADER,
          }
        : {}),
  };

  if (origin !== null && originAllowed) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Methods'] = methods;
    headers['Access-Control-Allow-Headers'] =
      'Content-Type, Authorization, X-Rate-Moderation-Secret, X-Rate-Revalidate-Token';
  }

  return { headers, origin, originAllowed };
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeBusinessRolesInput(
  primaryType: BusinessType,
  rawRoles: unknown
): BusinessType[] {
  const unique = new Set<BusinessType>([primaryType]);
  if (Array.isArray(rawRoles)) {
    for (const item of rawRoles) {
      if (isBusinessType(item)) {
        unique.add(item);
      }
    }
  }
  return Array.from(unique);
}

function parsePgErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const code = (error as Record<string, unknown>).code;
  return typeof code === 'string' ? code.toUpperCase() : '';
}

function parsePgErrorDetails(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const rec = error as Record<string, unknown>;
  const parts = [rec.message, rec.details, rec.hint, rec.constraint].filter(
    (part): part is string => typeof part === 'string'
  );
  return parts.join(' ').toLowerCase();
}

function toMemberRole(value: unknown): BusinessMemberRole {
  if (
    value === 'owner' ||
    value === 'admin' ||
    value === 'manager' ||
    value === 'responder'
  ) {
    return value;
  }
  return 'responder';
}

function toPublicBusinessProfile(
  raw: Record<string, unknown>,
  approvedListingCount = 0
): PublicBusinessProfile | null {
  const id = asString(raw.id);
  const slug = asString(raw.slug);
  const name = asString(raw.name);
  if (!id || !slug || !name) return null;

  const primaryType = isBusinessType(raw.primary_type)
    ? raw.primary_type
    : 'other';
  const businessRoles = normalizeBusinessRolesInput(
    primaryType,
    raw.business_roles
  );
  const verificationStatus = isBusinessVerificationStatus(
    raw.verification_status
  )
    ? raw.verification_status
    : 'pending';
  const additionalDomains = Array.isArray(raw.additional_domains)
    ? raw.additional_domains.filter((d): d is string => typeof d === 'string')
    : [];

  return {
    id,
    slug,
    name,
    legal_name: asString(raw.legal_name),
    primary_type: primaryType,
    business_roles: businessRoles,
    country_code: asString(raw.country_code) ?? 'VN',
    website_url: asString(raw.website_url),
    primary_domain: asString(raw.primary_domain),
    additional_domains: additionalDomains,
    logo_url: asString(raw.logo_url),
    description: asString(raw.description),
    verification_status: verificationStatus,
    domain_verified_at: asString(raw.domain_verified_at),
    verified_at: asString(raw.verified_at),
    approved_listing_count: Math.max(0, Math.round(approvedListingCount)),
    created_at: asString(raw.created_at) ?? new Date(0).toISOString(),
    updated_at: asString(raw.updated_at) ?? new Date(0).toISOString(),
  };
}

interface EnrichedItemMeta {
  readonly id: string;
  readonly canonical_item_id: string | null;
  readonly slug: string | null;
  readonly name: string | null;
  readonly entity_type: string | null;
  readonly category_slug: string | null;
  readonly thumbnail: string | null;
  readonly average_rating: number | null;
  readonly user_rating_weighted: number | null;
  readonly authentic_review_count: number | null;
  readonly total_reviews: number;
  readonly min_price: number | null;
}

const BUSINESS_IN_FILTER_CHUNK_SIZE = 100;

export type BusinessPostgrestEnvelopeValidation<TData> =
  | {
      readonly ok: true;
      readonly data: TData;
      readonly count: number | null;
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly status: number | null;
      readonly malformed: boolean;
      readonly errorLessNon2xx: boolean;
    };

type BusinessPostgrestEnvelopeFailure = Extract<
  BusinessPostgrestEnvelopeValidation<unknown>,
  { readonly ok: false }
>;

type BusinessPostgrestEnvelopeFailureMeta = Pick<
  BusinessPostgrestEnvelopeFailure,
  'status' | 'malformed' | 'errorLessNon2xx'
>;

function isSchemaOrMissingTableError(error: unknown): boolean {
  return isSchemaUnavailableError(error) || isMissingSchemaTableError(error);
}

function safeCheckEnvelopeArray(
  value: unknown
): { readonly ok: true; readonly isArray: boolean } | { readonly ok: false } {
  try {
    return { ok: true, isArray: Array.isArray(value) };
  } catch {
    return { ok: false };
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function validatePlainRecordArray(
  raw: unknown
):
  | { readonly ok: true; readonly rows: Record<string, unknown>[] }
  | { readonly ok: false } {
  const arrCheck = safeCheckEnvelopeArray(raw);
  if (!arrCheck.ok || !arrCheck.isArray) {
    return { ok: false };
  }
  const arr = raw as readonly unknown[];
  let length: number;
  try {
    const rawLen = arr.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0
    ) {
      return { ok: false };
    }
    length = rawLen;
  } catch {
    return { ok: false };
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < length; i += 1) {
    const key = String(i);
    let present: boolean;
    let entry: unknown;
    try {
      present = Object.hasOwn(arr, key);
      entry = present ? arr[i] : undefined;
    } catch {
      return { ok: false };
    }
    if (!present || !isSafePlainRecord(entry)) {
      return { ok: false };
    }
    rows.push(entry);
  }
  return { ok: true, rows };
}

function safeReadOwnEnvelopeProp(
  obj: object,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? (obj as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '0') {
      return { ok: true, status: 0 };
    }
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 100 && parsed < 600) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

/**
 * Self-contained PostgREST envelope validator for business queries.
 * Rejects non-plain envelopes and rows, unreadable/throwing getters, revoked
 * proxies, invalid or non-finite HTTP statuses, transport-failure `status: 0`
 * (even when `error` is null), HTTP `1xx` (`< 200`), HTTP `205`, HTTP `3xx`
 * (`300-399`), HTTP >= 500 (even when `error` is null), HTTP 204 empty-body
 * responses on read/returning queries (`expectArray !== null`), HTTP 429
 * rate-limit outages, non-null `error`, error-less non-2xx statuses, sparse
 * arrays, throwing element getters, and unexpected `data` shapes.
 *
 * @internal Exported for unit tests.
 */
export function validateBusinessPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: true }
): BusinessPostgrestEnvelopeValidation<unknown[]>;
export function validateBusinessPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: false }
): BusinessPostgrestEnvelopeValidation<Record<string, unknown> | null>;
export function validateBusinessPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: null }
): BusinessPostgrestEnvelopeValidation<
  unknown[] | Record<string, unknown> | null
>;
export function validateBusinessPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: boolean | null }
): BusinessPostgrestEnvelopeValidation<
  unknown[] | Record<string, unknown> | null
> {
  if (!isSafePlainRecord(raw)) {
    return {
      ok: false,
      error: new Error('Malformed PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  const countProp = safeReadOwnEnvelopeProp(raw, 'count');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok || !countProp.ok) {
    return {
      ok: false,
      error: new Error('Unreadable PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  if (!dataProp.present && !errorProp.present) {
    return {
      ok: false,
      error: new Error('Empty PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const parsedStatus = parseEnvelopeHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return {
      ok: false,
      error: new Error('Invalid PostgREST HTTP status.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const status = parsedStatus.status;
  const rawError = errorProp.present ? errorProp.value : null;
  const hasError = rawError !== null && rawError !== undefined;
  const safeRawError = rawError
    ? rawError
    : new Error(
        status !== null
          ? `PostgREST upstream returned HTTP ${status}.`
          : 'PostgREST query failed.'
      );

  // Reject HTTP 5xx before inspecting error codes so a 5xx outage cannot be
  // misclassified downstream as a missing-schema error or empty result, while
  // preserving explicit non-schema DB error payloads on HTTP 500.
  if (status !== null && status >= 500) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingTableError(rawError)
          ? safeRawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // PostgREST / supabase-js returns `status: 0` on fetch/network failures.
  // Reject error-less `status: 0` and prevent `status: 0` envelopes from being
  // misclassified as missing-schema errors, while preserving genuine network
  // failure `error` payloads and `status: 0`.
  if (status === 0) {
    if (hasError && !isSchemaOrMissingTableError(rawError)) {
      return {
        ok: false,
        error: safeRawError,
        status: 0,
        malformed: false,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: false,
      error: new Error('PostgREST transport failure (HTTP 0).'),
      status: 0,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 1xx informational statuses (100-199) on all queries so they
  // never pass as healthy 2xx or masquerade as missing-schema errors.
  if (status !== null && status < 200) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingTableError(rawError)
          ? safeRawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 204 on read/returning queries (`expectArray !== null`) because
  // gateway empty-body 204 outages must not masquerade as empty arrays or null
  // not-found/not-member results, while keeping 204 valid for error-less
  // minimal writes and rollback deletes (`expectArray: null`).
  if (status === 204 && (options.expectArray !== null || hasError)) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingTableError(rawError)
          ? safeRawError
          : new Error('PostgREST upstream returned HTTP 204.'),
      status: 204,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 205 (Reset Content) on all queries (including void writes) so
  // empty-body proxy responses fail closed instead of poisoning state.
  if (status === 205) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingTableError(rawError)
          ? safeRawError
          : new Error('PostgREST upstream returned HTTP 205.'),
      status: 205,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 3xx redirect/not-modified statuses (300-399) on all queries so
  // proxy redirects or cached 304 responses never pass as healthy data or
  // trigger schema_unavailable fallbacks.
  if (status !== null && status >= 300 && status < 400) {
    return {
      ok: false,
      error:
        hasError && !isSchemaOrMissingTableError(rawError)
          ? safeRawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  // Reject HTTP 429 rate-limit outages before rawError inspection so spoofed
  // missing-schema codes cannot trigger schema_unavailable fallbacks, while
  // preserving genuine non-schema error payloads.
  if (status === 429) {
    if (hasError && !isSchemaOrMissingTableError(rawError)) {
      return {
        ok: false,
        error: safeRawError,
        status: 429,
        malformed: false,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: false,
      error: new Error('PostgREST upstream returned HTTP 429.'),
      status: 429,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (hasError) {
    return {
      ok: false,
      error: safeRawError,
      status,
      malformed: false,
      errorLessNon2xx: false,
    };
  }

  // Reject error-less 4xx responses (e.g. gateway 403/404) after preserving
  // real 4xx `error` payloads above so genuine schema-missing error codes keep
  // their metadata while error-less 4xx never poisons caches.
  if (status !== null && status >= 400) {
    return {
      ok: false,
      error: new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: true,
    };
  }

  if (!dataProp.present) {
    return {
      ok: false,
      error: new Error('Missing data field in PostgREST response envelope.'),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const rawCount = countProp.present ? countProp.value : null;
  const count =
    typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
      ? rawCount
      : null;

  if (options.expectArray === true) {
    const validatedRows = validatePlainRecordArray(dataProp.value);
    if (!validatedRows.ok) {
      return {
        ok: false,
        error: new Error('Expected array data in PostgREST response envelope.'),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      data: validatedRows.rows,
      count,
      status,
    };
  }

  if (dataProp.value === null) {
    return {
      ok: true,
      data: null,
      count,
      status,
    };
  }

  if (options.expectArray === null) {
    const arrayCheck = safeCheckEnvelopeArray(dataProp.value);
    if (!arrayCheck.ok) {
      return {
        ok: false,
        error: new Error(
          'Expected object or null data in PostgREST response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    if (arrayCheck.isArray) {
      const validatedRows = validatePlainRecordArray(dataProp.value);
      if (!validatedRows.ok) {
        return {
          ok: false,
          error: new Error(
            'Expected array of plain records in PostgREST response envelope.'
          ),
          status,
          malformed: true,
          errorLessNon2xx: false,
        };
      }
      return {
        ok: true,
        data: validatedRows.rows,
        count,
        status,
      };
    }
    if (!isSafePlainRecord(dataProp.value)) {
      return {
        ok: false,
        error: new Error(
          'Expected object or null data in PostgREST response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      data: dataProp.value,
      count,
      status,
    };
  }

  if (!isSafePlainRecord(dataProp.value)) {
    return {
      ok: false,
      error: new Error(
        'Expected object or null data in PostgREST response envelope.'
      ),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  return {
    ok: true,
    data: dataProp.value,
    count,
    status,
  };
}

function isNonSchemaBusinessEnvelopeFailure(
  envelope: BusinessPostgrestEnvelopeFailureMeta
): boolean {
  return (
    envelope.malformed ||
    envelope.errorLessNon2xx ||
    envelope.status === 0 ||
    envelope.status === 204 ||
    envelope.status === 205 ||
    envelope.status === 429 ||
    (envelope.status !== null &&
      (envelope.status < 200 ||
        (envelope.status >= 300 && envelope.status < 400) ||
        envelope.status >= 500))
  );
}

/**
 * @internal Exported for unit tests.
 */
export function isSchemaUnavailableBusinessEnvelopeFailure(
  envelope: BusinessPostgrestEnvelopeFailureMeta & {
    readonly error: unknown;
  }
): boolean {
  if (isNonSchemaBusinessEnvelopeFailure(envelope)) {
    return false;
  }
  return isSchemaUnavailableError(envelope.error);
}

function chunkArray<T>(
  items: readonly T[],
  chunkSize: number = BUSINESS_IN_FILTER_CHUNK_SIZE
): T[][] {
  if (items.length === 0) return [];
  const safeSize = Math.max(1, Math.floor(chunkSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}

/** @internal Exported for unit tests. */
export async function fetchEnrichedItemMetaMap(
  client: BusinessesClient,
  itemIds: readonly string[],
  masterProductIds: readonly string[]
): Promise<{
  byItemId: Map<string, EnrichedItemMeta>;
  byMasterId: Map<string, EnrichedItemMeta>;
  degraded: boolean;
}> {
  const byItemId = new Map<string, EnrichedItemMeta>();
  const byMasterId = new Map<string, EnrichedItemMeta>();
  const cleanItemIds = Array.from(new Set(itemIds.filter(isValidUuid)));
  const cleanMasterIds = Array.from(
    new Set(masterProductIds.filter(isValidUuid))
  );

  if (cleanItemIds.length === 0 && cleanMasterIds.length === 0) {
    return { byItemId, byMasterId, degraded: false };
  }

  let degraded = false;
  const categoryIds = new Set<string>();
  const rawItems: Array<Record<string, unknown>> = [];
  const rawMasters: Array<Record<string, unknown>> = [];

  for (const itemChunk of chunkArray(cleanItemIds)) {
    try {
      const itemsEnvelope = validateBusinessPostgrestEnvelope(
        await client
          .schema('rate')
          .from('items')
          .select(
            'id, slug, name, entity_type, category_id, thumbnail, average_rating, user_rating_weighted, authentic_review_count, total_reviews, min_price'
          )
          .in('id', itemChunk),
        { expectArray: true }
      );
      if (!itemsEnvelope.ok) {
        degraded = true;
      } else {
        for (const row of itemsEnvelope.data) {
          if (row && typeof row === 'object') {
            const rec = row as Record<string, unknown>;
            rawItems.push(rec);
            if (typeof rec.category_id === 'string' && rec.category_id) {
              categoryIds.add(rec.category_id);
            }
          }
        }
      }
    } catch {
      // Fail-open enrichment
      degraded = true;
    }
  }

  for (const masterChunk of chunkArray(cleanMasterIds)) {
    try {
      const mastersEnvelope = validateBusinessPostgrestEnvelope(
        await client
          .schema('rate')
          .from('master_products')
          .select(
            'id, item_id, slug, name, entity_type, category_id, thumbnail, average_rating, user_rating_weighted, authentic_review_count, total_reviews, min_price'
          )
          .in('id', masterChunk),
        { expectArray: true }
      );
      if (!mastersEnvelope.ok) {
        degraded = true;
      } else {
        for (const row of mastersEnvelope.data) {
          if (row && typeof row === 'object') {
            const rec = row as Record<string, unknown>;
            rawMasters.push(rec);
            if (typeof rec.category_id === 'string' && rec.category_id) {
              categoryIds.add(rec.category_id);
            }
          }
        }
      }
    } catch {
      // Fail-open enrichment
      degraded = true;
    }
  }

  const categorySlugById = new Map<string, string>();
  for (const categoryChunk of chunkArray(Array.from(categoryIds))) {
    try {
      const categoriesEnvelope = validateBusinessPostgrestEnvelope(
        await client
          .schema('rate')
          .from('categories')
          .select('id, slug')
          .in('id', categoryChunk),
        { expectArray: true }
      );
      if (!categoriesEnvelope.ok) {
        degraded = true;
      } else {
        for (const row of categoriesEnvelope.data) {
          if (
            row &&
            typeof row === 'object' &&
            typeof (row as Record<string, unknown>).id === 'string' &&
            typeof (row as Record<string, unknown>).slug === 'string'
          ) {
            categorySlugById.set(
              (row as Record<string, unknown>).id as string,
              (row as Record<string, unknown>).slug as string
            );
          }
        }
      }
    } catch {
      // Fail-open enrichment
      degraded = true;
    }
  }

  const buildMeta = (
    rec: Record<string, unknown>,
    source: 'item' | 'master'
  ): EnrichedItemMeta | null => {
    const id = asString(rec.id);
    if (!id) return null;
    const catId = asString(rec.category_id);
    const rawAuthentic = asFiniteNumber(rec.authentic_review_count);
    return {
      id,
      canonical_item_id: source === 'item' ? id : asString(rec.item_id),
      slug: asString(rec.slug),
      name: asString(rec.name),
      entity_type: asString(rec.entity_type),
      category_slug: catId ? (categorySlugById.get(catId) ?? null) : null,
      thumbnail: asString(rec.thumbnail),
      average_rating: asFiniteNumber(rec.average_rating),
      user_rating_weighted: asFiniteNumber(rec.user_rating_weighted),
      authentic_review_count:
        rawAuthentic !== null ? Math.max(0, Math.round(rawAuthentic)) : null,
      total_reviews: Math.max(
        0,
        Math.round(asFiniteNumber(rec.total_reviews) ?? 0)
      ),
      min_price: asFiniteNumber(rec.min_price),
    };
  };

  for (const rec of rawItems) {
    const meta = buildMeta(rec, 'item');
    if (meta) byItemId.set(meta.id, meta);
  }
  for (const rec of rawMasters) {
    const meta = buildMeta(rec, 'master');
    if (meta) {
      byMasterId.set(meta.id, meta);
      const linkedItemId = asString(rec.item_id);
      if (linkedItemId && !byItemId.has(linkedItemId)) {
        byItemId.set(linkedItemId, meta);
      }
    }
  }

  return { byItemId, byMasterId, degraded };
}

function toPublicBusinessListing(
  raw: Record<string, unknown>,
  enrichment: {
    byItemId: Map<string, EnrichedItemMeta>;
    byMasterId: Map<string, EnrichedItemMeta>;
  }
): PublicBusinessListing | null {
  const id = asString(raw.id);
  const businessId = asString(raw.business_id);
  const title = asString(raw.title);
  if (!id || !businessId || !title) return null;

  const itemId = asString(raw.item_id);
  const masterId = asString(raw.master_product_id);
  const merchantId = asString(raw.merchant_id);
  const itemMeta =
    (itemId ? enrichment.byItemId.get(itemId) : undefined) ??
    (masterId ? enrichment.byMasterId.get(masterId) : undefined) ??
    null;

  const listingCategorySlug = asString(raw.category_slug);
  const resolvedCategorySlug =
    itemMeta?.category_slug ?? listingCategorySlug ?? null;
  const resolvedItemSlug = itemMeta?.slug ?? null;
  const publicHref = buildPublicItemHref(
    resolvedCategorySlug,
    resolvedItemSlug
  );

  const resolvedItemId = itemId ?? itemMeta?.canonical_item_id ?? null;

  return {
    id,
    business_id: businessId,
    item_id: itemId,
    resolved_item_id: resolvedItemId,
    master_product_id: masterId,
    merchant_id: merchantId,
    listing_kind: isListingKind(raw.listing_kind)
      ? raw.listing_kind
      : 'product',
    relationship_role: isListingRelationshipRole(raw.relationship_role)
      ? raw.relationship_role
      : 'owner',
    title,
    category_slug: listingCategorySlug,
    summary: asString(raw.summary),
    website_url: asString(raw.website_url),
    address: asString(raw.address),
    province: asString(raw.province),
    price_vnd: asFiniteNumber(raw.price_vnd),
    status: isBusinessListingStatus(raw.status) ? raw.status : 'draft',
    item_slug: resolvedItemSlug,
    item_name: itemMeta?.name ?? null,
    item_entity_type: itemMeta?.entity_type ?? null,
    item_category_slug: itemMeta?.category_slug ?? null,
    item_thumbnail: itemMeta?.thumbnail ?? null,
    average_rating: itemMeta?.average_rating ?? null,
    user_rating_weighted: itemMeta?.user_rating_weighted ?? null,
    authentic_review_count: itemMeta ? itemMeta.authentic_review_count : 0,
    total_reviews: itemMeta?.total_reviews ?? 0,
    min_price: itemMeta?.min_price ?? null,
    public_href: publicHref,
    created_at: asString(raw.created_at) ?? new Date(0).toISOString(),
    updated_at: asString(raw.updated_at) ?? new Date(0).toISOString(),
  };
}

function toOwnerBusinessListing(
  raw: Record<string, unknown>,
  enrichment: {
    byItemId: Map<string, EnrichedItemMeta>;
    byMasterId: Map<string, EnrichedItemMeta>;
  }
): OwnerBusinessListing | null {
  const base = toPublicBusinessListing(raw, enrichment);
  if (!base) return null;
  return {
    ...base,
    claim_id: asString(raw.claim_id),
    moderation_note: asString(raw.moderation_note),
    reviewed_at: asString(raw.reviewed_at),
  };
}

// =============================================================================
// 1. Public Read Functions (Fail-Open, Least-Privilege Anon Client)
// =============================================================================

const PUBLIC_BUSINESS_CACHE_REVALIDATE_SEC = 1800;

/**
 * Internal sentinel thrown inside `withRateDataCache` callbacks whenever a
 * public business read degrades due to transient DB/client unavailability.
 * Next.js `unstable_cache` does not cache rejected promises, while the outer
 * public function catches this sentinel and returns its fail-open fallback.
 */
class BusinessCacheBypassError<T> extends Error {
  readonly fallback: T;

  constructor(fallback: T) {
    super('Business read degraded; skip Data Cache write');
    this.name = 'BusinessCacheBypassError';
    this.fallback = fallback;
  }
}

function hasBusinessesReadTestOverride(): boolean {
  return (
    testOverrides !== null &&
    ('readClient' in testOverrides || 'adminClient' in testOverrides)
  );
}

/**
 * Purges public business Data Cache entries after moderation or owner
 * mutations so verification transitions, suspensions, and listing edits take
 * effect immediately instead of waiting for the 300s TTL (DOS/Rate#4506).
 * Always invalidates the broad `rate:businesses` tag (which also covers
 * domain-based lookups) plus any affected per-business slug tags.
 */
function invalidatePublicBusinessesCache(
  slugs?: readonly (string | null | undefined)[]
): void {
  const fn = testOverrides?.revalidateTag ?? revalidateTag;
  const tags = new Set<string>([RATE_CACHE_TAGS.BUSINESSES]);
  if (Array.isArray(slugs)) {
    for (const rawSlug of slugs) {
      const clean =
        typeof rawSlug === 'string' ? rawSlug.trim().toLowerCase() : '';
      if (clean && isValidPublicBusinessSlug(clean)) {
        const tag = businessCacheTag(clean);
        if (tag !== 'rate:business:') {
          tags.add(tag);
        }
      }
    }
  }
  for (const tag of tags) {
    try {
      fn(tag, { expire: 0 });
    } catch {
      // Ignore revalidateTag errors outside Next.js request context.
    }
  }
}

/**
 * Invalidates merchant and surgical review/product Data Cache entries after an
 * official seller reply is created or updated so `/merchants/[id]` and product
 * review views do not serve stale replies for up to 30 minutes (DOS/Rate#4616).
 */
async function invalidateSellerReplyCache(
  adminClient: BusinessesClient,
  targets: {
    readonly merchantId?: string | null;
    readonly masterProductId?: string | null;
    readonly itemId?: string | null;
  }
): Promise<void> {
  const fn = testOverrides?.revalidateTag ?? revalidateTag;
  const tags = new Set<string>();

  if (targets.merchantId) {
    const tag = merchantCacheTag(targets.merchantId);
    if (tag !== 'rate:merchant:') {
      tags.add(tag);
    }
  }

  if (targets.masterProductId || targets.itemId) {
    try {
      const rateClient = adminClient.schema('rate') as unknown as Parameters<
        typeof masterReviewCacheTags
      >[0];
      const reviewTags = await masterReviewCacheTags(
        rateClient,
        targets.masterProductId ?? null,
        targets.itemId ?? null
      );
      for (const tag of reviewTags) {
        tags.add(tag);
      }
    } catch {
      // Fail-open: never fail the reply response if cache tag resolution throws.
    }
  }

  for (const tag of tags) {
    try {
      fn(tag, 'max');
    } catch {
      // Ignore revalidateTag errors outside Next.js request context.
    }
  }
}

export interface ListPublicBusinessesOptions {
  readonly q?: string | null;
  readonly type?: BusinessType | null;
  readonly role?: BusinessType | null;
  readonly roles?: readonly BusinessType[] | null;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ListPublicBusinessesResult {
  readonly businesses: readonly PublicBusinessProfile[];
  readonly total: number;
  readonly degraded?: boolean;
}

interface NormalizedListPublicBusinessesQuery {
  readonly q: string;
  readonly type: BusinessType | null;
  readonly roles: readonly BusinessType[];
  readonly limit: number;
  readonly offset: number;
}

export const MAX_PUBLIC_BUSINESS_CACHE_OFFSET = 480;
export const MAX_PUBLIC_BUSINESS_OFFSET = 10_000;
const BUSINESS_LISTINGS_PAGE_SIZE = 1_000;
const BUSINESS_LISTINGS_MAX_PAGES = 100;
const BUSINESS_MEMBERS_PAGE_SIZE = 1_000;
// Align with BUSINESS_LISTINGS_MAX_PAGES * BUSINESS_IN_FILTER_CHUNK_SIZE (10,000)
// so extreme membership counts fail closed before issuing wasted chunk queries.
const BUSINESS_MEMBERS_MAX_PAGES = 10;
const OWNER_INBOX_ITEM_CHUNK_SIZE = 50;
const OWNER_INBOX_CHUNK_CONCURRENCY = 5;
const OWNER_INBOX_MAX_ITEM_CHUNKS = 200;
const OWNER_INBOX_REVIEW_LIMIT = 40;

function parseReviewTimestampMs(value: string | null): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

async function fetchAllOwnerBusinessMembers(
  adminClient: BusinessesClient,
  userId: string
): Promise<{
  readonly rows: Record<string, unknown>[];
  readonly failed: boolean;
  readonly error: unknown | null;
  readonly status: number | null;
  readonly malformed: boolean;
  readonly errorLessNon2xx: boolean;
  readonly truncated: boolean;
}> {
  const rows: Record<string, unknown>[] = [];
  let lastBusinessId: string | null = null;
  let pagesFetched = 0;

  while (pagesFetched < BUSINESS_MEMBERS_MAX_PAGES) {
    pagesFetched += 1;
    let query = adminClient
      .schema('rate')
      .from('business_members')
      .select('business_id, role, status')
      .eq('user_id', userId)
      .eq('status', 'active');
    if (lastBusinessId !== null) {
      query = query.gt('business_id', lastBusinessId);
    }
    const membersEnvelope = validateBusinessPostgrestEnvelope(
      await query
        .order('business_id', { ascending: true })
        .limit(BUSINESS_MEMBERS_PAGE_SIZE),
      { expectArray: true }
    );

    if (!membersEnvelope.ok) {
      return {
        rows,
        failed: true,
        error: membersEnvelope.error,
        status: membersEnvelope.status,
        malformed: membersEnvelope.malformed,
        errorLessNon2xx: membersEnvelope.errorLessNon2xx,
        truncated: false,
      };
    }
    const data = membersEnvelope.data;

    let pageLastBusinessId: string | null = null;
    for (const row of data) {
      if (row && typeof row === 'object') {
        const rec = row as Record<string, unknown>;
        rows.push(rec);
        const bid = asString(rec.business_id);
        if (bid) {
          pageLastBusinessId = bid;
        }
      }
    }

    if (data.length < BUSINESS_MEMBERS_PAGE_SIZE) {
      return {
        rows,
        failed: false,
        error: null,
        status: null,
        malformed: false,
        errorLessNon2xx: false,
        truncated: false,
      };
    }
    if (pagesFetched >= BUSINESS_MEMBERS_MAX_PAGES) {
      return {
        rows,
        failed: false,
        error: null,
        status: null,
        malformed: false,
        errorLessNon2xx: false,
        truncated: true,
      };
    }
    if (
      !pageLastBusinessId ||
      (lastBusinessId !== null &&
        pageLastBusinessId.toLowerCase() <= lastBusinessId.toLowerCase())
    ) {
      return {
        rows,
        failed: true,
        error: new Error(
          'Business memberships keyset pagination failed to advance cursor.'
        ),
        status: null,
        malformed: false,
        errorLessNon2xx: false,
        truncated: false,
      };
    }
    lastBusinessId = pageLastBusinessId;
  }

  return {
    rows,
    failed: false,
    error: null,
    status: null,
    malformed: false,
    errorLessNon2xx: false,
    truncated: true,
  };
}

async function fetchOwnerBusinessesByIds(
  adminClient: BusinessesClient,
  businessIds: readonly string[]
): Promise<{
  readonly rows: Record<string, unknown>[];
  readonly failed: boolean;
  readonly error: unknown | null;
  readonly status: number | null;
  readonly malformed: boolean;
  readonly errorLessNon2xx: boolean;
}> {
  const uniqueBusinessIds = Array.from(new Set(businessIds));
  const chunks = chunkArray(uniqueBusinessIds);
  const rows: Record<string, unknown>[] = [];
  const seenIds = new Set<string>();

  for (const businessIdChunk of chunks) {
    const businessesEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('businesses')
        .select(OWNER_BUSINESS_COLUMNS)
        .in('id', businessIdChunk)
        .order('created_at', { ascending: false }),
      { expectArray: true }
    );

    if (!businessesEnvelope.ok) {
      return {
        rows,
        failed: true,
        error: businessesEnvelope.error,
        status: businessesEnvelope.status,
        malformed: businessesEnvelope.malformed,
        errorLessNon2xx: businessesEnvelope.errorLessNon2xx,
      };
    }

    for (const row of businessesEnvelope.data) {
      if (!row || typeof row !== 'object') continue;
      const rec = row as Record<string, unknown>;
      const id = asString(rec.id);
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      rows.push(rec);
    }
  }

  if (chunks.length > 1 && rows.length > 1) {
    rows.sort((a, b) => {
      const aTime = parseReviewTimestampMs(asString(a.created_at));
      const bTime = parseReviewTimestampMs(asString(b.created_at));
      if (aTime !== bTime) {
        return bTime > aTime ? 1 : -1;
      }
      const aId = asString(a.id) ?? '';
      const bId = asString(b.id) ?? '';
      return aId < bId ? -1 : aId > bId ? 1 : 0;
    });
  }

  return {
    rows,
    failed: false,
    error: null,
    status: null,
    malformed: false,
    errorLessNon2xx: false,
  };
}

async function fetchAllOwnerWorkspaceListings(
  adminClient: BusinessesClient,
  businessIds: readonly string[]
): Promise<{
  readonly rows: Record<string, unknown>[];
  readonly failed: boolean;
  readonly error: unknown | null;
  readonly status: number | null;
  readonly malformed: boolean;
  readonly errorLessNon2xx: boolean;
  readonly truncated: boolean;
}> {
  const uniqueBusinessIds = Array.from(new Set(businessIds));
  const chunks = chunkArray(uniqueBusinessIds);
  const rows: Record<string, unknown>[] = [];
  const seenListingIds = new Set<string>();
  let pagesFetched = 0;

  for (const businessIdChunk of chunks) {
    if (pagesFetched >= BUSINESS_LISTINGS_MAX_PAGES) {
      return {
        rows,
        failed: false,
        error: null,
        status: null,
        malformed: false,
        errorLessNon2xx: false,
        truncated: true,
      };
    }

    let lastId: string | null = null;
    while (pagesFetched < BUSINESS_LISTINGS_MAX_PAGES) {
      pagesFetched += 1;
      let query = adminClient
        .schema('rate')
        .from('business_listings')
        .select('id, business_id, item_id, title, status')
        .in('business_id', businessIdChunk);
      if (lastId !== null) {
        query = query.gt('id', lastId);
      }
      const listingsEnvelope = validateBusinessPostgrestEnvelope(
        await query
          .order('id', { ascending: true })
          .limit(BUSINESS_LISTINGS_PAGE_SIZE),
        { expectArray: true }
      );

      if (!listingsEnvelope.ok) {
        return {
          rows,
          failed: true,
          error: listingsEnvelope.error,
          status: listingsEnvelope.status,
          malformed: listingsEnvelope.malformed,
          errorLessNon2xx: listingsEnvelope.errorLessNon2xx,
          truncated: false,
        };
      }
      const data = listingsEnvelope.data;

      let pageLastId: string | null = null;
      for (const row of data) {
        if (row && typeof row === 'object') {
          const rec = row as Record<string, unknown>;
          const rowId = asString(rec.id);
          if (rowId) {
            pageLastId = rowId;
            if (seenListingIds.has(rowId)) continue;
            seenListingIds.add(rowId);
          }
          rows.push(rec);
        }
      }

      if (data.length < BUSINESS_LISTINGS_PAGE_SIZE) {
        break;
      }
      if (pagesFetched >= BUSINESS_LISTINGS_MAX_PAGES) {
        return {
          rows,
          failed: false,
          error: null,
          status: null,
          malformed: false,
          errorLessNon2xx: false,
          truncated: true,
        };
      }
      if (
        !pageLastId ||
        (lastId !== null && pageLastId.toLowerCase() <= lastId.toLowerCase())
      ) {
        return {
          rows,
          failed: true,
          error: new Error(
            'Business listings keyset pagination failed to advance cursor.'
          ),
          status: null,
          malformed: false,
          errorLessNon2xx: false,
          truncated: false,
        };
      }
      lastId = pageLastId;
    }
  }

  if (chunks.length > 1 && rows.length > 1) {
    rows.sort((a, b) => {
      const aId = asString(a.id) ?? '';
      const bId = asString(b.id) ?? '';
      return aId < bId ? -1 : aId > bId ? 1 : 0;
    });
  }

  return {
    rows,
    failed: false,
    error: null,
    status: null,
    malformed: false,
    errorLessNon2xx: false,
    truncated: false,
  };
}

async function loadPublicBusinessesUncached(
  queryParams: NormalizedListPublicBusinessesQuery
): Promise<ListPublicBusinessesResult> {
  if (queryParams.offset > MAX_PUBLIC_BUSINESS_OFFSET) {
    return { businesses: [], total: 0 };
  }

  const readClient = getBusinessesReadClient();
  if (!readClient) {
    return { businesses: [], total: 0, degraded: true };
  }

  const { limit, offset, type, roles: validRoles, q: rawQuery } = queryParams;
  const normalizedDomainQuery = rawQuery
    ? normalizeBusinessDomain(rawQuery)
    : null;
  const cleanTextQuery = rawQuery
    .replace(SAFE_SEARCH_FILTER_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);

  try {
    let query = readClient
      .schema('rate')
      .from('businesses')
      .select(PUBLIC_BUSINESS_COLUMNS, { count: 'exact' })
      .eq('verification_status', 'verified');

    if (type && isBusinessType(type)) {
      query = query.eq('primary_type', type);
    }

    if (validRoles.length > 0) {
      query = query.overlaps('business_roles', validRoles);
    }

    if (cleanTextQuery) {
      const escaped = cleanTextQuery.replace(/[%_,]/g, '');
      if (escaped) {
        const domainTerm = normalizedDomainQuery
          ? normalizedDomainQuery.replace(/[%_,]/g, '')
          : escaped;
        query = query.or(
          `primary_domain.ilike.%${domainTerm}%,name.ilike.%${escaped}%,slug.ilike.%${escaped}%`
        );
      }
    }

    const businessesEnvelope = validateBusinessPostgrestEnvelope(
      await query
        .order('verified_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1),
      { expectArray: true }
    );

    if (!businessesEnvelope.ok) {
      return { businesses: [], total: 0, degraded: true };
    }
    const { data, count } = businessesEnvelope;

    const rows = (data as unknown[]).filter(
      (row): row is Record<string, unknown> =>
        Boolean(row) && typeof row === 'object'
    );
    const businessIds = rows
      .map((row) => asString(row.id))
      .filter((id): id is string => Boolean(id));

    const listingCountByBusiness = new Map<string, number>();
    let listingCountDegraded = false;
    if (businessIds.length > 0) {
      try {
        const businessIdChunks = chunkArray(Array.from(new Set(businessIds)));
        let pagesFetched = 0;
        for (const businessIdChunk of businessIdChunks) {
          if (listingCountDegraded) break;
          if (pagesFetched >= BUSINESS_LISTINGS_MAX_PAGES) {
            listingCountDegraded = true;
            break;
          }
          let lastListingId: string | null = null;
          while (pagesFetched < BUSINESS_LISTINGS_MAX_PAGES) {
            pagesFetched += 1;
            let listingQuery = readClient
              .schema('rate')
              .from('business_listings')
              .select('id, business_id')
              .in('business_id', businessIdChunk)
              .eq('status', 'approved');
            if (lastListingId !== null) {
              listingQuery = listingQuery.gt('id', lastListingId);
            }
            const listingRowsEnvelope = validateBusinessPostgrestEnvelope(
              await listingQuery
                .order('id', { ascending: true })
                .limit(BUSINESS_LISTINGS_PAGE_SIZE),
              { expectArray: true }
            );

            if (!listingRowsEnvelope.ok) {
              listingCountDegraded = true;
              break;
            }
            const listingRows = listingRowsEnvelope.data;

            let pageLastId: string | null = null;
            for (const row of listingRows) {
              if (row && typeof row === 'object') {
                const rec = row as Record<string, unknown>;
                const bid = asString(rec.business_id);
                if (bid) {
                  listingCountByBusiness.set(
                    bid,
                    (listingCountByBusiness.get(bid) ?? 0) + 1
                  );
                }
                const rowId = asString(rec.id);
                if (rowId) {
                  pageLastId = rowId;
                }
              }
            }

            if (listingRows.length < BUSINESS_LISTINGS_PAGE_SIZE) {
              break;
            }

            // If we hit the page cap while still receiving full pages, mark
            // degraded so truncated counts are not cached as authoritative.
            if (pagesFetched >= BUSINESS_LISTINGS_MAX_PAGES) {
              listingCountDegraded = true;
              break;
            }

            if (
              !pageLastId ||
              (lastListingId !== null &&
                pageLastId.toLowerCase() <= lastListingId.toLowerCase())
            ) {
              listingCountDegraded = true;
              break;
            }
            lastListingId = pageLastId;
          }
        }
      } catch {
        // Fail-open listing count
        listingCountDegraded = true;
      }
    }

    const businesses = rows
      .map((row) => {
        const bid = asString(row.id) ?? '';
        return toPublicBusinessProfile(
          row,
          listingCountByBusiness.get(bid) ?? 0
        );
      })
      .filter((item): item is PublicBusinessProfile => item !== null);

    return {
      businesses,
      total:
        typeof count === 'number' && Number.isFinite(count)
          ? count
          : businesses.length,
      ...(listingCountDegraded ? { degraded: true } : {}),
    };
  } catch {
    return { businesses: [], total: 0, degraded: true };
  }
}

const _getCachedPublicBusinessesByKey = cache((serializedParams: string) =>
  withRateDataCache(
    async (rawParams: string) => {
      const parsed = JSON.parse(
        rawParams
      ) as NormalizedListPublicBusinessesQuery;
      const result = await loadPublicBusinessesUncached(parsed);
      if (result.degraded) {
        throw new BusinessCacheBypassError(result);
      }
      return result;
    },
    ['rate-public-businesses-list-v1'],
    {
      revalidate: PUBLIC_BUSINESS_CACHE_REVALIDATE_SEC,
      tags: [RATE_CACHE_TAGS.BUSINESSES],
    }
  )(serializedParams)
);

export async function listPublicBusinesses(
  options: ListPublicBusinessesOptions = {}
): Promise<ListPublicBusinessesResult> {
  const requestedRoles = new Set<BusinessType>();
  let hasRoleFilterInput = false;

  if (options.role != null && String(options.role).trim() !== '') {
    hasRoleFilterInput = true;
    if (isBusinessType(options.role)) {
      requestedRoles.add(options.role);
    }
  }
  if (Array.isArray(options.roles) && options.roles.length > 0) {
    hasRoleFilterInput = true;
    for (const candidate of options.roles) {
      if (isBusinessType(candidate)) {
        requestedRoles.add(candidate);
      }
    }
  }

  const validRoles = Array.from(requestedRoles);
  if (hasRoleFilterInput && validRoles.length === 0) {
    return { businesses: [], total: 0 };
  }

  const safeLimit =
    typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(Math.round(options.limit), 50))
      : 24;
  const safeOffset =
    typeof options.offset === 'number' && Number.isFinite(options.offset)
      ? Math.max(0, Math.round(options.offset))
      : 0;

  // Enforce a hard upper cap on pagination offset so extreme uncached requests
  // return an empty page cleanly without triggering deep Postgres OFFSET scans
  // or polluting the Next.js Data Cache (DOS/Rate#4520).
  if (safeOffset > MAX_PUBLIC_BUSINESS_OFFSET) {
    return { businesses: [], total: 0 };
  }

  const normalizedQuery: NormalizedListPublicBusinessesQuery = {
    q: typeof options.q === 'string' ? options.q.trim().slice(0, 200) : '',
    type: options.type && isBusinessType(options.type) ? options.type : null,
    roles: validRoles,
    limit: safeLimit,
    offset: safeOffset,
  };

  // Skip Data Cache for test overrides, arbitrary free-text `q` searches, and
  // deep pagination offsets (> 480) so unbounded user parameters cannot fill
  // the Next.js Data Cache (DOS/Rate#4514).
  if (
    hasBusinessesReadTestOverride() ||
    normalizedQuery.q.length > 0 ||
    safeOffset > MAX_PUBLIC_BUSINESS_CACHE_OFFSET
  ) {
    return loadPublicBusinessesUncached(normalizedQuery);
  }

  const cacheQuery: NormalizedListPublicBusinessesQuery = {
    ...normalizedQuery,
    roles: [...validRoles].sort(),
  };

  try {
    return await _getCachedPublicBusinessesByKey(
      canonicalizeCacheParams(cacheQuery)
    );
  } catch (err) {
    if (err instanceof BusinessCacheBypassError) {
      return err.fallback as ListPublicBusinessesResult;
    }
    return { businesses: [], total: 0, degraded: true };
  }
}

export async function listPublicBusinessSitemapRows(
  limit: number = BUSINESS_SITEMAP_MAX_ENTRIES,
  options?: { readonly throwOnRuntimeError?: boolean }
): Promise<readonly BusinessSitemapRowInput[]> {
  const readClient = getBusinessesReadClient();
  if (!readClient) {
    return [];
  }

  const boundedLimit =
    typeof limit !== 'number' || Number.isNaN(limit)
      ? BUSINESS_SITEMAP_MAX_ENTRIES
      : limit <= 0
        ? 0
        : Math.min(Math.floor(limit), BUSINESS_SITEMAP_MAX_ENTRIES);
  if (boundedLimit <= 0) {
    return [];
  }

  const failClosed =
    options?.throwOnRuntimeError ?? !isBuildOrUnconfiguredRateEnv();
  const PAGE_SIZE = 1_000;
  const maxPages = Math.ceil(boundedLimit / PAGE_SIZE);
  const rows: BusinessSitemapRowInput[] = [];
  let offset = 0;
  let pagesFetched = 0;

  try {
    while (
      rows.length < boundedLimit &&
      offset < boundedLimit &&
      pagesFetched < maxPages
    ) {
      const pageLimit = Math.min(PAGE_SIZE, boundedLimit - offset);
      pagesFetched += 1;
      const sitemapEnvelope = validateBusinessPostgrestEnvelope(
        await readClient
          .schema('rate')
          .from('businesses')
          .select('slug, updated_at, logo_url')
          .eq('verification_status', 'verified')
          .order('verified_at', { ascending: false, nullsFirst: false })
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(offset, offset + pageLimit - 1),
        { expectArray: true }
      );

      if (!sitemapEnvelope.ok) {
        if (
          (!isNonSchemaBusinessEnvelopeFailure(sitemapEnvelope) &&
            isMissingSchemaTableError(sitemapEnvelope.error)) ||
          !failClosed
        ) {
          return offset === 0 ? [] : rows;
        }
        throw toRuntimeRateDataUnavailableError(
          'business sitemap rows',
          sitemapEnvelope.error
        );
      }
      const data = sitemapEnvelope.data;

      const dataLen = data.length;
      const ownKeys = Object.getOwnPropertyNames(data);
      const indices: number[] = [];
      for (let i = 0; i < ownKeys.length; i += 1) {
        const key = ownKeys[i];
        if (typeof key === 'string' && /^(?:0|[1-9]\d*)$/.test(key)) {
          const idx = Number.parseInt(key, 10);
          if (Number.isSafeInteger(idx) && idx >= 0 && idx < dataLen) {
            indices.push(idx);
          }
        }
      }
      indices.sort((a, b) => a - b);

      for (let i = 0; i < indices.length; i += 1) {
        if (rows.length >= boundedLimit) break;
        const idx = indices[i]!;
        let raw: unknown;
        try {
          if (!Object.prototype.hasOwnProperty.call(data, idx)) continue;
          raw = data[idx];
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const rec = raw as Record<string, unknown>;
          const slug = Object.prototype.hasOwnProperty.call(rec, 'slug')
            ? asString(rec.slug)
            : null;
          if (!slug) continue;
          const updatedAt = Object.prototype.hasOwnProperty.call(
            rec,
            'updated_at'
          )
            ? (asString(rec.updated_at) ?? null)
            : null;
          const logoUrl = Object.prototype.hasOwnProperty.call(rec, 'logo_url')
            ? asString(rec.logo_url)
            : null;
          // Preserve real DB updated_at for sitemap <lastmod> (DOS/Rate#3728) and
          // optional verified logo_url for sitemap <image:loc> (DOS/Rate#3770);
          // keep null/omitted when absent so downstream never fabricates values.
          rows.push({
            slug,
            updated_at: updatedAt,
            ...(logoUrl ? { logo_url: logoUrl } : {}),
          });
        } catch {
          continue;
        }
      }

      if (data.length < pageLimit) {
        break;
      }
      offset += data.length;
    }

    return rows;
  } catch (err) {
    if (isRateDataUnavailableError(err)) {
      throw err;
    }
    if (isMissingSchemaTableError(err) || !failClosed) {
      return offset === 0 ? [] : rows;
    }
    throw toRuntimeRateDataUnavailableError('business sitemap rows', err);
  }
}

export type PublicBusinessDetailResult =
  | {
      readonly status: 'ok';
      readonly detail: PublicBusinessDetail;
      readonly degraded?: boolean;
    }
  | { readonly status: 'invalid_slug' }
  | { readonly status: 'not_found' }
  | { readonly status: 'degraded' };

export function safeDecodeBusinessSlugOrDomain(
  slugOrDomain: string
): string | null {
  if (typeof slugOrDomain !== 'string') return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(slugOrDomain);
  } catch {
    return null;
  }
  const trimmed = decoded.trim();
  if (!trimmed || trimmed.length > 255) return null;
  return trimmed;
}

async function loadPublicBusinessDetailResultUncached(
  normalizedInput: string
): Promise<PublicBusinessDetailResult> {
  const readClient = getBusinessesReadClient();
  if (!readClient) {
    return { status: 'degraded' };
  }

  const normalizedSlug = normalizedInput.toLowerCase();
  const normalizedDomain = normalizeBusinessDomain(normalizedInput);

  try {
    let businessRow: Record<string, unknown> | null = null;
    let queryErrored = false;

    if (isValidPublicBusinessSlug(normalizedSlug)) {
      const slugEnvelope = validateBusinessPostgrestEnvelope(
        await readClient
          .schema('rate')
          .from('businesses')
          .select(PUBLIC_BUSINESS_COLUMNS)
          .eq('verification_status', 'verified')
          .eq('slug', normalizedSlug)
          .maybeSingle(),
        { expectArray: false }
      );
      if (!slugEnvelope.ok) {
        queryErrored = true;
      } else if (slugEnvelope.data) {
        businessRow = slugEnvelope.data;
      }
    }

    if (!businessRow && normalizedDomain) {
      const domainEnvelope = validateBusinessPostgrestEnvelope(
        await readClient
          .schema('rate')
          .from('businesses')
          .select(PUBLIC_BUSINESS_COLUMNS)
          .eq('verification_status', 'verified')
          .eq('primary_domain', normalizedDomain)
          .maybeSingle(),
        { expectArray: false }
      );
      if (!domainEnvelope.ok) {
        queryErrored = true;
      } else if (domainEnvelope.data) {
        businessRow = domainEnvelope.data;
      }
    }

    if (!businessRow) {
      return queryErrored ? { status: 'degraded' } : { status: 'not_found' };
    }
    const businessId = asString(businessRow.id);
    if (!businessId) {
      return { status: 'not_found' };
    }

    const listingsEnvelope = validateBusinessPostgrestEnvelope(
      await readClient
        .schema('rate')
        .from('business_listings')
        .select(PUBLIC_LISTING_COLUMNS, { count: 'exact' })
        .eq('business_id', businessId)
        .eq('status', 'approved')
        .order('created_at', { ascending: false })
        .limit(100),
      { expectArray: true }
    );

    const listingsDegraded = !listingsEnvelope.ok;
    const rawListingsCount = listingsEnvelope.ok
      ? listingsEnvelope.count
      : null;
    const listingRecords = listingsEnvelope.ok
      ? listingsEnvelope.data.filter(
          (row): row is Record<string, unknown> =>
            Boolean(row) && typeof row === 'object'
        )
      : [];

    const enrichment = await fetchEnrichedItemMetaMap(
      readClient,
      listingRecords
        .map((r) => asString(r.item_id))
        .filter((v): v is string => Boolean(v)),
      listingRecords
        .map((r) => asString(r.master_product_id))
        .filter((v): v is string => Boolean(v))
    );

    const listings = listingRecords
      .map((row) => toPublicBusinessListing(row, enrichment))
      .filter((item): item is PublicBusinessListing => item !== null);

    const exactApprovedListingCount =
      !listingsDegraded &&
      typeof rawListingsCount === 'number' &&
      Number.isFinite(rawListingsCount) &&
      rawListingsCount >= 0
        ? rawListingsCount
        : null;

    const business = toPublicBusinessProfile(
      businessRow,
      exactApprovedListingCount ?? listings.length
    );
    if (!business) {
      return { status: 'not_found' };
    }

    const degraded = listingsDegraded || enrichment.degraded;
    return {
      status: 'ok',
      detail: { business, listings },
      ...(degraded ? { degraded: true } : {}),
    };
  } catch {
    return { status: 'degraded' };
  }
}

const _getCachedPublicBusinessDetailByKey = cache(
  (normalizedLookupKey: string, slugTag: string | null) =>
    withRateDataCache(
      async (lookupKey: string) => {
        const result = await loadPublicBusinessDetailResultUncached(lookupKey);
        // Never cache transient errors or negative `not_found` lookups so a
        // newly verified business is visible immediately and 404 probes cannot
        // fill the Data Cache.
        if (
          result.status === 'degraded' ||
          result.status === 'not_found' ||
          (result.status === 'ok' && result.degraded === true)
        ) {
          throw new BusinessCacheBypassError(result);
        }
        return result;
      },
      ['rate-public-business-detail-v1', normalizedLookupKey],
      {
        revalidate: PUBLIC_BUSINESS_CACHE_REVALIDATE_SEC,
        tags: [
          RATE_CACHE_TAGS.BUSINESSES,
          ...(slugTag && slugTag !== 'rate:business:' ? [slugTag] : []),
        ],
      }
    )(normalizedLookupKey)
);

export async function getPublicBusinessDetailResult(
  slugOrDomain: string
): Promise<PublicBusinessDetailResult> {
  const trimmed = safeDecodeBusinessSlugOrDomain(slugOrDomain);
  if (!trimmed) {
    return { status: 'invalid_slug' };
  }

  const lowerInput = trimmed.toLowerCase();
  const isSlug = isValidPublicBusinessSlug(lowerInput);
  const canonicalDomain = isSlug ? null : normalizeBusinessDomain(trimmed);
  const normalizedLookupKey = isSlug
    ? lowerInput
    : (canonicalDomain ?? lowerInput);

  if (hasBusinessesReadTestOverride()) {
    return loadPublicBusinessDetailResultUncached(normalizedLookupKey);
  }

  // Inputs that are neither a valid slug nor a canonical domain cannot match
  // any business row; bypass the Data Cache so malformed probes never touch it.
  if (!isSlug && !canonicalDomain) {
    return loadPublicBusinessDetailResultUncached(normalizedLookupKey);
  }

  const slugTag = isSlug ? businessCacheTag(lowerInput) : null;

  try {
    return await _getCachedPublicBusinessDetailByKey(
      normalizedLookupKey,
      slugTag
    );
  } catch (err) {
    if (err instanceof BusinessCacheBypassError) {
      return err.fallback as PublicBusinessDetailResult;
    }
    return { status: 'degraded' };
  }
}

export async function getPublicBusinessDetail(
  slugOrDomain: string
): Promise<PublicBusinessDetail | null> {
  const result = await getPublicBusinessDetailResult(slugOrDomain);
  return result.status === 'ok' ? result.detail : null;
}

interface NormalizedOrgRatingIdentity extends BusinessIdentityInput {
  readonly id: string;
}

async function loadPublicBusinessOrganizationRatingUncached(
  business: NormalizedOrgRatingIdentity
): Promise<{
  readonly rating: AggregateRatingJsonLdNode | null;
  readonly degraded: boolean;
}> {
  const readClient = getBusinessesReadClient();
  if (!readClient) {
    return { rating: null, degraded: true };
  }

  const PAGE_SIZE = 100;
  const MAX_ORG_LISTINGS = 200;
  const maxPages = Math.ceil(MAX_ORG_LISTINGS / PAGE_SIZE);
  const listingRecords: Record<string, unknown>[] = [];
  let offset = 0;
  let pagesFetched = 0;

  try {
    while (
      listingRecords.length < MAX_ORG_LISTINGS &&
      offset < MAX_ORG_LISTINGS &&
      pagesFetched < maxPages
    ) {
      const pageLimit = Math.min(PAGE_SIZE, MAX_ORG_LISTINGS - offset);
      pagesFetched += 1;
      const orgListingsEnvelope = validateBusinessPostgrestEnvelope(
        await readClient
          .schema('rate')
          .from('business_listings')
          .select(PUBLIC_LISTING_COLUMNS)
          .eq('business_id', business.id)
          .eq('status', 'approved')
          .eq('listing_kind', 'organization')
          .eq('relationship_role', 'owner')
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(offset, offset + pageLimit - 1),
        { expectArray: true }
      );

      if (!orgListingsEnvelope.ok) {
        return { rating: null, degraded: true };
      }
      const data = orgListingsEnvelope.data;

      for (const row of data) {
        if (listingRecords.length >= MAX_ORG_LISTINGS) break;
        if (row && typeof row === 'object') {
          listingRecords.push(row as Record<string, unknown>);
        }
      }

      if (data.length < pageLimit) {
        break;
      }
      offset += data.length;
    }

    if (listingRecords.length === 0) {
      return { rating: null, degraded: false };
    }

    const enrichment = await fetchEnrichedItemMetaMap(
      readClient,
      listingRecords
        .map((r) => asString(r.item_id))
        .filter((v): v is string => Boolean(v)),
      listingRecords
        .map((r) => asString(r.master_product_id))
        .filter((v): v is string => Boolean(v))
    );

    const orgListings = listingRecords
      .map((row) => toPublicBusinessListing(row, enrichment))
      .filter((item): item is PublicBusinessListing => item !== null);

    return {
      rating: computeBusinessAggregateRating(orgListings, business) ?? null,
      degraded: enrichment.degraded,
    };
  } catch {
    return { rating: null, degraded: true };
  }
}

const _getCachedPublicBusinessOrgRatingByKey = cache(
  (businessId: string, slugTag: string | null, serializedIdentity: string) =>
    withRateDataCache(
      async (rawIdentity: string) => {
        const parsed = JSON.parse(rawIdentity) as NormalizedOrgRatingIdentity;
        const { rating, degraded } =
          await loadPublicBusinessOrganizationRatingUncached(parsed);
        if (degraded) {
          throw new BusinessCacheBypassError<AggregateRatingJsonLdNode | null>(
            rating
          );
        }
        return rating;
      },
      ['rate-public-business-org-rating-v1', businessId],
      {
        revalidate: PUBLIC_BUSINESS_CACHE_REVALIDATE_SEC,
        tags: [
          RATE_CACHE_TAGS.BUSINESSES,
          ...(slugTag && slugTag !== 'rate:business:' ? [slugTag] : []),
        ],
      }
    )(serializedIdentity)
);

/**
 * Loads a verified business's own organization `AggregateRating` independently
 * of the 100-row listing-card window in `getPublicBusinessDetail`, so adding
 * newer product/service/place listings never hides the business's rating.
 */
export interface PublicBusinessOrganizationRatingResult {
  readonly rating: AggregateRatingJsonLdNode | null;
  readonly degraded: boolean;
}

export async function getPublicBusinessOrganizationRatingResult(
  business: BusinessIdentityInput & { readonly id: string }
): Promise<PublicBusinessOrganizationRatingResult> {
  if (!isValidUuid(business.id)) {
    return { rating: null, degraded: false };
  }

  const normalizedIdentity: NormalizedOrgRatingIdentity = {
    id: business.id,
    slug: business.slug ?? null,
    name: business.name ?? null,
    legal_name: business.legal_name ?? null,
  };

  if (hasBusinessesReadTestOverride()) {
    const { rating, degraded } =
      await loadPublicBusinessOrganizationRatingUncached(normalizedIdentity);
    return { rating, degraded };
  }

  const cleanSlug =
    typeof normalizedIdentity.slug === 'string'
      ? normalizedIdentity.slug.trim().toLowerCase()
      : '';
  const slugTag =
    cleanSlug && isValidPublicBusinessSlug(cleanSlug)
      ? businessCacheTag(cleanSlug)
      : null;

  try {
    const rating = await _getCachedPublicBusinessOrgRatingByKey(
      normalizedIdentity.id,
      slugTag,
      canonicalizeCacheParams(normalizedIdentity)
    );
    return { rating, degraded: false };
  } catch (err) {
    if (err instanceof BusinessCacheBypassError) {
      return {
        rating: err.fallback as AggregateRatingJsonLdNode | null,
        degraded: true,
      };
    }
    return { rating: null, degraded: true };
  }
}

export async function getPublicBusinessOrganizationRating(
  business: BusinessIdentityInput & { readonly id: string }
): Promise<AggregateRatingJsonLdNode | null> {
  const { rating } = await getPublicBusinessOrganizationRatingResult(business);
  return rating;
}

// =============================================================================
// 2. Authenticated Owner Workspace Functions
// =============================================================================

export type ServiceError = {
  readonly ok: false;
  readonly status: 400 | 401 | 403 | 404 | 409 | 500 | 503;
  readonly code: string;
  readonly error: string;
};

function emptyListingCounts(): OwnerBusinessListingCounts {
  return {
    total: 0,
    draft: 0,
    pending_review: 0,
    approved: 0,
    rejected: 0,
    archived: 0,
  };
}

/**
 * @internal Exported for unit tests.
 */
export function postgrestFailureStatus(
  failure: BusinessPostgrestEnvelopeFailureMeta | number | null
): 500 | 503 {
  const status =
    typeof failure === 'object' && failure !== null ? failure.status : failure;
  const malformed =
    typeof failure === 'object' && failure !== null ? failure.malformed : false;
  const errorLessNon2xx =
    typeof failure === 'object' && failure !== null
      ? failure.errorLessNon2xx
      : false;

  if (
    malformed ||
    errorLessNon2xx ||
    status === 0 ||
    status === 204 ||
    status === 205 ||
    status === 429 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    (status !== null &&
      (status < 200 ||
        (status >= 300 && status < 400) ||
        (status >= 520 && status <= 599)))
  ) {
    return 503;
  }
  return 500;
}

type ActiveMembershipResult =
  | { readonly ok: true; readonly role: BusinessMemberRole }
  | {
      readonly ok: false;
      readonly reason: 'not_member' | 'schema_unavailable' | 'query_failed';
      readonly status: number | null;
      readonly malformed: boolean;
      readonly errorLessNon2xx: boolean;
    };

async function getActiveMembership(
  client: BusinessesClient,
  businessId: string,
  userId: string
): Promise<ActiveMembershipResult> {
  try {
    const envelope = validateBusinessPostgrestEnvelope(
      await client
        .schema('rate')
        .from('business_members')
        .select('role, status')
        .eq('business_id', businessId)
        .eq('user_id', userId)
        .eq('status', 'active')
        .maybeSingle(),
      { expectArray: false }
    );
    if (!envelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(envelope)) {
        return {
          ok: false,
          reason: 'schema_unavailable',
          status: envelope.status,
          malformed: false,
          errorLessNon2xx: false,
        };
      }
      return {
        ok: false,
        reason: 'query_failed',
        status: envelope.status,
        malformed: envelope.malformed,
        errorLessNon2xx: envelope.errorLessNon2xx,
      };
    }
    if (!envelope.data) {
      return {
        ok: false,
        reason: 'not_member',
        status: envelope.status,
        malformed: false,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      role: toMemberRole(envelope.data.role),
    };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        reason: 'schema_unavailable',
        status: null,
        malformed: false,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: false,
      reason: 'query_failed',
      status: null,
      malformed: false,
      errorLessNon2xx: false,
    };
  }
}

export async function getOwnerBusinessWorkspace(
  adminClient: BusinessesClient,
  userId: string
): Promise<
  | {
      readonly ok: true;
      readonly businesses: readonly OwnerBusinessSummary[];
      readonly legacy_claims: readonly OwnerLegacyClaim[];
      readonly reviews: readonly OwnerBusinessReviewItem[];
      readonly reviews_degraded?: boolean;
    }
  | ServiceError
> {
  try {
    const membersResult = await fetchAllOwnerBusinessMembers(
      adminClient,
      userId
    );

    if (membersResult.failed) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(membersResult)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business profiles schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(membersResult),
        code: 'WORKSPACE_QUERY_FAILED',
        error: 'Failed to load business memberships.',
      };
    }

    if (membersResult.truncated) {
      return {
        ok: false,
        status: 503,
        code: 'WORKSPACE_MEMBERSHIPS_TRUNCATED',
        error:
          'Business memberships exceeded the workspace pagination cap; workspace could not be loaded.',
      };
    }

    const roleByBusinessId = new Map<string, BusinessMemberRole>();
    const businessIds: string[] = [];
    for (const row of membersResult.rows) {
      const bid = asString(row.business_id);
      if (!bid) continue;
      if (!roleByBusinessId.has(bid)) {
        businessIds.push(bid);
      }
      roleByBusinessId.set(bid, toMemberRole(row.role));
    }

    const businesses: OwnerBusinessSummary[] = [];
    const verifiedBusinessIds = new Set<string>();
    const listingByItemId = new Map<
      string,
      { businessId: string; listingId: string; title: string }
    >();

    if (businessIds.length > 0) {
      const [businessesResult, listingsPageResult] = await Promise.all([
        fetchOwnerBusinessesByIds(adminClient, businessIds),
        fetchAllOwnerWorkspaceListings(adminClient, businessIds),
      ]);

      const bizRows = businessesResult.rows;

      if (businessesResult.failed) {
        if (isSchemaUnavailableBusinessEnvelopeFailure(businessesResult)) {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Business profiles schema is not available yet.',
          };
        }
        return {
          ok: false,
          status: postgrestFailureStatus(businessesResult),
          code: 'BUSINESS_QUERY_FAILED',
          error: 'Failed to load businesses.',
        };
      }

      if (listingsPageResult.failed) {
        if (isSchemaUnavailableBusinessEnvelopeFailure(listingsPageResult)) {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Business profiles schema is not available yet.',
          };
        }
        return {
          ok: false,
          status: postgrestFailureStatus(listingsPageResult),
          code: 'BUSINESS_LISTINGS_QUERY_FAILED',
          error: 'Failed to load business listings.',
        };
      }

      if (listingsPageResult.truncated) {
        return {
          ok: false,
          status: 503,
          code: 'BUSINESS_LISTINGS_TRUNCATED',
          error:
            'Business listings exceeded the workspace pagination cap; exact counts could not be loaded.',
        };
      }

      // Build verifiedBusinessIds before populating listingByItemId so an
      // unverified business listing with a higher UUID can never overwrite a
      // verified business listing for the same item.
      if (Array.isArray(bizRows)) {
        for (const row of bizRows) {
          if (!row || typeof row !== 'object') continue;
          const rec = row as Record<string, unknown>;
          const id = asString(rec.id);
          if (!id) continue;
          if (
            isBusinessVerificationStatus(rec.verification_status) &&
            rec.verification_status === 'verified'
          ) {
            verifiedBusinessIds.add(id);
          }
        }
      }

      const listingRows = listingsPageResult.rows;

      const countsByBiz = new Map<
        string,
        {
          total: number;
          draft: number;
          pending_review: number;
          approved: number;
          rejected: number;
          archived: number;
        }
      >();

      if (Array.isArray(listingRows)) {
        for (const row of listingRows) {
          if (!row || typeof row !== 'object') continue;
          const rec = row as Record<string, unknown>;
          const bid = asString(rec.business_id);
          if (!bid) continue;
          const counts = countsByBiz.get(bid) ?? {
            total: 0,
            draft: 0,
            pending_review: 0,
            approved: 0,
            rejected: 0,
            archived: 0,
          };
          counts.total += 1;
          const status = isBusinessListingStatus(rec.status)
            ? rec.status
            : 'draft';
          counts[status] += 1;
          countsByBiz.set(bid, counts);

          const itemId = asString(rec.item_id);
          const listingId = asString(rec.id);
          if (
            status === 'approved' &&
            itemId &&
            listingId &&
            verifiedBusinessIds.has(bid) &&
            !listingByItemId.has(itemId)
          ) {
            listingByItemId.set(itemId, {
              businessId: bid,
              listingId,
              title: asString(rec.title) ?? '',
            });
          }
        }
      }

      if (Array.isArray(bizRows)) {
        for (const row of bizRows) {
          if (!row || typeof row !== 'object') continue;
          const rec = row as Record<string, unknown>;
          const id = asString(rec.id);
          const slug = asString(rec.slug);
          const name = asString(rec.name);
          if (!id || !slug || !name) continue;
          const primaryType = isBusinessType(rec.primary_type)
            ? rec.primary_type
            : 'other';
          const verificationStatus = isBusinessVerificationStatus(
            rec.verification_status
          )
            ? rec.verification_status
            : 'pending';

          businesses.push({
            id,
            slug,
            name,
            legal_name: asString(rec.legal_name),
            primary_type: primaryType,
            business_roles: normalizeBusinessRolesInput(
              primaryType,
              rec.business_roles
            ),
            country_code: asString(rec.country_code) ?? 'VN',
            website_url: asString(rec.website_url),
            primary_domain: asString(rec.primary_domain),
            additional_domains: Array.isArray(rec.additional_domains)
              ? rec.additional_domains.filter(
                  (d): d is string => typeof d === 'string'
                )
              : [],
            contact_email: asString(rec.contact_email),
            contact_phone: asString(rec.contact_phone),
            tax_id: asString(rec.tax_id),
            logo_url: asString(rec.logo_url),
            description: asString(rec.description),
            verification_status: verificationStatus,
            domain_verified_at: asString(rec.domain_verified_at),
            verified_at: asString(rec.verified_at),
            member_role: roleByBusinessId.get(id) ?? 'responder',
            listing_counts: countsByBiz.get(id) ?? emptyListingCounts(),
            created_at: asString(rec.created_at) ?? new Date(0).toISOString(),
            updated_at: asString(rec.updated_at) ?? new Date(0).toISOString(),
          });
        }
      }
    }

    // Load user's legacy business_claims (fail-open only if table/column not migrated).
    const legacyClaims: OwnerLegacyClaim[] = [];
    try {
      const claimsEnvelope = validateBusinessPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('business_claims')
          .select(
            'id, item_id, merchant_id, business_id, business_email, verification_method, status, verified_at, created_at'
          )
          .eq('claimant_user_id', userId)
          .order('created_at', { ascending: false })
          .limit(50),
        { expectArray: true }
      );

      if (!claimsEnvelope.ok) {
        if (!isSchemaUnavailableBusinessEnvelopeFailure(claimsEnvelope)) {
          return {
            ok: false,
            status: postgrestFailureStatus(claimsEnvelope),
            code: 'LEGACY_CLAIMS_QUERY_FAILED',
            error: 'Failed to load legacy business claims.',
          };
        }
      } else if (claimsEnvelope.data.length > 0) {
        const claimRecords = claimsEnvelope.data.filter(
          (r): r is Record<string, unknown> =>
            Boolean(r) && typeof r === 'object'
        );
        const claimEnrichment = await fetchEnrichedItemMetaMap(
          adminClient,
          claimRecords
            .map((r) => asString(r.item_id))
            .filter((v): v is string => Boolean(v)),
          []
        );
        for (const rec of claimRecords) {
          const id = asString(rec.id);
          const itemId = asString(rec.item_id);
          if (!id || !itemId) continue;
          const statusRaw = asString(rec.status);
          const status =
            statusRaw === 'verified' ||
            statusRaw === 'rejected' ||
            statusRaw === 'revoked'
              ? statusRaw
              : 'pending';
          const meta = claimEnrichment.byItemId.get(itemId) ?? null;
          legacyClaims.push({
            id,
            item_id: itemId,
            merchant_id: asString(rec.merchant_id),
            business_id: asString(rec.business_id),
            business_email: asString(rec.business_email),
            verification_method:
              asString(rec.verification_method) ?? 'manual_docs',
            status,
            verified_at: asString(rec.verified_at),
            created_at: asString(rec.created_at) ?? new Date(0).toISOString(),
            item_slug: meta?.slug ?? null,
            item_name: meta?.name ?? null,
            item_category_slug: meta?.category_slug ?? null,
            public_href: buildPublicItemHref(
              meta?.category_slug ?? null,
              meta?.slug ?? null
            ),
          });
        }
      }
    } catch (error) {
      if (!isSchemaUnavailableError(error)) {
        return {
          ok: false,
          status: 500,
          code: 'LEGACY_CLAIMS_QUERY_FAILED',
          error: 'Failed to load legacy business claims.',
        };
      }
    }

    // Load recent customer reviews on verified businesses' approved linked items.
    const reviews: OwnerBusinessReviewItem[] = [];
    let reviewsDegraded = false;
    const verifiedItemIds = Array.from(listingByItemId.entries())
      .filter(([, entry]) => verifiedBusinessIds.has(entry.businessId))
      .map(([itemId]) => itemId);

    if (verifiedItemIds.length > 0) {
      try {
        const maxItems =
          OWNER_INBOX_ITEM_CHUNK_SIZE * OWNER_INBOX_MAX_ITEM_CHUNKS;
        if (verifiedItemIds.length > maxItems) {
          reviewsDegraded = true;
        }
        const boundedVerifiedItemIds = verifiedItemIds.slice(0, maxItems);
        const chunks: string[][] = [];
        for (
          let i = 0;
          i < boundedVerifiedItemIds.length;
          i += OWNER_INBOX_ITEM_CHUNK_SIZE
        ) {
          chunks.push(
            boundedVerifiedItemIds.slice(i, i + OWNER_INBOX_ITEM_CHUNK_SIZE)
          );
        }

        const candidateById = new Map<
          string,
          {
            readonly id: string;
            readonly itemId: string;
            readonly authorName: string;
            readonly ratingStar: number;
            readonly comment: string | null;
            readonly sellerReply: string | null;
            readonly sellerReplyAt: string | null;
            readonly createdAt: string | null;
          }
        >();

        const fetchReviewChunkWithRetry = async (
          chunk: readonly string[]
        ): Promise<{
          readonly ok: boolean;
          readonly rows: readonly unknown[];
        }> => {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const reviewsEnvelope = validateBusinessPostgrestEnvelope(
                await adminClient
                  .schema('rate')
                  .from('reviews')
                  .select(
                    'id, item_id, author_name, rating_star, comment, seller_reply, seller_reply_at, created_at'
                  )
                  .in('item_id', [...chunk])
                  .order('created_at', { ascending: false, nullsFirst: false })
                  .order('id', { ascending: false })
                  .limit(OWNER_INBOX_REVIEW_LIMIT),
                { expectArray: true }
              );

              if (reviewsEnvelope.ok) {
                return { ok: true, rows: reviewsEnvelope.data };
              }
            } catch {
              // Retry once on transient chunk failure
            }
          }
          return { ok: false, rows: [] };
        };

        for (
          let batchStart = 0;
          batchStart < chunks.length;
          batchStart += OWNER_INBOX_CHUNK_CONCURRENCY
        ) {
          const batchChunks = chunks.slice(
            batchStart,
            batchStart + OWNER_INBOX_CHUNK_CONCURRENCY
          );
          const settled = await Promise.allSettled(
            batchChunks.map((chunk) => fetchReviewChunkWithRetry(chunk))
          );

          for (const outcome of settled) {
            if (outcome.status !== 'fulfilled' || !outcome.value.ok) {
              reviewsDegraded = true;
              continue;
            }
            for (const row of outcome.value.rows) {
              if (!row || typeof row !== 'object') continue;
              const rec = row as Record<string, unknown>;
              const id = asString(rec.id);
              const itemId = asString(rec.item_id);
              if (!id || !itemId || candidateById.has(id)) continue;
              if (!listingByItemId.has(itemId)) continue;
              candidateById.set(id, {
                id,
                itemId,
                authorName: asString(rec.author_name) ?? 'Rate Member',
                ratingStar: Math.max(
                  1,
                  Math.min(5, asFiniteNumber(rec.rating_star) ?? 5)
                ),
                comment: asString(rec.comment),
                sellerReply: asString(rec.seller_reply),
                sellerReplyAt: asString(rec.seller_reply_at),
                createdAt: asString(rec.created_at),
              });
            }
          }
        }

        const topReviews = Array.from(candidateById.values())
          .sort((a, b) => {
            const aTime = parseReviewTimestampMs(a.createdAt);
            const bTime = parseReviewTimestampMs(b.createdAt);
            if (aTime !== bTime) {
              return bTime > aTime ? 1 : -1;
            }
            return b.id < a.id ? -1 : b.id > a.id ? 1 : 0;
          })
          .slice(0, OWNER_INBOX_REVIEW_LIMIT);

        const topReviewItemIds = Array.from(
          new Set(topReviews.map((entry) => entry.itemId))
        );
        const reviewEnrichment =
          topReviewItemIds.length > 0
            ? await fetchEnrichedItemMetaMap(adminClient, topReviewItemIds, [])
            : {
                byItemId: new Map<string, EnrichedItemMeta>(),
                byMasterId: new Map<string, EnrichedItemMeta>(),
                degraded: false,
              };

        for (const entry of topReviews) {
          const mapping = listingByItemId.get(entry.itemId);
          if (!mapping) continue;
          const meta = reviewEnrichment.byItemId.get(entry.itemId) ?? null;
          reviews.push({
            id: entry.id,
            business_id: mapping.businessId,
            listing_id: mapping.listingId,
            item_id: entry.itemId,
            item_name: meta?.name ?? (mapping.title || null),
            public_href: buildPublicItemHref(
              meta?.category_slug ?? null,
              meta?.slug ?? null
            ),
            author_name: entry.authorName,
            rating_star: entry.ratingStar,
            comment: entry.comment,
            seller_reply: entry.sellerReply,
            seller_reply_at: entry.sellerReplyAt,
            created_at: entry.createdAt,
          });
        }
      } catch {
        // Fail-open reviews inbox while signaling partial/missing data
        reviewsDegraded = true;
      }
    }

    return {
      ok: true,
      businesses,
      legacy_claims: legacyClaims,
      reviews,
      ...(reviewsDegraded ? { reviews_degraded: true } : {}),
    };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business profiles schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'WORKSPACE_QUERY_FAILED',
      error: 'Failed to load business workspace.',
    };
  }
}

export interface CreateOwnerBusinessInput {
  readonly name: unknown;
  readonly legal_name?: unknown;
  readonly primary_type: unknown;
  readonly business_roles?: unknown;
  readonly website_url: unknown;
  readonly country_code?: unknown;
  readonly contact_email?: unknown;
  readonly contact_phone?: unknown;
  readonly tax_id?: unknown;
  readonly description?: unknown;
  readonly logo_url?: unknown;
}

export async function createOwnerBusiness(
  adminClient: BusinessesClient,
  userId: string,
  input: CreateOwnerBusinessInput
): Promise<
  { readonly ok: true; readonly business: OwnerBusinessSummary } | ServiceError
> {
  const name =
    typeof input.name === 'string'
      ? sanitizePlacePhotoText(input.name, BUSINESS_NAME_MAX)
      : '';
  if (name.length < 2) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUSINESS_NAME',
      error: 'Business name must be between 2 and 160 characters.',
    };
  }

  if (!isBusinessType(input.primary_type)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUSINESS_TYPE',
      error: 'Invalid primary_type.',
    };
  }
  const primaryType = input.primary_type;

  if (
    input.business_roles !== undefined &&
    (!Array.isArray(input.business_roles) ||
      input.business_roles.some((r) => !isBusinessType(r)))
  ) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUSINESS_ROLES',
      error: 'Invalid business_roles array.',
    };
  }
  const businessRoles = normalizeBusinessRolesInput(
    primaryType,
    input.business_roles
  );

  if (typeof input.website_url !== 'string' || !input.website_url.trim()) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WEBSITE_URL',
      error: 'A valid public business website URL is required.',
    };
  }
  const normalizedSite = normalizeBusinessWebsiteUrl(input.website_url);
  if (!normalizedSite) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WEBSITE_URL',
      error:
        'Website URL must contain a valid public domain (no IP addresses or localhost).',
    };
  }

  const countryRaw =
    typeof input.country_code === 'string' && input.country_code.trim()
      ? input.country_code.trim().toUpperCase()
      : 'VN';
  if (!COUNTRY_CODE_RE.test(countryRaw)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_COUNTRY_CODE',
      error: 'country_code must be a 2-letter ISO code (e.g. VN, US, CZ).',
    };
  }

  const legalName =
    typeof input.legal_name === 'string' && input.legal_name.trim()
      ? sanitizePlacePhotoText(input.legal_name, BUSINESS_LEGAL_NAME_MAX)
      : null;
  if (legalName !== null && legalName.length < 2) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_LEGAL_NAME',
      error: 'legal_name must be at least 2 characters when provided.',
    };
  }

  const contactEmail =
    typeof input.contact_email === 'string' && input.contact_email.trim()
      ? sanitizePlacePhotoText(
          input.contact_email.toLowerCase(),
          BUSINESS_EMAIL_MAX
        )
      : null;
  if (contactEmail !== null && !EMAIL_RE.test(contactEmail)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CONTACT_EMAIL',
      error: 'Invalid contact_email format.',
    };
  }

  const contactPhone =
    typeof input.contact_phone === 'string' && input.contact_phone.trim()
      ? sanitizePlacePhotoText(input.contact_phone, BUSINESS_PHONE_MAX)
      : null;

  const taxId =
    typeof input.tax_id === 'string' && input.tax_id.trim()
      ? sanitizePlacePhotoText(input.tax_id, BUSINESS_TAX_ID_MAX)
      : null;

  const description =
    typeof input.description === 'string' && input.description.trim()
      ? sanitizePlacePhotoText(input.description, BUSINESS_DESCRIPTION_MAX)
      : null;

  const logoUrl =
    typeof input.logo_url === 'string' && input.logo_url.trim()
      ? sanitizePlacePhotoText(input.logo_url, 500)
      : null;
  if (logoUrl !== null && !SAFE_LOGO_URL_RE.test(logoUrl)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_LOGO_URL',
      error: 'logo_url must be a valid https:// URL.',
    };
  }

  try {
    // Reject if another verified business already owns this normalized primary_domain.
    const domainCheckEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('businesses')
        .select('id')
        .eq('primary_domain', normalizedSite.domain)
        .eq('verification_status', 'verified')
        .limit(1),
      { expectArray: true }
    );

    if (!domainCheckEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(domainCheckEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business profiles schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(domainCheckEnvelope),
        code: 'DOMAIN_CHECK_FAILED',
        error: 'Could not check domain availability.',
      };
    }

    if (domainCheckEnvelope.data.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'DOMAIN_ALREADY_VERIFIED',
        error: `A verified business already exists for domain ${normalizedSite.domain}.`,
      };
    }

    const baseSlug = buildBusinessSlug(name, normalizedSite.domain);
    let createdRow: Record<string, unknown> | null = null;
    let lastError: unknown = null;
    let lastStatus: number | null = null;
    let lastFailure: BusinessPostgrestEnvelopeFailure | null = null;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const slug =
        attempt === 0
          ? baseSlug
          : `${baseSlug.slice(0, 72)}-${randomBytes(3).toString('hex')}`;

      const insertEnvelope = validateBusinessPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('businesses')
          .insert({
            slug,
            name,
            legal_name: legalName,
            primary_type: primaryType,
            business_roles: businessRoles,
            country_code: countryRaw,
            website_url: normalizedSite.url,
            primary_domain: normalizedSite.domain,
            contact_email: contactEmail,
            contact_phone: contactPhone,
            tax_id: taxId,
            logo_url: logoUrl,
            description,
            verification_status: 'pending',
            created_by: userId,
          })
          .select(OWNER_BUSINESS_COLUMNS)
          .single(),
        { expectArray: false }
      );

      if (insertEnvelope.ok && insertEnvelope.data) {
        createdRow = insertEnvelope.data;
        break;
      }

      lastStatus = insertEnvelope.status;
      if (insertEnvelope.ok) {
        lastFailure = null;
        lastError = new Error('Created business row payload was empty.');
        break;
      }

      lastFailure = insertEnvelope;
      lastError = insertEnvelope.error;
      if (isSchemaUnavailableBusinessEnvelopeFailure(insertEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business profiles schema is not available yet.',
        };
      }

      if (!isNonSchemaBusinessEnvelopeFailure(insertEnvelope)) {
        const pgCode = parsePgErrorCode(insertEnvelope.error);
        const details = parsePgErrorDetails(insertEnvelope.error);
        if (pgCode === '23505' && details.includes('verified_domain')) {
          return {
            ok: false,
            status: 409,
            code: 'DOMAIN_ALREADY_VERIFIED',
            error: `A verified business already exists for domain ${normalizedSite.domain}.`,
          };
        }
        if (pgCode === '23505' && details.includes('slug')) {
          continue;
        }
      }
      break;
    }

    if (!createdRow) {
      if (
        lastFailure
          ? isSchemaUnavailableBusinessEnvelopeFailure(lastFailure)
          : isSchemaUnavailableError(lastError)
      ) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business profiles schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(lastFailure ?? lastStatus),
        code: 'BUSINESS_CREATE_FAILED',
        error: 'Could not create business profile.',
      };
    }

    const businessId = asString(createdRow.id);
    if (!businessId) {
      return {
        ok: false,
        status: 500,
        code: 'BUSINESS_CREATE_FAILED',
        error: 'Created business is missing an id.',
      };
    }

    // Atomically create the caller's owner membership; roll back business if this fails.
    const memberInsertEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient.schema('rate').from('business_members').insert({
        business_id: businessId,
        user_id: userId,
        role: 'owner',
        status: 'active',
      }),
      { expectArray: null }
    );

    if (!memberInsertEnvelope.ok) {
      let rollbackOk = false;
      let rollbackStatus: number | null = null;
      let rollbackFailure: BusinessPostgrestEnvelopeFailure | null = null;
      let rollbackError: unknown = null;

      try {
        const rollbackEnvelope = validateBusinessPostgrestEnvelope(
          await adminClient
            .schema('rate')
            .from('businesses')
            .delete()
            .eq('id', businessId),
          { expectArray: null }
        );
        rollbackOk = rollbackEnvelope.ok;
        rollbackStatus = rollbackEnvelope.status;
        if (!rollbackEnvelope.ok) {
          rollbackFailure = rollbackEnvelope;
          rollbackError = rollbackEnvelope.error;
        }
      } catch (err) {
        rollbackOk = false;
        rollbackError = err;
      }

      if (!rollbackOk) {
        log.error(
          'business creation rollback failed after member insert error',
          {
            businessId,
            memberInsertStatus: memberInsertEnvelope.status,
            rollbackStatus,
            error: serializeError(rollbackError),
          }
        );
      }

      if (isSchemaUnavailableBusinessEnvelopeFailure(memberInsertEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business members schema is not available yet.',
        };
      }

      const failureStatus =
        postgrestFailureStatus(memberInsertEnvelope) === 503 ||
        (!rollbackOk &&
          rollbackFailure !== null &&
          postgrestFailureStatus(rollbackFailure) === 503)
          ? 503
          : 500;

      return {
        ok: false,
        status: failureStatus,
        code: 'BUSINESS_MEMBER_CREATE_FAILED',
        error: rollbackOk
          ? 'Failed to assign owner membership; business creation reverted.'
          : 'Failed to assign owner membership; automatic rollback failed.',
      };
    }

    const summary: OwnerBusinessSummary = {
      id: businessId,
      slug: asString(createdRow.slug) ?? baseSlug,
      name: asString(createdRow.name) ?? name,
      legal_name: asString(createdRow.legal_name),
      primary_type: primaryType,
      business_roles: businessRoles,
      country_code: asString(createdRow.country_code) ?? countryRaw,
      website_url: asString(createdRow.website_url) ?? normalizedSite.url,
      primary_domain:
        asString(createdRow.primary_domain) ?? normalizedSite.domain,
      additional_domains: [],
      contact_email: asString(createdRow.contact_email),
      contact_phone: asString(createdRow.contact_phone),
      tax_id: asString(createdRow.tax_id),
      logo_url: asString(createdRow.logo_url),
      description: asString(createdRow.description),
      verification_status: 'pending',
      domain_verified_at: null,
      verified_at: null,
      member_role: 'owner',
      listing_counts: emptyListingCounts(),
      created_at: asString(createdRow.created_at) ?? new Date().toISOString(),
      updated_at: asString(createdRow.updated_at) ?? new Date().toISOString(),
    };

    return { ok: true, business: summary };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business profiles schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'BUSINESS_CREATE_FAILED',
      error: 'Could not create business profile.',
    };
  }
}

export interface UpdateOwnerBusinessInput {
  readonly business_id: unknown;
  readonly name?: unknown;
  readonly legal_name?: unknown;
  readonly primary_type?: unknown;
  readonly business_roles?: unknown;
  readonly website_url?: unknown;
  readonly country_code?: unknown;
  readonly contact_email?: unknown;
  readonly contact_phone?: unknown;
  readonly tax_id?: unknown;
  readonly description?: unknown;
  readonly logo_url?: unknown;
}

export async function updateOwnerBusiness(
  adminClient: BusinessesClient,
  userId: string,
  input: UpdateOwnerBusinessInput
): Promise<
  { readonly ok: true; readonly business: OwnerBusinessSummary } | ServiceError
> {
  const businessId =
    typeof input.business_id === 'string' ? input.business_id.trim() : '';
  if (!isValidUuid(businessId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUSINESS_ID',
      error: 'Invalid business_id.',
    };
  }

  const membership = await getActiveMembership(adminClient, businessId, userId);
  if (!membership.ok) {
    if (membership.reason === 'schema_unavailable') {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business profiles schema is not available yet.',
      };
    }
    if (membership.reason === 'query_failed') {
      return {
        ok: false,
        status: postgrestFailureStatus(membership),
        code: 'BUSINESS_MEMBERSHIP_QUERY_FAILED',
        error: 'Failed to verify business membership.',
      };
    }
    return {
      ok: false,
      status: 403,
      code: 'BUSINESS_FORBIDDEN',
      error: 'You do not have access to this business.',
    };
  }

  if (!OWNER_ADMIN_ROLES.has(membership.role)) {
    return {
      ok: false,
      status: 403,
      code: 'BUSINESS_ADMIN_REQUIRED',
      error: 'Only business owners or admins can edit the business profile.',
    };
  }

  try {
    const currentEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('businesses')
        .select(OWNER_BUSINESS_COLUMNS)
        .eq('id', businessId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!currentEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(currentEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business profiles schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(currentEnvelope),
        code: 'BUSINESS_QUERY_FAILED',
        error: 'Failed to load business profile.',
      };
    }

    if (!currentEnvelope.data) {
      return {
        ok: false,
        status: 404,
        code: 'BUSINESS_NOT_FOUND',
        error: 'Business not found.',
      };
    }

    const current = currentEnvelope.data;
    const currentPrimaryType = isBusinessType(current.primary_type)
      ? current.primary_type
      : 'other';
    const currentDomain = asString(current.primary_domain);
    const currentVerification = isBusinessVerificationStatus(
      current.verification_status
    )
      ? current.verification_status
      : 'pending';

    // Explicitly build allowlisted update payload: NEVER allow self-promoting verification_status or verified timestamps.
    const updates: Record<string, unknown> = {};

    if (input.name !== undefined) {
      const name =
        typeof input.name === 'string'
          ? sanitizePlacePhotoText(input.name, BUSINESS_NAME_MAX)
          : '';
      if (name.length < 2) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_BUSINESS_NAME',
          error: 'Business name must be between 2 and 160 characters.',
        };
      }
      updates.name = name;
    }

    if (input.legal_name !== undefined) {
      if (input.legal_name === null || input.legal_name === '') {
        updates.legal_name = null;
      } else if (typeof input.legal_name === 'string') {
        const cleaned = sanitizePlacePhotoText(
          input.legal_name,
          BUSINESS_LEGAL_NAME_MAX
        );
        if (cleaned.length < 2) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_LEGAL_NAME',
            error: 'legal_name must be at least 2 characters.',
          };
        }
        updates.legal_name = cleaned;
      } else {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_LEGAL_NAME',
          error: 'Invalid legal_name.',
        };
      }
    }

    let nextPrimaryType = currentPrimaryType;
    if (input.primary_type !== undefined) {
      if (!isBusinessType(input.primary_type)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_BUSINESS_TYPE',
          error: 'Invalid primary_type.',
        };
      }
      nextPrimaryType = input.primary_type;
      updates.primary_type = nextPrimaryType;
    }

    if (
      input.business_roles !== undefined ||
      input.primary_type !== undefined
    ) {
      if (
        input.business_roles !== undefined &&
        (!Array.isArray(input.business_roles) ||
          input.business_roles.some((r) => !isBusinessType(r)))
      ) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_BUSINESS_ROLES',
          error: 'Invalid business_roles array.',
        };
      }
      updates.business_roles = normalizeBusinessRolesInput(
        nextPrimaryType,
        input.business_roles ?? current.business_roles
      );
    }

    if (input.website_url !== undefined) {
      if (typeof input.website_url !== 'string' || !input.website_url.trim()) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_WEBSITE_URL',
          error: 'A valid public business website URL is required.',
        };
      }
      const normalizedSite = normalizeBusinessWebsiteUrl(input.website_url);
      if (!normalizedSite) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_WEBSITE_URL',
          error:
            'Website URL must contain a valid public domain (no IP addresses or localhost).',
        };
      }
      if (normalizedSite.domain !== currentDomain) {
        const conflictEnvelope = validateBusinessPostgrestEnvelope(
          await adminClient
            .schema('rate')
            .from('businesses')
            .select('id')
            .eq('primary_domain', normalizedSite.domain)
            .eq('verification_status', 'verified')
            .neq('id', businessId)
            .limit(1),
          { expectArray: true }
        );
        if (!conflictEnvelope.ok) {
          if (isSchemaUnavailableBusinessEnvelopeFailure(conflictEnvelope)) {
            return {
              ok: false,
              status: 503,
              code: 'schema_unavailable',
              error: 'Business profiles schema is not available yet.',
            };
          }
          return {
            ok: false,
            status: postgrestFailureStatus(conflictEnvelope),
            code: 'DOMAIN_CHECK_FAILED',
            error: 'Could not check domain availability.',
          };
        }
        if (conflictEnvelope.data.length > 0) {
          return {
            ok: false,
            status: 409,
            code: 'DOMAIN_ALREADY_VERIFIED',
            error: `A verified business already exists for domain ${normalizedSite.domain}.`,
          };
        }
        // Changing primary domain invalidates any previous domain verification timestamp.
        updates.domain_verified_at = null;
      }
      updates.website_url = normalizedSite.url;
      updates.primary_domain = normalizedSite.domain;
    }

    if (input.country_code !== undefined) {
      const code =
        typeof input.country_code === 'string'
          ? input.country_code.trim().toUpperCase()
          : '';
      if (!COUNTRY_CODE_RE.test(code)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_COUNTRY_CODE',
          error: 'country_code must be a 2-letter ISO code.',
        };
      }
      updates.country_code = code;
    }

    if (input.contact_email !== undefined) {
      if (input.contact_email === null || input.contact_email === '') {
        updates.contact_email = null;
      } else if (typeof input.contact_email === 'string') {
        const cleaned = sanitizePlacePhotoText(
          input.contact_email.toLowerCase(),
          BUSINESS_EMAIL_MAX
        );
        if (!EMAIL_RE.test(cleaned)) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_CONTACT_EMAIL',
            error: 'Invalid contact_email format.',
          };
        }
        updates.contact_email = cleaned;
      }
    }

    if (input.contact_phone !== undefined) {
      updates.contact_phone =
        typeof input.contact_phone === 'string' && input.contact_phone.trim()
          ? sanitizePlacePhotoText(input.contact_phone, BUSINESS_PHONE_MAX)
          : null;
    }

    if (input.tax_id !== undefined) {
      updates.tax_id =
        typeof input.tax_id === 'string' && input.tax_id.trim()
          ? sanitizePlacePhotoText(input.tax_id, BUSINESS_TAX_ID_MAX)
          : null;
    }

    if (input.description !== undefined) {
      updates.description =
        typeof input.description === 'string' && input.description.trim()
          ? sanitizePlacePhotoText(input.description, BUSINESS_DESCRIPTION_MAX)
          : null;
    }

    if (input.logo_url !== undefined) {
      if (input.logo_url === null || input.logo_url === '') {
        updates.logo_url = null;
      } else if (typeof input.logo_url === 'string') {
        const cleaned = sanitizePlacePhotoText(input.logo_url, 500);
        if (!SAFE_LOGO_URL_RE.test(cleaned)) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_LOGO_URL',
            error: 'logo_url must be a valid https:// URL.',
          };
        }
        updates.logo_url = cleaned;
      }
    }

    if (Object.keys(updates).length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NO_CHANGES',
        error: 'No valid updatable fields were provided.',
      };
    }

    const updateEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('businesses')
        .update(updates)
        .eq('id', businessId)
        .select(OWNER_BUSINESS_COLUMNS)
        .single(),
      { expectArray: false }
    );

    if (!updateEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(updateEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business profiles schema is not available yet.',
        };
      }
      if (
        !isNonSchemaBusinessEnvelopeFailure(updateEnvelope) &&
        parsePgErrorCode(updateEnvelope.error) === '23505'
      ) {
        return {
          ok: false,
          status: 409,
          code: 'DOMAIN_ALREADY_VERIFIED',
          error: 'Another verified business already owns this domain.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(updateEnvelope),
        code: 'BUSINESS_UPDATE_FAILED',
        error: 'Could not update business profile.',
      };
    }

    if (!updateEnvelope.data) {
      return {
        ok: false,
        status: postgrestFailureStatus(updateEnvelope.status),
        code: 'BUSINESS_UPDATE_FAILED',
        error: 'Updated business profile payload is missing.',
      };
    }

    const rec = updateEnvelope.data;
    invalidatePublicBusinessesCache([
      asString(rec.slug),
      asString((current as Record<string, unknown>).slug),
    ]);
    const resolvedType = isBusinessType(rec.primary_type)
      ? rec.primary_type
      : currentPrimaryType;

    return {
      ok: true,
      business: {
        id: businessId,
        slug: asString(rec.slug) ?? asString(current.slug) ?? '',
        name: asString(rec.name) ?? asString(current.name) ?? '',
        legal_name: asString(rec.legal_name),
        primary_type: resolvedType,
        business_roles: normalizeBusinessRolesInput(
          resolvedType,
          rec.business_roles
        ),
        country_code: asString(rec.country_code) ?? 'VN',
        website_url: asString(rec.website_url),
        primary_domain: asString(rec.primary_domain),
        additional_domains: Array.isArray(rec.additional_domains)
          ? rec.additional_domains.filter(
              (d): d is string => typeof d === 'string'
            )
          : [],
        contact_email: asString(rec.contact_email),
        contact_phone: asString(rec.contact_phone),
        tax_id: asString(rec.tax_id),
        logo_url: asString(rec.logo_url),
        description: asString(rec.description),
        verification_status: isBusinessVerificationStatus(
          rec.verification_status
        )
          ? rec.verification_status
          : currentVerification,
        domain_verified_at: asString(rec.domain_verified_at),
        verified_at: asString(rec.verified_at),
        member_role: membership.role,
        listing_counts: emptyListingCounts(),
        created_at: asString(rec.created_at) ?? new Date(0).toISOString(),
        updated_at: asString(rec.updated_at) ?? new Date().toISOString(),
      },
    };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business profiles schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'BUSINESS_UPDATE_FAILED',
      error: 'Could not update business profile.',
    };
  }
}

// =============================================================================
// 3. Authenticated Owner Listings Management
// =============================================================================

export async function listOwnerBusinessListings(
  adminClient: BusinessesClient,
  userId: string,
  options: {
    readonly businessId: string;
    readonly status?: BusinessListingStatus | null;
  }
): Promise<
  | { readonly ok: true; readonly listings: readonly OwnerBusinessListing[] }
  | ServiceError
> {
  if (!isValidUuid(options.businessId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUSINESS_ID',
      error: 'Invalid business_id.',
    };
  }

  const membership = await getActiveMembership(
    adminClient,
    options.businessId,
    userId
  );
  if (!membership.ok) {
    if (membership.reason === 'schema_unavailable') {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business listings schema is not available yet.',
      };
    }
    if (membership.reason === 'query_failed') {
      return {
        ok: false,
        status: postgrestFailureStatus(membership),
        code: 'BUSINESS_MEMBERSHIP_QUERY_FAILED',
        error: 'Failed to verify business membership.',
      };
    }
    return {
      ok: false,
      status: 403,
      code: 'BUSINESS_FORBIDDEN',
      error: 'You do not have access to this business.',
    };
  }

  try {
    let query = adminClient
      .schema('rate')
      .from('business_listings')
      .select(OWNER_LISTING_COLUMNS)
      .eq('business_id', options.businessId);

    if (options.status && isBusinessListingStatus(options.status)) {
      query = query.eq('status', options.status);
    }

    const listingsEnvelope = validateBusinessPostgrestEnvelope(
      await query.order('updated_at', { ascending: false }).limit(100),
      { expectArray: true }
    );

    if (!listingsEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(listingsEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business listings schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(listingsEnvelope),
        code: 'LISTINGS_QUERY_FAILED',
        error: 'Failed to load business listings.',
      };
    }

    const rows = listingsEnvelope.data.filter(
      (row): row is Record<string, unknown> =>
        Boolean(row) && typeof row === 'object'
    );

    const enrichment = await fetchEnrichedItemMetaMap(
      adminClient,
      rows
        .map((r) => asString(r.item_id))
        .filter((v): v is string => Boolean(v)),
      rows
        .map((r) => asString(r.master_product_id))
        .filter((v): v is string => Boolean(v))
    );

    const listings = rows
      .map((row) => toOwnerBusinessListing(row, enrichment))
      .filter((item): item is OwnerBusinessListing => item !== null);

    return { ok: true, listings };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business listings schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'LISTINGS_QUERY_FAILED',
      error: 'Failed to load business listings.',
    };
  }
}

export interface CreateOwnerBusinessListingInput {
  readonly business_id: unknown;
  readonly item_id?: unknown;
  readonly item_slug?: unknown;
  readonly listing_kind?: unknown;
  readonly relationship_role: unknown;
  readonly title?: unknown;
  readonly category_slug?: unknown;
  readonly summary?: unknown;
  readonly website_url?: unknown;
  readonly address?: unknown;
  readonly province?: unknown;
  readonly price_vnd?: unknown;
  readonly submit_for_review?: unknown;
}

export async function createOwnerBusinessListing(
  adminClient: BusinessesClient,
  userId: string,
  input: CreateOwnerBusinessListingInput
): Promise<
  { readonly ok: true; readonly listing: OwnerBusinessListing } | ServiceError
> {
  const businessId =
    typeof input.business_id === 'string' ? input.business_id.trim() : '';
  if (!isValidUuid(businessId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUSINESS_ID',
      error: 'Invalid business_id.',
    };
  }

  const membership = await getActiveMembership(adminClient, businessId, userId);
  if (!membership.ok) {
    if (membership.reason === 'schema_unavailable') {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business listings schema is not available yet.',
      };
    }
    if (membership.reason === 'query_failed') {
      return {
        ok: false,
        status: postgrestFailureStatus(membership),
        code: 'BUSINESS_MEMBERSHIP_QUERY_FAILED',
        error: 'Failed to verify business membership.',
      };
    }
    return {
      ok: false,
      status: 403,
      code: 'BUSINESS_FORBIDDEN',
      error: 'You do not have access to this business.',
    };
  }

  if (!LISTING_MANAGER_ROLES.has(membership.role)) {
    return {
      ok: false,
      status: 403,
      code: 'BUSINESS_MANAGER_REQUIRED',
      error:
        'Only owners, admins, or managers can create or link business listings.',
    };
  }

  if (!isListingRelationshipRole(input.relationship_role)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RELATIONSHIP_ROLE',
      error: 'Invalid relationship_role.',
    };
  }
  const relationshipRole = input.relationship_role;

  const rawItemId =
    typeof input.item_id === 'string' ? input.item_id.trim() : '';
  const rawItemSlug =
    typeof input.item_slug === 'string'
      ? input.item_slug.trim().toLowerCase()
      : '';
  const isLinkMode = Boolean(rawItemId || rawItemSlug);

  if (rawItemId && !isValidUuid(rawItemId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ITEM_ID',
      error: 'Invalid item_id.',
    };
  }
  if (rawItemSlug && !CATEGORY_SLUG_RE.test(rawItemSlug)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ITEM_SLUG',
      error: 'Invalid item_slug.',
    };
  }

  let resolvedItemId: string | null = null;
  let resolvedMasterId: string | null = null;
  let resolvedCategorySlug: string | null = null;
  let resolvedTitle =
    typeof input.title === 'string'
      ? sanitizePlacePhotoText(input.title, LISTING_TITLE_MAX)
      : '';
  let resolvedListingKind: ListingKind = isListingKind(input.listing_kind)
    ? input.listing_kind
    : 'product';
  let resolvedClaimId: string | null = null;
  let autoApproved = false;

  try {
    if (isLinkMode) {
      let itemQuery = adminClient
        .schema('rate')
        .from('items')
        .select('id, slug, name, entity_type, category_id');
      itemQuery = rawItemId
        ? itemQuery.eq('id', rawItemId)
        : itemQuery.eq('slug', rawItemSlug);

      const itemEnvelope = validateBusinessPostgrestEnvelope(
        await itemQuery.maybeSingle(),
        { expectArray: false }
      );
      if (!itemEnvelope.ok) {
        if (isSchemaUnavailableBusinessEnvelopeFailure(itemEnvelope)) {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Catalog items schema is not available yet.',
          };
        }
        return {
          ok: false,
          status: postgrestFailureStatus(itemEnvelope),
          code: 'ITEM_LOOKUP_FAILED',
          error: 'Could not look up catalog item.',
        };
      }
      if (!itemEnvelope.data) {
        return {
          ok: false,
          status: 404,
          code: 'ITEM_NOT_FOUND',
          error: 'Catalog item not found.',
        };
      }

      const itemRec = itemEnvelope.data;
      resolvedItemId = asString(itemRec.id);
      if (!resolvedItemId) {
        return {
          ok: false,
          status: 404,
          code: 'ITEM_NOT_FOUND',
          error: 'Catalog item not found.',
        };
      }

      if (!resolvedTitle) {
        resolvedTitle = sanitizePlacePhotoText(
          asString(itemRec.name) ?? asString(itemRec.slug) ?? 'Catalog Item',
          LISTING_TITLE_MAX
        );
      }

      if (!isListingKind(input.listing_kind)) {
        resolvedListingKind = inferListingKindFromEntityType(
          asString(itemRec.entity_type)
        );
      }

      const catId = asString(itemRec.category_id);
      if (catId) {
        const catEnvelope = validateBusinessPostgrestEnvelope(
          await adminClient
            .schema('rate')
            .from('categories')
            .select('slug')
            .eq('id', catId)
            .maybeSingle(),
          { expectArray: false }
        );
        if (!catEnvelope.ok) {
          if (isSchemaUnavailableBusinessEnvelopeFailure(catEnvelope)) {
            return {
              ok: false,
              status: 503,
              code: 'schema_unavailable',
              error: 'Catalog categories schema is not available yet.',
            };
          }
          return {
            ok: false,
            status: postgrestFailureStatus(catEnvelope),
            code: 'CATEGORY_LOOKUP_FAILED',
            error: 'Could not look up catalog category.',
          };
        }
        if (catEnvelope.data) {
          resolvedCategorySlug = asString(catEnvelope.data.slug);
        }
      }

      // Resolve master_product_id if present.
      const masterEnvelope = validateBusinessPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('master_products')
          .select('id')
          .eq('item_id', resolvedItemId)
          .limit(1)
          .maybeSingle(),
        { expectArray: false }
      );
      if (!masterEnvelope.ok) {
        if (isSchemaUnavailableBusinessEnvelopeFailure(masterEnvelope)) {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Master products schema is not available yet.',
          };
        }
        return {
          ok: false,
          status: postgrestFailureStatus(masterEnvelope),
          code: 'MASTER_PRODUCT_LOOKUP_FAILED',
          error: 'Could not look up master product.',
        };
      }
      if (masterEnvelope.data) {
        resolvedMasterId = asString(masterEnvelope.data.id);
      }

      // Auto-approve ONLY if caller ALREADY holds an active verified business_claims row
      // for this exact item_id AND this business is verified.
      const [rawBizRes, rawVerifiedClaimRes] = await Promise.all([
        adminClient
          .schema('rate')
          .from('businesses')
          .select('verification_status')
          .eq('id', businessId)
          .maybeSingle(),
        adminClient
          .schema('rate')
          .from('business_claims')
          .select('id, status')
          .eq('item_id', resolvedItemId)
          .eq('claimant_user_id', userId)
          .eq('status', 'verified')
          .limit(1)
          .maybeSingle(),
      ]);

      const bizEnvelope = validateBusinessPostgrestEnvelope(rawBizRes, {
        expectArray: false,
      });
      if (!bizEnvelope.ok) {
        if (isSchemaUnavailableBusinessEnvelopeFailure(bizEnvelope)) {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Business profiles schema is not available yet.',
          };
        }
        return {
          ok: false,
          status: postgrestFailureStatus(bizEnvelope),
          code: 'BUSINESS_QUERY_FAILED',
          error: 'Failed to load business verification status.',
        };
      }

      const verifiedClaimEnvelope = validateBusinessPostgrestEnvelope(
        rawVerifiedClaimRes,
        { expectArray: false }
      );
      if (
        !verifiedClaimEnvelope.ok &&
        !isSchemaUnavailableBusinessEnvelopeFailure(verifiedClaimEnvelope)
      ) {
        return {
          ok: false,
          status: postgrestFailureStatus(verifiedClaimEnvelope),
          code: 'CLAIM_LOOKUP_FAILED',
          error: 'Could not verify business claim.',
        };
      }

      const bizVerified =
        bizEnvelope.data !== null &&
        bizEnvelope.data.verification_status === 'verified';
      const verifiedClaimId =
        verifiedClaimEnvelope.ok && verifiedClaimEnvelope.data
          ? asString(verifiedClaimEnvelope.data.id)
          : null;

      if (verifiedClaimId) {
        resolvedClaimId = verifiedClaimId;
        if (bizVerified) {
          autoApproved = true;
        }
      }
    } else {
      if (!isListingKind(input.listing_kind)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_LISTING_KIND',
          error: 'Invalid listing_kind.',
        };
      }
      resolvedListingKind = input.listing_kind;
    }

    if (resolvedTitle.length < 2) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_LISTING_TITLE',
        error: 'Listing title must be between 2 and 200 characters.',
      };
    }

    if (typeof input.category_slug === 'string' && input.category_slug.trim()) {
      const catSlug = sanitizePlacePhotoText(
        input.category_slug.toLowerCase(),
        LISTING_CATEGORY_SLUG_MAX
      );
      if (!CATEGORY_SLUG_RE.test(catSlug)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_CATEGORY_SLUG',
          error: 'Invalid category_slug format.',
        };
      }
      resolvedCategorySlug = catSlug;
    }

    const summary =
      typeof input.summary === 'string' && input.summary.trim()
        ? sanitizePlacePhotoText(input.summary, LISTING_SUMMARY_MAX)
        : null;

    let websiteUrl: string | null = null;
    if (typeof input.website_url === 'string' && input.website_url.trim()) {
      const normalized = normalizeBusinessWebsiteUrl(input.website_url);
      if (!normalized) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_WEBSITE_URL',
          error: 'Listing website_url must be a valid public http(s) URL.',
        };
      }
      websiteUrl = normalized.url;
    }

    const address =
      typeof input.address === 'string' && input.address.trim()
        ? sanitizePlacePhotoText(input.address, LISTING_ADDRESS_MAX)
        : null;

    const province =
      typeof input.province === 'string' && input.province.trim()
        ? sanitizePlacePhotoText(input.province, LISTING_PROVINCE_MAX)
        : null;

    let priceVnd: number | null = null;
    if (
      input.price_vnd !== undefined &&
      input.price_vnd !== null &&
      input.price_vnd !== ''
    ) {
      const parsedPrice = asFiniteNumber(input.price_vnd);
      if (
        parsedPrice === null ||
        !Number.isInteger(parsedPrice) ||
        parsedPrice < 0 ||
        parsedPrice > LISTING_MAX_PRICE_VND
      ) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_PRICE_VND',
          error: `price_vnd must be an integer between 0 and ${LISTING_MAX_PRICE_VND}.`,
        };
      }
      priceVnd = parsedPrice;
    }

    const submitForReview = input.submit_for_review !== false;
    const status: BusinessListingStatus = autoApproved
      ? 'approved'
      : submitForReview
        ? 'pending_review'
        : 'draft';

    const insertEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('business_listings')
        .insert({
          business_id: businessId,
          item_id: resolvedItemId,
          master_product_id: resolvedMasterId,
          claim_id: resolvedClaimId,
          listing_kind: resolvedListingKind,
          relationship_role: relationshipRole,
          title: resolvedTitle,
          category_slug: resolvedCategorySlug,
          summary,
          website_url: websiteUrl,
          address,
          province,
          price_vnd: priceVnd,
          status,
          created_by: userId,
        })
        .select(OWNER_LISTING_COLUMNS)
        .single(),
      { expectArray: false }
    );

    if (!insertEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(insertEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business listings schema is not available yet.',
        };
      }
      if (
        !isNonSchemaBusinessEnvelopeFailure(insertEnvelope) &&
        parsePgErrorCode(insertEnvelope.error) === '23505'
      ) {
        const details = parsePgErrorDetails(insertEnvelope.error);
        if (details.includes('exclusive_role')) {
          return {
            ok: false,
            status: 409,
            code: 'EXCLUSIVE_ROLE_CONFLICT',
            error: `Another verified business already holds the exclusive ${relationshipRole} role for this item.`,
          };
        }
        return {
          ok: false,
          status: 409,
          code: 'LISTING_ALREADY_EXISTS',
          error:
            'This business already has an active listing with the same item and relationship role.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(insertEnvelope),
        code: 'LISTING_CREATE_FAILED',
        error: 'Could not create business listing.',
      };
    }

    if (!insertEnvelope.data) {
      return {
        ok: false,
        status: postgrestFailureStatus(insertEnvelope.status),
        code: 'LISTING_CREATE_FAILED',
        error: 'Created listing payload is incomplete.',
      };
    }

    if (resolvedClaimId) {
      try {
        validateBusinessPostgrestEnvelope(
          await adminClient
            .schema('rate')
            .from('business_claims')
            .update({ business_id: businessId })
            .eq('id', resolvedClaimId)
            .is('business_id', null),
          { expectArray: null }
        );
      } catch {
        // Non-fatal linkage update
      }
    }

    const row = insertEnvelope.data;
    const enrichment = await fetchEnrichedItemMetaMap(
      adminClient,
      resolvedItemId ? [resolvedItemId] : [],
      resolvedMasterId ? [resolvedMasterId] : []
    );
    const listing = toOwnerBusinessListing(row, enrichment);
    if (!listing) {
      return {
        ok: false,
        status: 500,
        code: 'LISTING_CREATE_FAILED',
        error: 'Created listing payload is incomplete.',
      };
    }

    if (listing.status === 'approved') {
      invalidatePublicBusinessesCache();
    }

    return { ok: true, listing };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business listings schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'LISTING_CREATE_FAILED',
      error: 'Could not create business listing.',
    };
  }
}

export interface UpdateOwnerBusinessListingInput {
  readonly listing_id: unknown;
  readonly action?: unknown;
  readonly listing_kind?: unknown;
  readonly relationship_role?: unknown;
  readonly title?: unknown;
  readonly category_slug?: unknown;
  readonly summary?: unknown;
  readonly website_url?: unknown;
  readonly address?: unknown;
  readonly province?: unknown;
  readonly price_vnd?: unknown;
}

export async function updateOwnerBusinessListing(
  adminClient: BusinessesClient,
  userId: string,
  input: UpdateOwnerBusinessListingInput
): Promise<
  { readonly ok: true; readonly listing: OwnerBusinessListing } | ServiceError
> {
  const listingId =
    typeof input.listing_id === 'string' ? input.listing_id.trim() : '';
  if (!isValidUuid(listingId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_LISTING_ID',
      error: 'Invalid listing_id.',
    };
  }

  try {
    const currentEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('business_listings')
        .select(OWNER_LISTING_COLUMNS)
        .eq('id', listingId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!currentEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(currentEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business listings schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(currentEnvelope),
        code: 'LISTING_QUERY_FAILED',
        error: 'Could not load listing.',
      };
    }

    if (!currentEnvelope.data) {
      return {
        ok: false,
        status: 404,
        code: 'LISTING_NOT_FOUND',
        error: 'Listing not found.',
      };
    }

    const current = currentEnvelope.data;
    const businessId = asString(current.business_id);
    if (!businessId) {
      return {
        ok: false,
        status: 404,
        code: 'LISTING_NOT_FOUND',
        error: 'Listing not found.',
      };
    }

    const membership = await getActiveMembership(
      adminClient,
      businessId,
      userId
    );
    if (!membership.ok) {
      if (membership.reason === 'schema_unavailable') {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business listings schema is not available yet.',
        };
      }
      if (membership.reason === 'query_failed') {
        return {
          ok: false,
          status: postgrestFailureStatus(membership),
          code: 'BUSINESS_MEMBERSHIP_QUERY_FAILED',
          error: 'Failed to verify business membership.',
        };
      }
      return {
        ok: false,
        status: 403,
        code: 'BUSINESS_MANAGER_REQUIRED',
        error: 'You do not have permission to edit listings for this business.',
      };
    }
    if (!LISTING_MANAGER_ROLES.has(membership.role)) {
      return {
        ok: false,
        status: 403,
        code: 'BUSINESS_MANAGER_REQUIRED',
        error: 'You do not have permission to edit listings for this business.',
      };
    }

    const currentStatus: BusinessListingStatus = isBusinessListingStatus(
      current.status
    )
      ? current.status
      : 'draft';
    const action = typeof input.action === 'string' ? input.action.trim() : '';

    const updates: Record<string, unknown> = {};

    if (action === 'archive') {
      if (currentStatus === 'archived') {
        return {
          ok: false,
          status: 409,
          code: 'INVALID_STATE_TRANSITION',
          error: 'Listing is already archived.',
        };
      }
      updates.status = 'archived';
    } else if (action === 'submit') {
      if (currentStatus !== 'draft' && currentStatus !== 'rejected') {
        return {
          ok: false,
          status: 409,
          code: 'INVALID_STATE_TRANSITION',
          error: 'Only draft or rejected listings can be submitted for review.',
        };
      }
      updates.status = 'pending_review';
      updates.moderation_note = null;
    } else if (action !== '' && action !== 'update') {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_ACTION',
        error: 'Action must be "update", "submit", or "archive".',
      };
    }

    const hasFieldEdits =
      input.title !== undefined ||
      input.listing_kind !== undefined ||
      input.relationship_role !== undefined ||
      input.category_slug !== undefined ||
      input.summary !== undefined ||
      input.website_url !== undefined ||
      input.address !== undefined ||
      input.province !== undefined ||
      input.price_vnd !== undefined;

    if (hasFieldEdits) {
      if (currentStatus !== 'draft' && currentStatus !== 'rejected') {
        return {
          ok: false,
          status: 409,
          code: 'LISTING_NOT_EDITABLE',
          error: 'Only draft or rejected listings can be edited.',
        };
      }

      if (input.title !== undefined) {
        const title =
          typeof input.title === 'string'
            ? sanitizePlacePhotoText(input.title, LISTING_TITLE_MAX)
            : '';
        if (title.length < 2) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_LISTING_TITLE',
            error: 'Listing title must be between 2 and 200 characters.',
          };
        }
        updates.title = title;
      }

      if (input.listing_kind !== undefined) {
        if (!isListingKind(input.listing_kind)) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_LISTING_KIND',
            error: 'Invalid listing_kind.',
          };
        }
        updates.listing_kind = input.listing_kind;
      }

      if (input.relationship_role !== undefined) {
        if (!isListingRelationshipRole(input.relationship_role)) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_RELATIONSHIP_ROLE',
            error: 'Invalid relationship_role.',
          };
        }
        updates.relationship_role = input.relationship_role;
      }

      if (input.category_slug !== undefined) {
        if (input.category_slug === null || input.category_slug === '') {
          updates.category_slug = null;
        } else if (typeof input.category_slug === 'string') {
          const catSlug = sanitizePlacePhotoText(
            input.category_slug.toLowerCase(),
            LISTING_CATEGORY_SLUG_MAX
          );
          if (!CATEGORY_SLUG_RE.test(catSlug)) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_CATEGORY_SLUG',
              error: 'Invalid category_slug format.',
            };
          }
          updates.category_slug = catSlug;
        }
      }

      if (input.summary !== undefined) {
        updates.summary =
          typeof input.summary === 'string' && input.summary.trim()
            ? sanitizePlacePhotoText(input.summary, LISTING_SUMMARY_MAX)
            : null;
      }

      if (input.website_url !== undefined) {
        if (input.website_url === null || input.website_url === '') {
          updates.website_url = null;
        } else if (typeof input.website_url === 'string') {
          const normalized = normalizeBusinessWebsiteUrl(input.website_url);
          if (!normalized) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_WEBSITE_URL',
              error: 'Listing website_url must be a valid public http(s) URL.',
            };
          }
          updates.website_url = normalized.url;
        }
      }

      if (input.address !== undefined) {
        updates.address =
          typeof input.address === 'string' && input.address.trim()
            ? sanitizePlacePhotoText(input.address, LISTING_ADDRESS_MAX)
            : null;
      }

      if (input.province !== undefined) {
        updates.province =
          typeof input.province === 'string' && input.province.trim()
            ? sanitizePlacePhotoText(input.province, LISTING_PROVINCE_MAX)
            : null;
      }

      if (input.price_vnd !== undefined) {
        if (input.price_vnd === null || input.price_vnd === '') {
          updates.price_vnd = null;
        } else {
          const parsedPrice = asFiniteNumber(input.price_vnd);
          if (
            parsedPrice === null ||
            !Number.isInteger(parsedPrice) ||
            parsedPrice < 0 ||
            parsedPrice > LISTING_MAX_PRICE_VND
          ) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_PRICE_VND',
              error: `price_vnd must be an integer between 0 and ${LISTING_MAX_PRICE_VND}.`,
            };
          }
          updates.price_vnd = parsedPrice;
        }
      }
    }

    if (Object.keys(updates).length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NO_CHANGES',
        error: 'No valid listing changes were provided.',
      };
    }

    const updateEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('business_listings')
        .update(updates)
        .eq('id', listingId)
        .select(OWNER_LISTING_COLUMNS)
        .single(),
      { expectArray: false }
    );

    if (!updateEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(updateEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business listings schema is not available yet.',
        };
      }
      if (
        !isNonSchemaBusinessEnvelopeFailure(updateEnvelope) &&
        parsePgErrorCode(updateEnvelope.error) === '23505'
      ) {
        return {
          ok: false,
          status: 409,
          code: 'LISTING_ALREADY_EXISTS',
          error:
            'A listing with this item and relationship role already exists.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(updateEnvelope),
        code: 'LISTING_UPDATE_FAILED',
        error: 'Could not update listing.',
      };
    }

    if (!updateEnvelope.data) {
      return {
        ok: false,
        status: postgrestFailureStatus(updateEnvelope.status),
        code: 'LISTING_UPDATE_FAILED',
        error: 'Updated listing payload is incomplete.',
      };
    }

    const rec = updateEnvelope.data;
    invalidatePublicBusinessesCache();
    const itemId = asString(rec.item_id);
    const masterId = asString(rec.master_product_id);
    const enrichment = await fetchEnrichedItemMetaMap(
      adminClient,
      itemId ? [itemId] : [],
      masterId ? [masterId] : []
    );
    const listing = toOwnerBusinessListing(rec, enrichment);
    if (!listing) {
      return {
        ok: false,
        status: 500,
        code: 'LISTING_UPDATE_FAILED',
        error: 'Updated listing payload is incomplete.',
      };
    }

    return { ok: true, listing };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business listings schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'LISTING_UPDATE_FAILED',
      error: 'Could not update listing.',
    };
  }
}

// =============================================================================
// 4. Verified Business Official Review Reply
// =============================================================================

export async function replyToBusinessReview(
  adminClient: BusinessesClient,
  userId: string,
  reviewId: string,
  input: { readonly business_id?: unknown; readonly seller_reply: unknown }
): Promise<
  | {
      readonly ok: true;
      readonly review: {
        readonly id: string;
        readonly seller_reply: string;
        readonly seller_reply_at: string;
      };
    }
  | ServiceError
> {
  if (!isValidUuid(reviewId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REVIEW_ID',
      error: 'Invalid reviewId.',
    };
  }

  const businessId =
    typeof input.business_id === 'string' ? input.business_id.trim() : '';
  if (businessId && !isValidUuid(businessId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUSINESS_ID',
      error: 'Invalid business_id.',
    };
  }

  const cleanReply =
    typeof input.seller_reply === 'string'
      ? sanitizePlacePhotoText(input.seller_reply, SELLER_REPLY_MAX)
      : '';
  if (cleanReply.length < SELLER_REPLY_MIN) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SELLER_REPLY',
      error: `seller_reply must be between ${SELLER_REPLY_MIN} and ${SELLER_REPLY_MAX} characters.`,
    };
  }

  try {
    const reviewEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('reviews')
        .select('id, item_id, product_id')
        .eq('id', reviewId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!reviewEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(reviewEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Reviews schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(reviewEnvelope),
        code: 'REVIEW_QUERY_FAILED',
        error: 'Failed to load review.',
      };
    }

    if (!reviewEnvelope.data) {
      return {
        ok: false,
        status: 404,
        code: 'REVIEW_NOT_FOUND',
        error: 'Review not found.',
      };
    }

    const reviewRec = reviewEnvelope.data;
    let reviewItemId = asString(reviewRec.item_id);
    const reviewProductId = asString(reviewRec.product_id);
    let reviewClusterId: string | null = null;
    let reviewMerchantId: string | null = null;

    if (reviewProductId) {
      const prodEnvelope = validateBusinessPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('products')
          .select('item_id, merchant_id, cluster_id')
          .eq('id', reviewProductId)
          .maybeSingle(),
        { expectArray: false }
      );
      if (!prodEnvelope.ok) {
        if (isSchemaUnavailableBusinessEnvelopeFailure(prodEnvelope)) {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Products schema is not available yet.',
          };
        }
        return {
          ok: false,
          status: postgrestFailureStatus(prodEnvelope),
          code: 'REVIEW_PRODUCT_QUERY_FAILED',
          error: 'Failed to load product metadata for review.',
        };
      }
      if (prodEnvelope.data) {
        if (!reviewItemId) reviewItemId = asString(prodEnvelope.data.item_id);
        reviewMerchantId = asString(prodEnvelope.data.merchant_id);
        reviewClusterId = asString(prodEnvelope.data.cluster_id);
      }
    }

    let authorized = false;

    if (businessId) {
      const membership = await getActiveMembership(
        adminClient,
        businessId,
        userId
      );
      if (!membership.ok) {
        if (membership.reason === 'schema_unavailable') {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Business profiles schema is not available yet.',
          };
        }
        if (membership.reason === 'query_failed') {
          return {
            ok: false,
            status: postgrestFailureStatus(membership),
            code: 'BUSINESS_MEMBERSHIP_QUERY_FAILED',
            error: 'Failed to verify business membership.',
          };
        }
        return {
          ok: false,
          status: 403,
          code: 'BUSINESS_FORBIDDEN',
          error: 'You are not an active member of this business.',
        };
      }
      if (!REPLY_RESPONDER_ROLES.has(membership.role)) {
        return {
          ok: false,
          status: 403,
          code: 'BUSINESS_RESPONDER_REQUIRED',
          error: 'Your role cannot post official business replies.',
        };
      }

      const bizEnvelope = validateBusinessPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('businesses')
          .select('verification_status')
          .eq('id', businessId)
          .maybeSingle(),
        { expectArray: false }
      );
      if (!bizEnvelope.ok) {
        if (isSchemaUnavailableBusinessEnvelopeFailure(bizEnvelope)) {
          return {
            ok: false,
            status: 503,
            code: 'schema_unavailable',
            error: 'Business profiles schema is not available yet.',
          };
        }
        return {
          ok: false,
          status: postgrestFailureStatus(bizEnvelope),
          code: 'BUSINESS_QUERY_FAILED',
          error: 'Failed to verify business status.',
        };
      }
      if (
        !bizEnvelope.data ||
        bizEnvelope.data.verification_status !== 'verified'
      ) {
        return {
          ok: false,
          status: 403,
          code: 'BUSINESS_NOT_VERIFIED',
          error: 'Only verified businesses can post official review replies.',
        };
      }

      const validReviewItemId =
        reviewItemId && isValidUuid(reviewItemId) ? reviewItemId : null;
      const listingAuthClauses: string[] = [];
      if (validReviewItemId) {
        listingAuthClauses.push(`item_id.eq.${validReviewItemId}`);
      }
      if (reviewClusterId && isValidUuid(reviewClusterId)) {
        // When the review resolves to a specific item_id, only allow master-only
        // listings (item_id IS NULL) to authorize via master_product_id so a
        // listing reassigned to a different item_id can never match via a stale
        // master_product_id link.
        listingAuthClauses.push(
          validReviewItemId
            ? `and(item_id.is.null,master_product_id.eq.${reviewClusterId})`
            : `master_product_id.eq.${reviewClusterId}`
        );
      }
      if (reviewMerchantId && isValidUuid(reviewMerchantId)) {
        listingAuthClauses.push(`merchant_id.eq.${reviewMerchantId}`);
      }

      if (listingAuthClauses.length > 0) {
        const listingAuthEnvelope = validateBusinessPostgrestEnvelope(
          await adminClient
            .schema('rate')
            .from('business_listings')
            .select('id')
            .eq('business_id', businessId)
            .eq('status', 'approved')
            .or(listingAuthClauses.join(','))
            .limit(1),
          { expectArray: true }
        );

        if (!listingAuthEnvelope.ok) {
          if (isSchemaUnavailableBusinessEnvelopeFailure(listingAuthEnvelope)) {
            return {
              ok: false,
              status: 503,
              code: 'schema_unavailable',
              error: 'Business profiles schema is not available yet.',
            };
          }
          return {
            ok: false,
            status: postgrestFailureStatus(listingAuthEnvelope),
            code: 'REVIEW_REPLY_AUTH_QUERY_FAILED',
            error: 'Failed to verify business listing authorization.',
          };
        }

        if (listingAuthEnvelope.data.length > 0) {
          authorized = true;
        }
      }
    }

    // Fallback: verified business_claims for the exact item or merchant.
    if (!authorized && (reviewItemId || reviewMerchantId)) {
      const validClaimItemId =
        reviewItemId && isValidUuid(reviewItemId) ? reviewItemId : null;
      const validClaimMerchantId =
        reviewMerchantId && isValidUuid(reviewMerchantId)
          ? reviewMerchantId
          : null;
      if (validClaimItemId || validClaimMerchantId) {
        let claimQuery = adminClient
          .schema('rate')
          .from('business_claims')
          .select('id')
          .eq('claimant_user_id', userId)
          .eq('status', 'verified');
        if (validClaimItemId) {
          claimQuery = claimQuery.eq('item_id', validClaimItemId);
        } else if (validClaimMerchantId) {
          claimQuery = claimQuery.eq('merchant_id', validClaimMerchantId);
        }
        const claimEnvelope = validateBusinessPostgrestEnvelope(
          await claimQuery.limit(1),
          { expectArray: true }
        );
        if (!claimEnvelope.ok) {
          if (isSchemaUnavailableBusinessEnvelopeFailure(claimEnvelope)) {
            return {
              ok: false,
              status: 503,
              code: 'schema_unavailable',
              error: 'Business claims schema is not available yet.',
            };
          }
          return {
            ok: false,
            status: postgrestFailureStatus(claimEnvelope),
            code: 'REVIEW_REPLY_AUTH_QUERY_FAILED',
            error: 'Failed to verify business claim authorization.',
          };
        }
        if (claimEnvelope.data.length > 0) {
          authorized = true;
        }
      }
    }

    if (!authorized) {
      return {
        ok: false,
        status: 403,
        code: 'REVIEW_REPLY_FORBIDDEN',
        error:
          'You need a verified business with an approved listing (or verified claim) for this item to reply.',
      };
    }

    const replyAt = new Date().toISOString();
    const updateEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('reviews')
        .update({
          seller_reply: cleanReply,
          seller_reply_at: replyAt,
        })
        .eq('id', reviewId)
        .select('id, seller_reply, seller_reply_at')
        .single(),
      { expectArray: false }
    );

    if (!updateEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(updateEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Reviews schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(updateEnvelope),
        code: 'REVIEW_REPLY_FAILED',
        error: 'Could not save official business reply.',
      };
    }

    if (!updateEnvelope.data) {
      return {
        ok: false,
        status: postgrestFailureStatus(updateEnvelope.status),
        code: 'REVIEW_REPLY_FAILED',
        error: 'Could not save official business reply.',
      };
    }

    await invalidateSellerReplyCache(adminClient, {
      merchantId: reviewMerchantId,
      masterProductId: reviewClusterId,
      itemId: reviewItemId,
    });

    const updatedRec = updateEnvelope.data;
    return {
      ok: true,
      review: {
        id: asString(updatedRec.id) ?? reviewId,
        seller_reply: asString(updatedRec.seller_reply) ?? cleanReply,
        seller_reply_at: asString(updatedRec.seller_reply_at) ?? replyAt,
      },
    };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Reviews schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'REVIEW_REPLY_FAILED',
      error: 'Could not save official business reply.',
    };
  }
}

// =============================================================================
// 5. Admin Moderation Functions
// =============================================================================

export async function listAdminBusinesses(
  adminClient: BusinessesClient,
  options: {
    readonly status?: BusinessVerificationStatus | null;
    readonly limit?: number;
  } = {}
): Promise<
  | { readonly ok: true; readonly businesses: readonly AdminBusinessRow[] }
  | ServiceError
> {
  const limit = Math.max(1, Math.min(Math.round(options.limit ?? 50), 100));
  try {
    let query = adminClient
      .schema('rate')
      .from('businesses')
      .select(ADMIN_BUSINESS_COLUMNS);
    if (options.status && isBusinessVerificationStatus(options.status)) {
      query = query.eq('verification_status', options.status);
    }
    const businessesEnvelope = validateBusinessPostgrestEnvelope(
      await query.order('created_at', { ascending: false }).limit(limit),
      { expectArray: true }
    );

    if (!businessesEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(businessesEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business profiles schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(businessesEnvelope),
        code: 'ADMIN_BUSINESSES_QUERY_FAILED',
        error: 'Failed to list businesses.',
      };
    }

    const rows = businessesEnvelope.data;
    const businesses: AdminBusinessRow[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const rec = row as Record<string, unknown>;
      const id = asString(rec.id);
      const slug = asString(rec.slug);
      const name = asString(rec.name);
      if (!id || !slug || !name) continue;
      const primaryType = isBusinessType(rec.primary_type)
        ? rec.primary_type
        : 'other';
      businesses.push({
        id,
        slug,
        name,
        legal_name: asString(rec.legal_name),
        primary_type: primaryType,
        business_roles: normalizeBusinessRolesInput(
          primaryType,
          rec.business_roles
        ),
        country_code: asString(rec.country_code) ?? 'VN',
        website_url: asString(rec.website_url),
        primary_domain: asString(rec.primary_domain),
        contact_email: asString(rec.contact_email),
        contact_phone: asString(rec.contact_phone),
        tax_id: asString(rec.tax_id),
        description: asString(rec.description),
        verification_status: isBusinessVerificationStatus(
          rec.verification_status
        )
          ? rec.verification_status
          : 'pending',
        domain_verified_at: asString(rec.domain_verified_at),
        verified_at: asString(rec.verified_at),
        verified_by: asString(rec.verified_by),
        created_by: asString(rec.created_by) ?? '',
        created_at: asString(rec.created_at) ?? new Date(0).toISOString(),
        updated_at: asString(rec.updated_at) ?? new Date(0).toISOString(),
      });
    }

    return { ok: true, businesses };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business profiles schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'ADMIN_BUSINESSES_QUERY_FAILED',
      error: 'Failed to list businesses.',
    };
  }
}

export async function listAdminBusinessListings(
  adminClient: BusinessesClient,
  options: {
    readonly status?: BusinessListingStatus | null;
    readonly limit?: number;
  } = {}
): Promise<
  | { readonly ok: true; readonly listings: readonly AdminBusinessListingRow[] }
  | ServiceError
> {
  const limit = Math.max(1, Math.min(Math.round(options.limit ?? 50), 100));
  try {
    let query = adminClient
      .schema('rate')
      .from('business_listings')
      .select(ADMIN_LISTING_COLUMNS);
    if (options.status && isBusinessListingStatus(options.status)) {
      query = query.eq('status', options.status);
    }
    const listingsEnvelope = validateBusinessPostgrestEnvelope(
      await query.order('updated_at', { ascending: false }).limit(limit),
      { expectArray: true }
    );

    if (!listingsEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(listingsEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business listings schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(listingsEnvelope),
        code: 'ADMIN_LISTINGS_QUERY_FAILED',
        error: 'Failed to list business listings.',
      };
    }

    const rows = listingsEnvelope.data.filter(
      (row): row is Record<string, unknown> =>
        Boolean(row) && typeof row === 'object'
    );

    const bizIds = Array.from(
      new Set(
        rows
          .map((r) => asString(r.business_id))
          .filter((id): id is string => Boolean(id))
      )
    );
    const bizMetaMap = new Map<
      string,
      { name: string | null; domain: string | null }
    >();
    if (bizIds.length > 0) {
      for (const bizChunk of chunkArray(bizIds)) {
        const bizEnvelope = validateBusinessPostgrestEnvelope(
          await adminClient
            .schema('rate')
            .from('businesses')
            .select('id, name, primary_domain')
            .in('id', bizChunk),
          { expectArray: true }
        );
        if (!bizEnvelope.ok) {
          if (isSchemaUnavailableBusinessEnvelopeFailure(bizEnvelope)) {
            return {
              ok: false,
              status: 503,
              code: 'schema_unavailable',
              error: 'Business profiles schema is not available yet.',
            };
          }
          return {
            ok: false,
            status: postgrestFailureStatus(bizEnvelope),
            code: 'ADMIN_LISTINGS_QUERY_FAILED',
            error: 'Failed to load business metadata for listings.',
          };
        }
        for (const b of bizEnvelope.data) {
          if (!b || typeof b !== 'object') continue;
          const rec = b as Record<string, unknown>;
          const bid = asString(rec.id);
          if (bid) {
            bizMetaMap.set(bid, {
              name: asString(rec.name),
              domain: asString(rec.primary_domain),
            });
          }
        }
      }
    }

    const listings: AdminBusinessListingRow[] = [];
    for (const rec of rows) {
      const id = asString(rec.id);
      const businessId = asString(rec.business_id);
      const title = asString(rec.title);
      if (!id || !businessId || !title) continue;
      const bizMeta = bizMetaMap.get(businessId);
      listings.push({
        id,
        business_id: businessId,
        business_name: bizMeta?.name ?? null,
        business_domain: bizMeta?.domain ?? null,
        item_id: asString(rec.item_id),
        master_product_id: asString(rec.master_product_id),
        merchant_id: asString(rec.merchant_id),
        claim_id: asString(rec.claim_id),
        listing_kind: isListingKind(rec.listing_kind)
          ? rec.listing_kind
          : 'product',
        relationship_role: isListingRelationshipRole(rec.relationship_role)
          ? rec.relationship_role
          : 'owner',
        title,
        category_slug: asString(rec.category_slug),
        summary: asString(rec.summary),
        website_url: asString(rec.website_url),
        address: asString(rec.address),
        province: asString(rec.province),
        price_vnd: asFiniteNumber(rec.price_vnd),
        status: isBusinessListingStatus(rec.status) ? rec.status : 'draft',
        moderation_note: asString(rec.moderation_note),
        reviewed_by: asString(rec.reviewed_by),
        reviewed_at: asString(rec.reviewed_at),
        created_by: asString(rec.created_by) ?? '',
        created_at: asString(rec.created_at) ?? new Date(0).toISOString(),
        updated_at: asString(rec.updated_at) ?? new Date(0).toISOString(),
      });
    }

    return { ok: true, listings };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business listings schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'ADMIN_LISTINGS_QUERY_FAILED',
      error: 'Failed to list business listings.',
    };
  }
}

export async function moderateAdminBusiness(
  adminClient: BusinessesClient,
  input: {
    readonly businessId: string;
    readonly status: AdminBusinessTransitionStatus;
    readonly verifyDomain?: boolean;
    readonly reviewedBy?: string | null;
  }
): Promise<
  { readonly ok: true; readonly business: AdminBusinessRow } | ServiceError
> {
  if (!isValidUuid(input.businessId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BUSINESS_ID',
      error: 'Invalid business_id.',
    };
  }

  try {
    const fetchEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('businesses')
        .select(ADMIN_BUSINESS_COLUMNS)
        .eq('id', input.businessId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!fetchEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(fetchEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business profiles schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(fetchEnvelope),
        code: 'ADMIN_BUSINESS_MODERATE_FAILED',
        error: 'Could not load business.',
      };
    }

    if (!fetchEnvelope.data) {
      return {
        ok: false,
        status: 404,
        code: 'BUSINESS_NOT_FOUND',
        error: 'Business not found.',
      };
    }

    const existing = fetchEnvelope.data;
    const now = new Date().toISOString();
    const updates: Record<string, unknown> = {
      verification_status: input.status,
      verified_by: input.reviewedBy ?? 'admin',
    };
    if (input.status === 'verified') {
      updates.verified_at = now;
      if (input.verifyDomain) {
        updates.domain_verified_at = now;
      }
    }

    const updateEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('businesses')
        .update(updates)
        .eq('id', input.businessId)
        .select(ADMIN_BUSINESS_COLUMNS)
        .single(),
      { expectArray: false }
    );

    if (!updateEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(updateEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business profiles schema is not available yet.',
        };
      }
      if (
        !isNonSchemaBusinessEnvelopeFailure(updateEnvelope) &&
        parsePgErrorCode(updateEnvelope.error) === '23505'
      ) {
        return {
          ok: false,
          status: 409,
          code: 'DOMAIN_ALREADY_VERIFIED',
          error: 'Another verified business already owns this primary domain.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(updateEnvelope),
        code: 'ADMIN_BUSINESS_MODERATE_FAILED',
        error: 'Could not update business verification status.',
      };
    }

    if (!updateEnvelope.data) {
      return {
        ok: false,
        status: postgrestFailureStatus(updateEnvelope.status),
        code: 'ADMIN_BUSINESS_MODERATE_FAILED',
        error: 'Updated business payload is missing.',
      };
    }

    const rec = updateEnvelope.data;
    invalidatePublicBusinessesCache([
      asString(rec.slug),
      asString(existing.slug),
    ]);
    const primaryType = isBusinessType(rec.primary_type)
      ? rec.primary_type
      : 'other';

    return {
      ok: true,
      business: {
        id: asString(rec.id) ?? input.businessId,
        slug: asString(rec.slug) ?? '',
        name: asString(rec.name) ?? '',
        legal_name: asString(rec.legal_name),
        primary_type: primaryType,
        business_roles: normalizeBusinessRolesInput(
          primaryType,
          rec.business_roles
        ),
        country_code: asString(rec.country_code) ?? 'VN',
        website_url: asString(rec.website_url),
        primary_domain: asString(rec.primary_domain),
        contact_email: asString(rec.contact_email),
        contact_phone: asString(rec.contact_phone),
        tax_id: asString(rec.tax_id),
        description: asString(rec.description),
        verification_status: input.status,
        domain_verified_at: asString(rec.domain_verified_at),
        verified_at: asString(rec.verified_at),
        verified_by: asString(rec.verified_by),
        created_by: asString(rec.created_by) ?? '',
        created_at: asString(rec.created_at) ?? new Date(0).toISOString(),
        updated_at: asString(rec.updated_at) ?? now,
      },
    };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business profiles schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'ADMIN_BUSINESS_MODERATE_FAILED',
      error: 'Could not update business verification status.',
    };
  }
}

export async function moderateAdminBusinessListing(
  adminClient: BusinessesClient,
  input: {
    readonly listingId: string;
    readonly status: AdminListingTransitionStatus;
    readonly moderationNote?: string | null;
    readonly itemId?: string | null;
    readonly reviewedBy?: string | null;
  }
): Promise<
  | { readonly ok: true; readonly listing: AdminBusinessListingRow }
  | ServiceError
> {
  if (!isValidUuid(input.listingId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_LISTING_ID',
      error: 'Invalid listing_id.',
    };
  }

  if (input.itemId && !isValidUuid(input.itemId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ITEM_ID',
      error: 'Invalid item_id.',
    };
  }

  try {
    const fetchEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('business_listings')
        .select(ADMIN_LISTING_COLUMNS)
        .eq('id', input.listingId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!fetchEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(fetchEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business listings schema is not available yet.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(fetchEnvelope),
        code: 'ADMIN_LISTING_MODERATE_FAILED',
        error: 'Could not load listing.',
      };
    }

    if (!fetchEnvelope.data) {
      return {
        ok: false,
        status: 404,
        code: 'LISTING_NOT_FOUND',
        error: 'Listing not found.',
      };
    }

    const existing = fetchEnvelope.data;
    const now = new Date().toISOString();
    const updates: Record<string, unknown> = {
      status: input.status,
      reviewed_by: input.reviewedBy ?? 'admin',
      reviewed_at: now,
    };
    if (input.moderationNote !== undefined) {
      updates.moderation_note = input.moderationNote
        ? sanitizePlacePhotoText(
            input.moderationNote,
            LISTING_MODERATION_NOTE_MAX
          )
        : null;
    }
    const existingItemId = asString(existing.item_id);
    const normalizedItemId = input.itemId ? input.itemId.trim() : null;
    if (normalizedItemId) {
      updates.item_id = normalizedItemId;
      // Clear stale master_product_id whenever moderator reassigns item_id so
      // an old master cluster link cannot linger after reassignment.
      if (
        !existingItemId ||
        normalizedItemId.toLowerCase() !== existingItemId.toLowerCase()
      ) {
        updates.master_product_id = null;
      }
    }

    const updateEnvelope = validateBusinessPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('business_listings')
        .update(updates)
        .eq('id', input.listingId)
        .select(ADMIN_LISTING_COLUMNS)
        .single(),
      { expectArray: false }
    );

    if (!updateEnvelope.ok) {
      if (isSchemaUnavailableBusinessEnvelopeFailure(updateEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'schema_unavailable',
          error: 'Business listings schema is not available yet.',
        };
      }
      if (
        !isNonSchemaBusinessEnvelopeFailure(updateEnvelope) &&
        parsePgErrorCode(updateEnvelope.error) === '23505'
      ) {
        return {
          ok: false,
          status: 409,
          code: 'EXCLUSIVE_ROLE_CONFLICT',
          error:
            'Another approved listing already holds this exclusive relationship role for the target item.',
        };
      }
      return {
        ok: false,
        status: postgrestFailureStatus(updateEnvelope),
        code: 'ADMIN_LISTING_MODERATE_FAILED',
        error: 'Could not moderate business listing.',
      };
    }

    if (!updateEnvelope.data) {
      return {
        ok: false,
        status: postgrestFailureStatus(updateEnvelope.status),
        code: 'ADMIN_LISTING_MODERATE_FAILED',
        error: 'Moderated listing payload is missing.',
      };
    }

    const rec = updateEnvelope.data;
    invalidatePublicBusinessesCache();
    return {
      ok: true,
      listing: {
        id: asString(rec.id) ?? input.listingId,
        business_id: asString(rec.business_id) ?? '',
        business_name: null,
        business_domain: null,
        item_id: asString(rec.item_id),
        master_product_id: asString(rec.master_product_id),
        merchant_id: asString(rec.merchant_id),
        claim_id: asString(rec.claim_id),
        listing_kind: isListingKind(rec.listing_kind)
          ? rec.listing_kind
          : 'product',
        relationship_role: isListingRelationshipRole(rec.relationship_role)
          ? rec.relationship_role
          : 'owner',
        title: asString(rec.title) ?? '',
        category_slug: asString(rec.category_slug),
        summary: asString(rec.summary),
        website_url: asString(rec.website_url),
        address: asString(rec.address),
        province: asString(rec.province),
        price_vnd: asFiniteNumber(rec.price_vnd),
        status: input.status,
        moderation_note: asString(rec.moderation_note),
        reviewed_by: asString(rec.reviewed_by),
        reviewed_at: asString(rec.reviewed_at),
        created_by: asString(rec.created_by) ?? '',
        created_at: asString(rec.created_at) ?? new Date(0).toISOString(),
        updated_at: asString(rec.updated_at) ?? now,
      },
    };
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return {
        ok: false,
        status: 503,
        code: 'schema_unavailable',
        error: 'Business listings schema is not available yet.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'ADMIN_LISTING_MODERATE_FAILED',
      error: 'Could not moderate business listing.',
    };
  }
}
