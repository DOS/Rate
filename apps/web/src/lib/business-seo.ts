import type { MetadataRoute } from 'next';
import {
  isValidPublicBusinessSlug,
  normalizeBusinessDomain,
  type PublicBusinessListing,
  type PublicBusinessProfile,
} from './business-directory';
import {
  SITE_URL,
  absoluteUrl,
  buildAggregateRatingJsonLd,
  buildBreadcrumbListNode,
  buildRateOrganizationRef,
  buildRateWebSiteRef,
  buildSpeakableSpecification,
  buildSummaryItemListNode,
  cleanJsonLdText,
  normalizeCanonicalSiteUrl,
  safeExternalHttpUrl,
  sanitizeJsonLdIsoTimestamp,
  sanitizePublicHttpsUrl,
  type AggregateRatingJsonLdNode,
  type BreadcrumbListNode,
  type RateOrganizationRef,
  type RateWebSiteRef,
  type SpeakableSpecificationNode,
  type SummaryItemListInputItem,
  type SummaryItemListNode,
} from './seo';
import { rowLastModified } from './sitemap-lastmod';
import { isPlainRecord, safeIsArray } from './client-guards';

export const BUSINESS_SITEMAP_MAX_ENTRIES = 5_000;

const MAX_SITEMAP_URL_LENGTH = 2_048;
const MAX_SAME_AS_URLS = 4;
const MAX_BUSINESS_LISTING_JSONLD_ITEMS = 15;
const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/u;
const XML_UNSAFE_IMAGE_URL_RE = /[\s\p{Cc}\p{Cf}<>'"\\]/u;
const DOT_DOT_PATH_SEGMENT_RE =
  /(?:^|[\\/]|%2f|%5c)(?:\.|%2e){2}(?:[\\/?]|%2f|%5c|$)/i;
const IPV4_QUAD_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const TRAILING_DOTS_RE = /\.+$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const UNSAFE_RECORD_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function hasLoneSurrogate(value: string): boolean {
  return LONE_SURROGATE_RE.test(value);
}

function safeGetOwn<T = unknown>(obj: unknown, key: string): T | undefined {
  if (UNSAFE_RECORD_KEYS.has(key) || !obj || typeof obj !== 'object') {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key] as T;
  } catch {
    return undefined;
  }
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_KEY_RE.test(key)) return false;
  const idx = Number.parseInt(key, 10);
  return Number.isSafeInteger(idx) && idx >= 0 && idx < length;
}

function denseArrayItems<T>(input: unknown, maxItems?: number): T[] {
  const out: T[] = [];
  if (
    maxItems !== undefined &&
    (typeof maxItems !== 'number' ||
      Number.isNaN(maxItems) ||
      Object.is(maxItems, -0) ||
      !Number.isSafeInteger(maxItems) ||
      maxItems <= 0)
  ) {
    return out;
  }
  if (!safeIsArray(input)) return out;
  const len = safeArrayLength(input);
  if (len === 0) return out;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(input);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key === 'string' && isArrayIndexKey(key, len)) {
      indices.push(Number.parseInt(key, 10));
    }
  }
  indices.sort((a, b) => a - b);
  for (let i = 0; i < indices.length; i += 1) {
    if (maxItems !== undefined && out.length >= maxItems) break;
    const idx = indices[i];
    if (idx === undefined) continue;
    let hasOwn = false;
    try {
      hasOwn = Object.prototype.hasOwnProperty.call(input, idx);
    } catch {
      continue;
    }
    if (!hasOwn) continue;
    let entry: unknown;
    try {
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      out.push(entry as T);
    }
  }
  return out;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function normalizeSitemapBaseUrl(
  rawUrl: unknown,
  fallback: string = SITE_URL
): string {
  if (typeof rawUrl !== 'string') return fallback;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SITEMAP_URL_LENGTH ||
    /[\s\p{Cc}\p{Cf}]/u.test(trimmed) ||
    hasLoneSurrogate(trimmed)
  ) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return fallback;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return fallback;
    }
    const normalized = stripTrailingSlashes(
      `${parsed.origin}${parsed.pathname}`
    );
    return normalized || fallback;
  } catch {
    return fallback;
  }
}

function normalizeBoundedCount(
  rawValue: unknown,
  fallback: number,
  maxAllowed: number
): number {
  if (rawValue === undefined) return fallback;
  if (typeof rawValue !== 'number' || Number.isNaN(rawValue)) {
    return fallback;
  }
  if (Object.is(rawValue, -0) || rawValue <= 0) {
    return 0;
  }
  if (!Number.isFinite(rawValue)) {
    return fallback;
  }
  const floored = Math.floor(rawValue);
  if (!Number.isSafeInteger(floored) || floored > maxAllowed) {
    return maxAllowed;
  }
  return floored;
}

function safeValidDate(value: unknown): Date | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  try {
    if (!(value instanceof Date)) return undefined;
    const ms = Date.prototype.getTime.call(value);
    return typeof ms === 'number' && Number.isFinite(ms) ? value : undefined;
  } catch {
    return undefined;
  }
}

function safeRowLastModified(rawUpdatedAt: unknown): Date | undefined {
  if (typeof rawUpdatedAt !== 'string' || rawUpdatedAt.length > 64) {
    return undefined;
  }
  if (hasLoneSurrogate(rawUpdatedAt) || CONTROL_CHAR_RE.test(rawUpdatedAt)) {
    return undefined;
  }
  const trimmed = rawUpdatedAt.trim();
  if (!trimmed) return undefined;
  try {
    return safeValidDate(rowLastModified(trimmed));
  } catch {
    return undefined;
  }
}

function isValidSitemapBusinessSlug(rawSlug: unknown): rawSlug is string {
  return (
    isValidPublicBusinessSlug(rawSlug) &&
    !UNSAFE_RECORD_KEYS.has(rawSlug.toLowerCase())
  );
}

function isSafeSitemapUrl(url: string): boolean {
  return (
    url.length > 0 &&
    url.length <= MAX_SITEMAP_URL_LENGTH &&
    !hasLoneSurrogate(url) &&
    !CONTROL_CHAR_RE.test(url)
  );
}

function isVerifiedTimestamp(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 64) return false;
  if (hasLoneSurrogate(value) || CONTROL_CHAR_RE.test(value)) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed);
}

function isNonGlobalIpv4(host: string): boolean {
  const match = IPV4_QUAD_RE.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 0 || b === 168)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  if (!rawHost || rawHost.endsWith('.')) return true;
  const host = rawHost.toLowerCase().replace(TRAILING_DOTS_RE, '');
  return (
    !host ||
    !host.includes('.') ||
    host === 'localhost' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.arpa') ||
    host.endsWith('.lan') ||
    host.endsWith('.corp') ||
    host.endsWith('.intranet') ||
    host.startsWith('[') ||
    isNonGlobalIpv4(host)
  );
}

/**
 * Validates and normalizes a verified business `logo_url` for Next.js sitemap
 * `<image:loc>` XML serialization. Accepts HTTPS external public origins or
 * HTTPS first-party root-relative paths, rejects non-HTTPS schemes, credentials,
 * non-standard ports, fragments, private/loopback/non-global hosts, path
 * traversal, lone surrogates, and XML-unsafe chars, and XML-escapes `&` to `&amp;`.
 */
export function sanitizeSitemapBusinessImageUrl(
  rawUrl: unknown,
  rawBaseUrl: string = SITE_URL
): string | null {
  if (typeof rawUrl !== 'string' || typeof rawBaseUrl !== 'string') {
    return null;
  }
  if (
    rawUrl.length > MAX_SITEMAP_URL_LENGTH ||
    rawBaseUrl.length > MAX_SITEMAP_URL_LENGTH ||
    CONTROL_CHAR_RE.test(rawUrl) ||
    CONTROL_CHAR_RE.test(rawBaseUrl) ||
    hasLoneSurrogate(rawUrl) ||
    hasLoneSurrogate(rawBaseUrl)
  ) {
    return null;
  }
  const cleaned = rawUrl.trim();
  const cleanedBase = stripTrailingSlashes(rawBaseUrl.trim());
  if (
    !cleaned ||
    XML_UNSAFE_IMAGE_URL_RE.test(cleaned) ||
    cleaned.startsWith('//') ||
    DOT_DOT_PATH_SEGMENT_RE.test(cleaned)
  ) {
    return null;
  }

  try {
    let parsed: URL;
    if (cleaned.startsWith('/')) {
      if (!cleanedBase || /[\s\p{Cc}\p{Cf}]/u.test(cleanedBase)) {
        return null;
      }
      const baseParsed = new URL(cleanedBase);
      if (
        baseParsed.protocol !== 'https:' ||
        baseParsed.username ||
        baseParsed.password ||
        baseParsed.port !== '' ||
        baseParsed.search !== '' ||
        baseParsed.hash !== '' ||
        isPrivateOrLocalHostname(baseParsed.hostname)
      ) {
        return null;
      }
      parsed = new URL(cleaned, baseParsed.origin);
      if (
        parsed.protocol !== 'https:' ||
        parsed.origin !== baseParsed.origin ||
        parsed.username ||
        parsed.password ||
        parsed.port !== '' ||
        parsed.hash !== ''
      ) {
        return null;
      }
    } else {
      parsed = new URL(cleaned);
      if (
        parsed.protocol !== 'https:' ||
        parsed.username ||
        parsed.password ||
        parsed.port !== '' ||
        parsed.hash !== '' ||
        isPrivateOrLocalHostname(parsed.hostname)
      ) {
        return null;
      }
    }

    if (DOT_DOT_PATH_SEGMENT_RE.test(parsed.pathname)) {
      return null;
    }

    const serialized = parsed.toString();
    if (
      !serialized ||
      hasLoneSurrogate(serialized) ||
      XML_UNSAFE_IMAGE_URL_RE.test(serialized)
    ) {
      return null;
    }

    // Next.js resolveSitemap interpolates <image:loc> without XML escaping.
    const escaped = serialized.replace(/&/g, '&amp;');
    return escaped.length <= MAX_SITEMAP_URL_LENGTH ? escaped : null;
  } catch {
    return null;
  }
}

export interface BusinessSitemapRowInput {
  readonly slug: string;
  readonly updated_at: string | null;
  readonly logo_url?: string | null;
}

export interface BuildSitemapBusinessEntriesOptions {
  readonly businesses: readonly BusinessSitemapRowInput[];
  readonly baseUrl?: string;
  readonly maxEntries?: number;
}

/**
 * Builds canonical `/businesses/[slug]` sitemap entries for verified public
 * businesses with slug validation, deduplication, sparse-array protection, and
 * bounded output size.
 */
export function buildSitemapBusinessEntries(
  options: BuildSitemapBusinessEntriesOptions
): MetadataRoute.Sitemap {
  if (!isPlainRecord(options)) {
    return [];
  }
  const rawBusinesses = safeGetOwn(options, 'businesses');
  if (!safeIsArray(rawBusinesses)) {
    return [];
  }
  const rawMaxEntries = safeGetOwn(options, 'maxEntries');
  const maxEntries = normalizeBoundedCount(
    rawMaxEntries,
    BUSINESS_SITEMAP_MAX_ENTRIES,
    BUSINESS_SITEMAP_MAX_ENTRIES
  );
  if (maxEntries === 0) {
    return [];
  }

  const rawBaseUrl = safeGetOwn(options, 'baseUrl');
  const cleanBaseUrl =
    rawBaseUrl === undefined ? SITE_URL : normalizeSitemapBaseUrl(rawBaseUrl);

  const entries: MetadataRoute.Sitemap = [];
  const seenSlugs = new Set<string>();

  for (const rawBusiness of denseArrayItems<unknown>(rawBusinesses)) {
    if (entries.length >= maxEntries) break;
    if (!isPlainRecord(rawBusiness)) continue;
    const slug = safeGetOwn(rawBusiness, 'slug');
    if (!isValidSitemapBusinessSlug(slug) || seenSlugs.has(slug)) {
      continue;
    }
    const entryUrl = `${cleanBaseUrl}/businesses/${slug}`;
    if (!isSafeSitemapUrl(entryUrl)) continue;
    seenSlugs.add(slug);
    const lastModified = safeRowLastModified(
      safeGetOwn(rawBusiness, 'updated_at')
    );
    const safeImage = sanitizeSitemapBusinessImageUrl(
      safeGetOwn(rawBusiness, 'logo_url'),
      cleanBaseUrl
    );
    entries.push({
      url: entryUrl,
      ...(lastModified ? { lastModified } : {}),
      ...(safeImage ? { images: [safeImage] } : {}),
      changeFrequency: 'daily',
      priority: 0.82,
    });
  }

  return entries;
}

export interface BusinessIdentityInput {
  readonly slug?: string | null;
  readonly name?: string | null;
  readonly legal_name?: string | null;
}

function normalizeIdentitySlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

function normalizeIdentityText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = cleanJsonLdText(value, 200);
  if (!cleaned) return null;
  const normalized = cleaned
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return normalized ? normalized : null;
}

function matchesBusinessIdentity(
  rawListing: Record<string, unknown>,
  identity: {
    readonly slug: string | null;
    readonly names: ReadonlySet<string>;
  }
): boolean {
  const itemSlug = normalizeIdentitySlug(safeGetOwn(rawListing, 'item_slug'));
  if (identity.slug && itemSlug && itemSlug === identity.slug) {
    return true;
  }

  const itemName = normalizeIdentityText(safeGetOwn(rawListing, 'item_name'));
  if (itemName && identity.names.has(itemName)) {
    return true;
  }

  return false;
}

/**
 * Resolves a business's own `Organization.aggregateRating` strictly on the
 * 5-star scale (`bestRating: 5`, `worstRating: 1`, `ratingValue` in `[1, 5]`)
 * from an approved organization catalog item owned by and explicitly matching
 * the business's identity (`slug`, `name`, or `legal_name`).
 *
 * Product, service, place, third-party seller, and separately named subsidiary
 * organization listings are excluded so their reviews remain on their own
 * listing cards and are never attributed to the parent `Organization`.
 * Duplicate links to the same canonical item (via `item_id` and
 * `master_product_id`) deduplicate to a single catalog entity; if multiple
 * distinct canonical items match, attribution is skipped rather than blended.
 */
export function computeBusinessAggregateRating(
  listings: readonly PublicBusinessListing[] | null | undefined,
  business?: BusinessIdentityInput | Record<string, unknown> | null
): AggregateRatingJsonLdNode | undefined {
  if (!safeIsArray(listings) || !isPlainRecord(business)) return undefined;

  const businessSlug = normalizeIdentitySlug(safeGetOwn(business, 'slug'));
  const businessNames = new Set<string>();
  const normalizedName = normalizeIdentityText(safeGetOwn(business, 'name'));
  if (normalizedName) businessNames.add(normalizedName);
  const normalizedLegalName = normalizeIdentityText(
    safeGetOwn(business, 'legal_name')
  );
  if (normalizedLegalName) businessNames.add(normalizedLegalName);

  if (!businessSlug && businessNames.size === 0) {
    return undefined;
  }

  const identity = {
    slug: businessSlug,
    names: businessNames,
  };

  const matchingEntityKeys = new Set<string>();
  const bestByEntityKey = new Map<
    string,
    { readonly rating: number; readonly count: number }
  >();

  for (const rawListing of denseArrayItems<unknown>(listings)) {
    if (!isPlainRecord(rawListing)) continue;

    // Only reviews targeting an organization catalog entity owned by and
    // matching this business's own identity belong on Organization.aggregateRating.
    const status = safeGetOwn(rawListing, 'status');
    const listingKind = safeGetOwn(rawListing, 'listing_kind');
    const relationshipRole = safeGetOwn(rawListing, 'relationship_role');
    const rawEntityType = safeGetOwn(rawListing, 'item_entity_type');
    const itemEntityType =
      typeof rawEntityType === 'string'
        ? rawEntityType.trim().toLowerCase()
        : '';
    if (
      status !== 'approved' ||
      listingKind !== 'organization' ||
      relationshipRole !== 'owner' ||
      itemEntityType !== 'organization' ||
      !matchesBusinessIdentity(rawListing, identity)
    ) {
      continue;
    }

    const resolvedItemId = safeGetOwn(rawListing, 'resolved_item_id');
    const itemId = safeGetOwn(rawListing, 'item_id');
    const masterId = safeGetOwn(rawListing, 'master_product_id');
    const listingId = safeGetOwn(rawListing, 'id');
    const dedupeKey =
      (typeof resolvedItemId === 'string' && resolvedItemId.trim()
        ? `item:${resolvedItemId.trim()}`
        : null) ??
      (typeof itemId === 'string' && itemId.trim()
        ? `item:${itemId.trim()}`
        : null) ??
      (typeof masterId === 'string' && masterId.trim()
        ? `master:${masterId.trim()}`
        : null) ??
      (typeof listingId === 'string' && listingId.trim()
        ? `listing:${listingId.trim()}`
        : null);

    if (!dedupeKey) continue;
    // Track distinct matching canonical entities before rating validation so
    // an unrated second matching organization still triggers ambiguity.
    matchingEntityKeys.add(dedupeKey);

    const rawWeighted = safeGetOwn(rawListing, 'user_rating_weighted');
    const rawAverage = safeGetOwn(rawListing, 'average_rating');
    // Rate stores user_rating_weighted = 0 when authentic_review_count is 0;
    // treat 0 as unset so valid average_rating can still be used, while still
    // rejecting non-zero out-of-range values (e.g. 0.5 or 8.6).
    const hasWeighted =
      typeof rawWeighted === 'number' &&
      Number.isFinite(rawWeighted) &&
      rawWeighted !== 0;
    const candidateRating = hasWeighted
      ? rawWeighted
      : typeof rawAverage === 'number' && Number.isFinite(rawAverage)
        ? rawAverage
        : null;

    if (
      candidateRating === null ||
      candidateRating < 1 ||
      candidateRating > 5
    ) {
      continue;
    }

    const rawAuthentic = safeGetOwn(rawListing, 'authentic_review_count');
    const rawTotal = safeGetOwn(rawListing, 'total_reviews');
    const hasExplicitAuthentic =
      typeof rawAuthentic === 'number' && Number.isFinite(rawAuthentic);
    const authenticCount =
      hasExplicitAuthentic &&
      Number.isSafeInteger(rawAuthentic) &&
      rawAuthentic > 0
        ? rawAuthentic
        : 0;
    const totalCount =
      typeof rawTotal === 'number' &&
      Number.isSafeInteger(rawTotal) &&
      rawTotal > 0
        ? rawTotal
        : 0;
    const effectiveCount = hasExplicitAuthentic ? authenticCount : totalCount;
    if (effectiveCount <= 0) continue;

    const existing = bestByEntityKey.get(dedupeKey);
    if (!existing || effectiveCount > existing.count) {
      bestByEntityKey.set(dedupeKey, {
        rating: candidateRating,
        count: effectiveCount,
      });
    }
  }

  // Only emit when a single unambiguous catalog entity represents the business.
  if (matchingEntityKeys.size !== 1 || bestByEntityKey.size !== 1) {
    return undefined;
  }

  const [entry] = bestByEntityKey.values();
  if (!entry) return undefined;

  return buildAggregateRatingJsonLd(entry.rating, entry.count);
}

function safeHttpsLogoUrl(rawLogo: unknown): string | null {
  return sanitizePublicHttpsUrl(rawLogo);
}

function isUnsafeListingPathSegment(rawSegment: string): boolean {
  const lower = rawSegment.toLowerCase();
  if (
    lower === '.' ||
    lower === '..' ||
    lower === '%2e' ||
    lower === '%2e%2e' ||
    lower === '.%2e' ||
    lower === '%2e.' ||
    UNSAFE_RECORD_KEYS.has(lower)
  ) {
    return true;
  }
  try {
    const decoded = decodeURIComponent(rawSegment).toLowerCase();
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      UNSAFE_RECORD_KEYS.has(decoded)
    ) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

function sanitizeBusinessListingCanonicalUrl(
  rawPublicHref: unknown,
  businessCanonicalUrl: string
): string | null {
  if (typeof rawPublicHref !== 'string') return null;
  if (
    rawPublicHref.length === 0 ||
    rawPublicHref.length > MAX_SITEMAP_URL_LENGTH ||
    hasLoneSurrogate(rawPublicHref) ||
    CONTROL_CHAR_RE.test(rawPublicHref)
  ) {
    return null;
  }
  const trimmed = rawPublicHref.trim();
  if (
    trimmed.length <= 1 ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    XML_UNSAFE_IMAGE_URL_RE.test(trimmed) ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('..') ||
    DOT_DOT_PATH_SEGMENT_RE.test(trimmed)
  ) {
    return null;
  }
  const rawSegments = trimmed.split('/').filter(Boolean);
  if (rawSegments.length === 0) return null;
  for (const segment of rawSegments) {
    if (isUnsafeListingPathSegment(segment)) {
      return null;
    }
  }
  try {
    const parsed = new URL(trimmed, SITE_URL);
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== SITE_URL ||
      parsed.username ||
      parsed.password ||
      parsed.port !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    const parsedSegments = parsed.pathname.split('/').filter(Boolean);
    if (parsedSegments.length === 0) return null;
    for (const segment of parsedSegments) {
      if (isUnsafeListingPathSegment(segment)) {
        return null;
      }
    }
    const normalized = normalizeCanonicalSiteUrl(parsed.pathname);
    if (
      !normalized ||
      normalized === SITE_URL ||
      normalized === businessCanonicalUrl ||
      !normalized.startsWith(`${SITE_URL}/`) ||
      normalized.includes('..')
    ) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Emits `sameAs` identity URLs only when the business's primary domain is
 * actively verified (`domain_verified_at` is a valid timestamp). Unverified
 * website changes and unverified `additional_domains` are omitted.
 */
function collectVerifiedBusinessSameAsUrls(
  business: Record<string, unknown>
): string[] {
  if (!isVerifiedTimestamp(safeGetOwn(business, 'domain_verified_at'))) {
    return [];
  }

  const rawPrimaryDomain = safeGetOwn(business, 'primary_domain');
  if (typeof rawPrimaryDomain !== 'string') {
    return [];
  }
  const verifiedDomain = normalizeBusinessDomain(rawPrimaryDomain);
  if (!verifiedDomain) {
    return [];
  }

  const urls: string[] = [];
  const seen = new Set<string>();
  const pushSafeUrl = (candidate: string | null) => {
    if (!candidate || urls.length >= MAX_SAME_AS_URLS) return;
    if (seen.has(candidate)) return;
    seen.add(candidate);
    urls.push(candidate);
  };

  pushSafeUrl(safeExternalHttpUrl(`https://${verifiedDomain}`));

  // Include website_url only when it resolves to the same verified primary domain.
  const rawWebsiteUrl = safeGetOwn(business, 'website_url');
  if (typeof rawWebsiteUrl === 'string') {
    const websiteDomain = normalizeBusinessDomain(rawWebsiteUrl);
    if (websiteDomain === verifiedDomain) {
      pushSafeUrl(safeExternalHttpUrl(rawWebsiteUrl));
    }
  }

  return urls;
}

export interface BusinessDetailJsonLdInput {
  readonly business: PublicBusinessProfile;
  readonly listings?: readonly PublicBusinessListing[] | null;
  readonly locale?: string | null;
  readonly ratingValue?: number | null;
  readonly reviewCount?: number | null;
  readonly homeLabel?: string;
  readonly directoryLabel?: string;
}

export interface BusinessProfilePageJsonLdNode {
  readonly '@type': 'ProfilePage';
  readonly '@id': string;
  readonly url: string;
  readonly name: string;
  readonly description?: string;
  readonly inLanguage: 'vi' | 'en';
  readonly dateCreated?: string;
  readonly dateModified?: string;
  readonly isPartOf: RateWebSiteRef;
  readonly publisher: RateOrganizationRef;
  readonly breadcrumb?: { readonly '@id': string };
  readonly mainEntity: { readonly '@id': string };
  readonly speakable?: SpeakableSpecificationNode;
}

export interface BusinessOrganizationJsonLdNode {
  readonly '@type': 'Organization';
  readonly '@id': string;
  readonly name: string;
  readonly url: string;
  readonly legalName?: string;
  readonly description?: string;
  readonly logo?: string;
  readonly image?: string;
  readonly sameAs?: readonly string[];
  readonly aggregateRating?: AggregateRatingJsonLdNode;
}

export interface BusinessListingsItemListJsonLdNode extends SummaryItemListNode {
  readonly '@id': string;
  readonly about: { readonly '@id': string };
}

export interface BusinessDetailJsonLdGraph {
  readonly '@context': 'https://schema.org';
  readonly '@graph': readonly (
    | BreadcrumbListNode
    | BusinessProfilePageJsonLdNode
    | BusinessOrganizationJsonLdNode
    | BusinessListingsItemListJsonLdNode
  )[];
}

/**
 * Builds Schema.org `@graph` JSON-LD for a verified Business Directory profile
 * page, combining `BreadcrumbList`, linked `ProfilePage` (`#webpage`),
 * hardened `Organization` (`#organization`) with strictly 5-star
 * `AggregateRating` when the organization itself is rated, and an optional
 * `#1059` summary `ItemList` (`#listings`) for approved catalog listings with
 * valid internal `public_href` URLs (DOS/Rate#4055).
 */
export function buildBusinessDetailJsonLd(
  input: BusinessDetailJsonLdInput
): BusinessDetailJsonLdGraph {
  const record = isPlainRecord(input) ? input : null;
  const rawBusiness = record ? safeGetOwn(record, 'business') : undefined;
  const business = isPlainRecord(rawBusiness) ? rawBusiness : null;

  const rawLocale = record ? safeGetOwn(record, 'locale') : undefined;
  const safeLocale: 'vi' | 'en' = rawLocale === 'en' ? 'en' : 'vi';

  const rawSlug = business ? safeGetOwn(business, 'slug') : undefined;
  const cleanSlug = isValidSitemapBusinessSlug(rawSlug) ? rawSlug : '';
  const canonicalUrl = cleanSlug
    ? absoluteUrl(`/businesses/${encodeURIComponent(cleanSlug)}`)
    : absoluteUrl('/businesses');

  const safeName = cleanJsonLdText(
    business ? safeGetOwn(business, 'name') : undefined,
    200
  );
  const safeLegalName = cleanJsonLdText(
    business ? safeGetOwn(business, 'legal_name') : undefined,
    200
  );
  const safeDescription = cleanJsonLdText(
    business ? safeGetOwn(business, 'description') : undefined,
    500
  );
  const safeLogo = safeHttpsLogoUrl(
    business ? safeGetOwn(business, 'logo_url') : undefined
  );
  const safeDateCreated = sanitizeJsonLdIsoTimestamp(
    business ? safeGetOwn(business, 'created_at') : undefined
  );
  const safeDateModified = sanitizeJsonLdIsoTimestamp(
    business ? safeGetOwn(business, 'updated_at') : undefined
  );
  const sameAs = business ? collectVerifiedBusinessSameAsUrls(business) : [];

  const rawRatingValue = record ? safeGetOwn(record, 'ratingValue') : undefined;
  const rawReviewCount = record ? safeGetOwn(record, 'reviewCount') : undefined;
  const hasExplicitRatingInput =
    rawRatingValue !== undefined || rawReviewCount !== undefined;
  const explicitAggregate =
    typeof rawRatingValue === 'number' &&
    Number.isFinite(rawRatingValue) &&
    rawRatingValue >= 1 &&
    rawRatingValue <= 5
      ? buildAggregateRatingJsonLd(rawRatingValue, rawReviewCount)
      : undefined;

  const rawListings = record ? safeGetOwn(record, 'listings') : undefined;
  const aggregateRating = hasExplicitRatingInput
    ? explicitAggregate
    : computeBusinessAggregateRating(
        rawListings as readonly PublicBusinessListing[] | null | undefined,
        business
      );

  const safeHomeLabel =
    cleanJsonLdText(
      record ? safeGetOwn(record, 'homeLabel') : undefined,
      200
    ) || 'Rate';
  const safeDirectoryLabel =
    cleanJsonLdText(
      record ? safeGetOwn(record, 'directoryLabel') : undefined,
      200
    ) || 'Business Directory';

  const breadcrumb = buildBreadcrumbListNode(
    [
      {
        name: safeHomeLabel,
        item: SITE_URL,
      },
      {
        name: safeDirectoryLabel,
        item: absoluteUrl('/businesses'),
      },
      {
        name: safeName,
        item: canonicalUrl,
      },
    ],
    canonicalUrl
  );

  const organizationId = `${canonicalUrl}#organization`;
  const speakable = buildSpeakableSpecification(
    safeDescription
      ? ['h1', '[data-testid="business-profile-description"]']
      : ['h1']
  );
  const profilePageNode: BusinessProfilePageJsonLdNode = {
    '@type': 'ProfilePage',
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    name: safeName || safeDirectoryLabel,
    ...(safeDescription ? { description: safeDescription } : {}),
    inLanguage: safeLocale,
    ...(safeDateCreated ? { dateCreated: safeDateCreated } : {}),
    ...(safeDateModified ? { dateModified: safeDateModified } : {}),
    isPartOf: buildRateWebSiteRef(),
    publisher: buildRateOrganizationRef(),
    ...(breadcrumb?.['@id']
      ? { breadcrumb: { '@id': breadcrumb['@id'] } }
      : {}),
    mainEntity: { '@id': organizationId },
    ...(speakable ? { speakable } : {}),
  };

  const organizationNode: BusinessOrganizationJsonLdNode = {
    '@type': 'Organization',
    '@id': organizationId,
    name: safeName,
    url: canonicalUrl,
    ...(safeLegalName ? { legalName: safeLegalName } : {}),
    ...(safeDescription ? { description: safeDescription } : {}),
    ...(safeLogo ? { logo: safeLogo, image: safeLogo } : {}),
    ...(sameAs.length > 0 ? { sameAs } : {}),
    ...(aggregateRating ? { aggregateRating } : {}),
  };

  const summaryItems: SummaryItemListInputItem[] = [];
  const seenListingUrls = new Set<string>();
  for (const rawListing of denseArrayItems<unknown>(rawListings)) {
    if (summaryItems.length >= MAX_BUSINESS_LISTING_JSONLD_ITEMS) break;
    if (!isPlainRecord(rawListing)) continue;
    if (safeGetOwn(rawListing, 'status') !== 'approved') continue;
    const listingUrl = sanitizeBusinessListingCanonicalUrl(
      safeGetOwn(rawListing, 'public_href'),
      canonicalUrl
    );
    if (!listingUrl || seenListingUrls.has(listingUrl)) continue;
    const listingName =
      cleanJsonLdText(safeGetOwn(rawListing, 'item_name'), 200) ||
      cleanJsonLdText(safeGetOwn(rawListing, 'title'), 200);
    if (!listingName) continue;
    seenListingUrls.add(listingUrl);
    summaryItems.push({ name: listingName, url: listingUrl });
  }

  let listingsItemListNode: BusinessListingsItemListJsonLdNode | undefined;
  if (summaryItems.length > 0) {
    const listingsListName = safeName
      ? safeLocale === 'vi'
        ? `Danh mục liên kết của ${safeName}`
        : `${safeName} listings`
      : safeLocale === 'vi'
        ? 'Danh mục liên kết'
        : 'Business listings';
    const summaryList = buildSummaryItemListNode({
      name: listingsListName,
      items: summaryItems,
      maxItems: MAX_BUSINESS_LISTING_JSONLD_ITEMS,
    });
    if (summaryList.itemListElement.length > 0) {
      listingsItemListNode = {
        '@id': `${canonicalUrl}#listings`,
        ...summaryList,
        about: { '@id': organizationId },
      };
    }
  }

  const graph: Array<
    | BreadcrumbListNode
    | BusinessProfilePageJsonLdNode
    | BusinessOrganizationJsonLdNode
    | BusinessListingsItemListJsonLdNode
  > = [];
  if (breadcrumb) graph.push(breadcrumb);
  graph.push(profilePageNode);
  graph.push(organizationNode);
  if (listingsItemListNode) graph.push(listingsItemListNode);

  return {
    '@context': 'https://schema.org',
    '@graph': graph,
  };
}
