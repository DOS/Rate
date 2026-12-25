import { isCanonicalCategorySlug } from './canonical-category-slugs';
import { trimOuterChars, trimTrailingChars } from './string-trim';

export const BUSINESS_TYPES = [
  'manufacturer',
  'brand',
  'seller',
  'distributor',
  'service_provider',
  'place_operator',
  'developer_contractor',
  'other',
] as const;
export type BusinessType = (typeof BUSINESS_TYPES)[number];

export const BUSINESS_VERIFICATION_STATUSES = [
  'unverified',
  'pending',
  'verified',
  'suspended',
  'revoked',
] as const;
export type BusinessVerificationStatus =
  (typeof BUSINESS_VERIFICATION_STATUSES)[number];

export const ADMIN_BUSINESS_TRANSITION_STATUSES = [
  'verified',
  'suspended',
  'revoked',
] as const;
export type AdminBusinessTransitionStatus =
  (typeof ADMIN_BUSINESS_TRANSITION_STATUSES)[number];

export const BUSINESS_MEMBER_ROLES = [
  'owner',
  'admin',
  'manager',
  'responder',
] as const;
export type BusinessMemberRole = (typeof BUSINESS_MEMBER_ROLES)[number];

export const LISTING_KINDS = [
  'product',
  'service',
  'place',
  'organization',
  'digital',
] as const;
export type ListingKind = (typeof LISTING_KINDS)[number];

export const LISTING_RELATIONSHIP_ROLES = [
  'owner',
  'manufacturer',
  'brand_owner',
  'authorized_seller',
  'seller',
  'distributor',
  'operator',
  'service_provider',
  'developer',
  'contractor',
] as const;
export type ListingRelationshipRole =
  (typeof LISTING_RELATIONSHIP_ROLES)[number];

export const EXCLUSIVE_LISTING_ROLES = [
  'owner',
  'manufacturer',
  'brand_owner',
  'operator',
] as const;
export type ExclusiveListingRole = (typeof EXCLUSIVE_LISTING_ROLES)[number];

export const BUSINESS_LISTING_STATUSES = [
  'draft',
  'pending_review',
  'approved',
  'rejected',
  'archived',
] as const;
export type BusinessListingStatus = (typeof BUSINESS_LISTING_STATUSES)[number];

export const ADMIN_LISTING_TRANSITION_STATUSES = [
  'approved',
  'rejected',
  'archived',
] as const;
export type AdminListingTransitionStatus =
  (typeof ADMIN_LISTING_TRANSITION_STATUSES)[number];

export const BUSINESS_NAME_MAX = 160;
export const BUSINESS_LEGAL_NAME_MAX = 200;
export const BUSINESS_WEBSITE_URL_MAX = 500;
export const BUSINESS_DESCRIPTION_MAX = 2000;
export const BUSINESS_EMAIL_MAX = 320;
export const BUSINESS_PHONE_MAX = 40;
export const BUSINESS_TAX_ID_MAX = 64;

export const LISTING_TITLE_MAX = 200;
export const LISTING_CATEGORY_SLUG_MAX = 100;
export const LISTING_SUMMARY_MAX = 2000;
export const LISTING_ADDRESS_MAX = 500;
export const LISTING_PROVINCE_MAX = 80;
export const LISTING_MODERATION_NOTE_MAX = 1000;
export const LISTING_MAX_PRICE_VND = 1_000_000_000_000;

export const SELLER_REPLY_MIN = 2;
export const SELLER_REPLY_MAX = 5000;

export interface PublicBusinessProfile {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly legal_name: string | null;
  readonly primary_type: BusinessType;
  readonly business_roles: readonly BusinessType[];
  readonly country_code: string;
  readonly website_url: string | null;
  readonly primary_domain: string | null;
  readonly additional_domains: readonly string[];
  readonly logo_url: string | null;
  readonly description: string | null;
  readonly verification_status: BusinessVerificationStatus;
  readonly domain_verified_at: string | null;
  readonly verified_at: string | null;
  readonly approved_listing_count: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PublicBusinessListing {
  readonly id: string;
  readonly business_id: string;
  readonly item_id: string | null;
  readonly resolved_item_id?: string | null;
  readonly master_product_id: string | null;
  readonly merchant_id: string | null;
  readonly listing_kind: ListingKind;
  readonly relationship_role: ListingRelationshipRole;
  readonly title: string;
  readonly category_slug: string | null;
  readonly summary: string | null;
  readonly website_url: string | null;
  readonly address: string | null;
  readonly province: string | null;
  readonly price_vnd: number | null;
  readonly status: BusinessListingStatus;
  readonly item_slug: string | null;
  readonly item_name: string | null;
  readonly item_entity_type: string | null;
  readonly item_category_slug: string | null;
  readonly item_thumbnail: string | null;
  readonly average_rating: number | null;
  readonly user_rating_weighted: number | null;
  readonly authentic_review_count: number | null;
  readonly total_reviews: number;
  readonly min_price: number | null;
  readonly public_href: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PublicBusinessDetail {
  readonly business: PublicBusinessProfile;
  readonly listings: readonly PublicBusinessListing[];
}

export interface OwnerBusinessListingCounts {
  readonly total: number;
  readonly draft: number;
  readonly pending_review: number;
  readonly approved: number;
  readonly rejected: number;
  readonly archived: number;
}

export interface OwnerBusinessSummary {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly legal_name: string | null;
  readonly primary_type: BusinessType;
  readonly business_roles: readonly BusinessType[];
  readonly country_code: string;
  readonly website_url: string | null;
  readonly primary_domain: string | null;
  readonly additional_domains: readonly string[];
  readonly contact_email: string | null;
  readonly contact_phone: string | null;
  readonly tax_id: string | null;
  readonly logo_url: string | null;
  readonly description: string | null;
  readonly verification_status: BusinessVerificationStatus;
  readonly domain_verified_at: string | null;
  readonly verified_at: string | null;
  readonly member_role: BusinessMemberRole;
  readonly listing_counts: OwnerBusinessListingCounts;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface OwnerBusinessListing extends PublicBusinessListing {
  readonly claim_id: string | null;
  readonly moderation_note: string | null;
  readonly reviewed_at: string | null;
}

export interface OwnerLegacyClaim {
  readonly id: string;
  readonly item_id: string;
  readonly merchant_id: string | null;
  readonly business_id: string | null;
  readonly business_email: string | null;
  readonly verification_method: string;
  readonly status: 'pending' | 'verified' | 'rejected' | 'revoked';
  readonly verified_at: string | null;
  readonly created_at: string;
  readonly item_slug: string | null;
  readonly item_name: string | null;
  readonly item_category_slug: string | null;
  readonly public_href: string | null;
}

export interface OwnerBusinessReviewItem {
  readonly id: string;
  readonly business_id: string;
  readonly listing_id: string | null;
  readonly item_id: string | null;
  readonly item_name: string | null;
  readonly public_href: string | null;
  readonly author_name: string;
  readonly rating_star: number;
  readonly comment: string | null;
  readonly seller_reply: string | null;
  readonly seller_reply_at: string | null;
  readonly created_at: string | null;
}

export interface AdminBusinessRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly legal_name: string | null;
  readonly primary_type: BusinessType;
  readonly business_roles: readonly BusinessType[];
  readonly country_code: string;
  readonly website_url: string | null;
  readonly primary_domain: string | null;
  readonly contact_email: string | null;
  readonly contact_phone: string | null;
  readonly tax_id: string | null;
  readonly description: string | null;
  readonly verification_status: BusinessVerificationStatus;
  readonly domain_verified_at: string | null;
  readonly verified_at: string | null;
  readonly verified_by: string | null;
  readonly created_by: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface AdminBusinessListingRow {
  readonly id: string;
  readonly business_id: string;
  readonly business_name: string | null;
  readonly business_domain: string | null;
  readonly item_id: string | null;
  readonly master_product_id: string | null;
  readonly merchant_id: string | null;
  readonly claim_id: string | null;
  readonly listing_kind: ListingKind;
  readonly relationship_role: ListingRelationshipRole;
  readonly title: string;
  readonly category_slug: string | null;
  readonly summary: string | null;
  readonly website_url: string | null;
  readonly address: string | null;
  readonly province: string | null;
  readonly price_vnd: number | null;
  readonly status: BusinessListingStatus;
  readonly moderation_note: string | null;
  readonly reviewed_by: string | null;
  readonly reviewed_at: string | null;
  readonly created_by: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const NUMERIC_LABEL_RE = /^\d+$/;
const CONTROL_OR_SPACE_RE = /[\s\p{Cc}]/u;
const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SAFE_SLUG_SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const DISALLOWED_HOST_EXACT = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
]);

const DISALLOWED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
  '.example',
  '.invalid',
  '.test',
] as const;

export function isBusinessType(value: unknown): value is BusinessType {
  return (
    typeof value === 'string' &&
    (BUSINESS_TYPES as readonly string[]).includes(value)
  );
}

const MAX_ROLE_FILTER_PARAMS = 32;
const MAX_ROLE_FILTER_PARAM_LENGTH = 256;
const MAX_ROLE_FILTER_TOKENS = 32;

export type ParseBusinessRoleFiltersResult =
  | { readonly ok: true; readonly roles: readonly BusinessType[] }
  | { readonly ok: false; readonly invalidValue: string };

/**
 * Parses and strictly validates role filters from `role` (single, repeated, or
 * comma-separated) and `roles` (comma-separated or repeated) query parameters.
 * Rejects any unknown value, empty comma-delimited token, or oversized input
 * without forwarding untrusted strings to PostgREST.
 */
export function parseBusinessRoleFilters(
  searchParams: URLSearchParams
): ParseBusinessRoleFiltersResult {
  const rawParams = [
    ...searchParams.getAll('role'),
    ...searchParams.getAll('roles'),
  ];

  if (rawParams.length > MAX_ROLE_FILTER_PARAMS) {
    return { ok: false, invalidValue: 'too_many_role_params' };
  }

  const uniqueRoles = new Set<BusinessType>();
  let tokenCount = 0;

  for (const raw of rawParams) {
    if (raw.length > MAX_ROLE_FILTER_PARAM_LENGTH) {
      return { ok: false, invalidValue: raw.slice(0, 64) };
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;

    for (const segment of trimmed.split(',')) {
      const token = segment.trim();
      tokenCount += 1;
      if (tokenCount > MAX_ROLE_FILTER_TOKENS) {
        return { ok: false, invalidValue: token || 'too_many_role_tokens' };
      }
      if (!isBusinessType(token)) {
        return { ok: false, invalidValue: token };
      }
      uniqueRoles.add(token);
    }
  }

  return { ok: true, roles: Array.from(uniqueRoles) };
}

export function isListingKind(value: unknown): value is ListingKind {
  return (
    typeof value === 'string' &&
    (LISTING_KINDS as readonly string[]).includes(value)
  );
}

export function isListingRelationshipRole(
  value: unknown
): value is ListingRelationshipRole {
  return (
    typeof value === 'string' &&
    (LISTING_RELATIONSHIP_ROLES as readonly string[]).includes(value)
  );
}

export function isBusinessListingStatus(
  value: unknown
): value is BusinessListingStatus {
  return (
    typeof value === 'string' &&
    (BUSINESS_LISTING_STATUSES as readonly string[]).includes(value)
  );
}

export function isBusinessVerificationStatus(
  value: unknown
): value is BusinessVerificationStatus {
  return (
    typeof value === 'string' &&
    (BUSINESS_VERIFICATION_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * Normalizes a website URL or bare domain into a canonical lowercase apex/host
 * (e.g. `https://www.CellphoneS.com.vn/laptop?a=1#top` -> `cellphones.com.vn`).
 * Rejects IPs, localhost, private/reserved suffixes, and malformed hosts.
 */
export function normalizeBusinessDomain(input: string): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > BUSINESS_WEBSITE_URL_MAX) return null;
  if (CONTROL_OR_SPACE_RE.test(trimmed)) return null;

  let candidateUrl = trimmed;
  if (HAS_SCHEME_RE.test(trimmed)) {
    if (!/^https?:\/\//i.test(trimmed)) return null;
  } else {
    if (trimmed.includes('://') || trimmed.startsWith('//')) return null;
    candidateUrl = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;

  const rawHost = trimTrailingChars(parsed.hostname.toLowerCase(), '.');
  if (!rawHost || rawHost.includes(':') || rawHost.includes('[')) return null;

  const host = rawHost.startsWith('www.') ? rawHost.slice(4) : rawHost;
  if (host.length < 3 || host.length > 253) return null;
  if (IPV4_RE.test(host)) return null;
  if (DISALLOWED_HOST_EXACT.has(host)) return null;
  for (const suffix of DISALLOWED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return null;
  }

  if (!HOSTNAME_RE.test(host)) return null;

  const labels = host.split('.');
  if (labels.length < 2) return null;
  const tld = labels[labels.length - 1] ?? '';
  if (!TLD_RE.test(tld) || NUMERIC_LABEL_RE.test(tld)) return null;

  return host;
}

/**
 * Validates and normalizes a business website URL together with its primary domain.
 */
export function normalizeBusinessWebsiteUrl(
  input: string
): { readonly url: string; readonly domain: string } | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > BUSINESS_WEBSITE_URL_MAX) return null;
  if (CONTROL_OR_SPACE_RE.test(trimmed)) return null;

  const domain = normalizeBusinessDomain(trimmed);
  if (!domain) return null;

  const withScheme = HAS_SCHEME_RE.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    const cleanUrl = parsed.toString();
    if (cleanUrl.length > BUSINESS_WEBSITE_URL_MAX) return null;
    return { url: cleanUrl, domain };
  } catch {
    return null;
  }
}

/**
 * Deterministic lowercase URL-safe slug for a business profile.
 * Prefers the normalized domain (e.g. `cellphones.com.vn` -> `cellphones-com-vn`)
 * and falls back to the normalized business name.
 */
export function buildBusinessSlug(name: string, domain: string | null): string {
  const source = domain && domain.trim() ? domain.trim() : name;
  const normalized = source
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  const slug = trimTrailingChars(
    trimOuterChars(normalized, '-').slice(0, 80),
    '-'
  );

  if (slug.length >= 2) return slug;
  return 'business-profile';
}

export function defaultRelationshipRoleForBusinessType(
  businessType: BusinessType
): ListingRelationshipRole {
  switch (businessType) {
    case 'manufacturer':
      return 'manufacturer';
    case 'brand':
      return 'brand_owner';
    case 'seller':
      return 'seller';
    case 'distributor':
      return 'distributor';
    case 'service_provider':
      return 'service_provider';
    case 'place_operator':
      return 'operator';
    case 'developer_contractor':
      return 'developer';
    default:
      return 'owner';
  }
}

export function inferListingKindFromEntityType(
  entityType: string | null | undefined
): ListingKind {
  switch ((entityType ?? '').trim().toLowerCase()) {
    case 'service':
      return 'service';
    case 'place':
      return 'place';
    case 'organization':
      return 'organization';
    case 'digital':
      return 'digital';
    default:
      return 'product';
  }
}

export function isValidPublicBusinessSlug(rawSlug: unknown): rawSlug is string {
  if (typeof rawSlug !== 'string') return false;
  if (!rawSlug || rawSlug.length > 255) return false;
  return SAFE_SLUG_SEGMENT_RE.test(rawSlug);
}

export function buildPublicItemHref(
  categorySlug: string | null | undefined,
  itemSlug: string | null | undefined
): string | null {
  const cleanCat = typeof categorySlug === 'string' ? categorySlug.trim() : '';
  const cleanSlug = typeof itemSlug === 'string' ? itemSlug.trim() : '';
  if (!cleanCat || !cleanSlug) return null;
  if (!isCanonicalCategorySlug(cleanCat)) return null;
  if (!SAFE_SLUG_SEGMENT_RE.test(cleanSlug)) return null;
  return `/${cleanCat}/${cleanSlug}`;
}
