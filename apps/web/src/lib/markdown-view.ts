import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  getRatingCriteria,
  plausibleOffers,
  type ChainBranchesPayload,
  type ChainSectorFacet,
} from '@repo/shared-data/rules';
import type { RadarSignal } from '@/lib/deal-radar';
import { formatListingPrice, formatPlainPercent } from '@/lib/locale-format';
import {
  categoryCriteriaForSlug,
  type ScoredLeaderboardItem,
} from '@/lib/leaderboard-engine';
import {
  knownDosafeRiskScore,
  reviewRiskScoreOrNull,
} from '@/lib/merchant-risk-tone';
import {
  formatMerchantPricingRiskSummaryText,
  resolveMerchantPricingRisk,
} from '@/lib/merchant-pricing-risk';
import {
  formatProductDisplayTitle,
  localizedDealProductName,
} from '@/lib/product-display-title';
import {
  freshMarketStats,
  isOfferCurrent,
  isOfferNonNew,
  productMarketStats,
} from '@/lib/product-market-stats';
import type { ItemCatalogRow } from '@/lib/item-directory';
import {
  isUnsafeCatalogSlugKey,
  resolveCanonicalItemHref,
  stripControlAndTrim,
} from '@/lib/item-canonical-href';
import { cleanVariantKey } from '@/lib/variant-key';
import {
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isPlaceCategorySlug,
  resolveCompareEffectiveUserRating,
  resolveEffectiveReviewCount,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain-core';
import { resolveCompareExpertRating5Shown } from '@/lib/rate-domain';
import { buildCustomFieldDisplayRows } from '@/lib/custom-fields-display';
import {
  extractPlaceDisplayFacts,
  formatPlaceBrandLabel,
  formatPlaceKindLabel,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
  sanitizePlaceText,
  type ItemRelationsJsonLdInput,
  type PlaceDetail,
} from '@/lib/place-details';
import type {
  CanonicalCategorySlug,
  MasterProduct,
  MasterProductPriceHistorySummary,
  MerchantOffer,
  MerchantProfileDetail,
  MerchantSummary,
  RatePlatformStats,
  ReviewAnalysisSummary,
} from '@/lib/rate-api';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatRatingCount,
  formatRatingValue,
} from '@/lib/rating-display';
import {
  isValidPublicBusinessSlug,
  type PublicBusinessDetail,
  type PublicBusinessListing,
  type PublicBusinessProfile,
} from '@/lib/business-directory';
import type { PublicReviewerProfile } from '@/lib/reviewer-profiles-shared';
import type {
  PublicReviewerProfileSummary,
  ReviewRequestItem,
  ReviewRequestSort,
} from '@/lib/review-requests-shared';
import { computeBusinessAggregateRating } from '@/lib/business-seo';
import {
  AUTOMATED_BENCHMARK_METHODOLOGY_URL,
  extractObjectiveAutomatedBenchmarkCriteria5,
  hasSubjectiveAutomatedBenchmarkCriteria,
  isAutomatedBenchmarkSource,
  isRecordAutomatedBenchmarkOnly,
  isSubjectiveAutomatedBenchmarkCriterion,
  mergeExpertScoreOrigins,
  readExpertScoreOrigin,
  readStoredCommunityCriterionScore5,
  resolveExpertScoreOrigin,
  type ExpertCitationItem,
} from '@/lib/expert-citations';
import { safeExternalHttpUrl, type AggregateRatingJsonLdNode } from '@/lib/seo';
import { listingCountForSaleState, saleStateOfMaster } from '@/lib/sale-state';
import {
  GTIN_IDENTIFIER_TYPES,
  computeGtinCheckDigit,
  normalizeGtinQuery,
  resolveCanonicalDisplayOrigin,
  type ProductCertificationRecord,
  type ProductIdentifierRecord,
  type ProductOriginProfile,
} from '@/lib/product-origin-profile';
import { lookupGs1Prefix } from '@/lib/origin-code-verify';
import {
  buildDosChainAttestationUrl,
  buildOriginEvidencePath,
  getDosChainNetworkFromChainId,
  normalizeHex32,
  truncateHexMiddle,
} from '@/lib/product-origin-verify-client';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
  DealRadarRatingSource,
} from '@/server/rate/deals';
import type {
  ComboCartApiMerchantBadge,
  ComboCartApiSelectedAllocation,
  ComboCartApiStoreGroup,
  ComboCartOrchestrationResult,
} from '@/server/rate/combo-cart';
import { MCP_CANONICAL_API_ORIGIN } from '@/lib/mcp-registry-constants';
import { isNonBuiltinRecord, safeIsArray } from './client-guards';

export const CANONICAL_RATE_ORIGIN = 'https://rate.vn';
const CANONICAL_API_ORIGIN = MCP_CANONICAL_API_ORIGIN;
export const MARKDOWN_NEGOTIATED_HEADER = 'x-rate-markdown-negotiated';
export const MARKDOWN_COOKIE_LOCALE_HEADER = 'x-rate-markdown-cookie-locale';
const MAX_MARKDOWN_OUTPUT_BYTES = 32_768;
const MARKDOWN_NEGOTIATION_KEY_SYMBOL = Symbol.for(
  'rate.markdownNegotiationFallbackKey'
);

function getMarkdownNegotiationKey(): string | Buffer {
  const envKey = process.env.RATE_REVALIDATE_SECRET?.trim();
  if (envKey) return envKey;
  const globalStore = globalThis as Record<symbol, Buffer | undefined>;
  let fallback = globalStore[MARKDOWN_NEGOTIATION_KEY_SYMBOL];
  if (!fallback) {
    fallback = randomBytes(32);
    globalStore[MARKDOWN_NEGOTIATION_KEY_SYMBOL] = fallback;
  }
  return fallback;
}

/**
 * Signs an internal Markdown negotiation proof binding canonical path, resolved
 * locale, and whether locale came from a `NEXT_LOCALE` cookie so external callers
 * cannot spoof negotiated indexability or cache bypass headers on `/api/v1/rate/markdown`.
 */
export function createMarkdownNegotiationProof(
  path: string,
  locale: string,
  hasCookie = false
): string {
  const payload = `${path}|${locale}|${hasCookie ? 'cookie' : 'hdr'}`;
  return createHmac('sha256', getMarkdownNegotiationKey())
    .update(payload)
    .digest('base64url');
}

/**
 * Verifies an internal Markdown negotiation proof in constant time.
 */
export function verifyMarkdownNegotiationProof(
  proof: string | null | undefined,
  path: string,
  locale: string,
  hasCookie = false
): boolean {
  if (typeof proof !== 'string' || proof.length === 0 || proof.length > 128) {
    return false;
  }
  const expected = createMarkdownNegotiationProof(path, locale, hasCookie);
  const actualBuf = Buffer.from(proof, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

const STATIC_ASSET_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|css|js|mjs|cjs|map|json|xml|txt|woff2?|ttf|eot|pdf|zip|rsc)$/i;

const DISALLOWED_SLUG_TOKENS = new Set([
  'null',
  'undefined',
  'nan',
  'none',
  'infinity',
  '-infinity',
  'true',
  'false',
  '__proto__',
  'constructor',
  'prototype',
]);

const MARKDOWN_Q_VALUE_RE = /^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/;

function parseMediaRangeQ(params: string[]): number | null {
  let q = 1;
  for (const rawParam of params) {
    const eqIdx = rawParam.indexOf('=');
    if (eqIdx === -1) continue;
    const key = rawParam.slice(0, eqIdx).trim().toLowerCase();
    if (key !== 'q') continue;
    const val = rawParam.slice(eqIdx + 1).trim();
    if (!MARKDOWN_Q_VALUE_RE.test(val)) return null;
    q = Number(val);
  }
  return q;
}

const MAX_ACCEPT_HEADER_LENGTH = 2048;

function splitUnquotedHeader(
  input: string,
  delimiter: string
): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '\\') {
        if (i + 1 >= input.length) return null;
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }

  if (inQuotes) return null;
  parts.push(input.slice(start));
  return parts;
}

/**
 * RFC 9110 media-type `q` parser returning `true` ONLY when `text/markdown` is
 * explicitly present with `q > 0` and strictly greater than explicit `text/html`
 * quality. Wildcards (`*\/*`, `text\/*`) never match `text/markdown`.
 */
export function prefersMarkdownAccept(acceptHeader: string | null): boolean {
  if (
    typeof acceptHeader !== 'string' ||
    acceptHeader.length === 0 ||
    acceptHeader.length > MAX_ACCEPT_HEADER_LENGTH
  ) {
    return false;
  }
  if (!acceptHeader.toLowerCase().includes('text/markdown')) {
    return false;
  }

  const ranges = splitUnquotedHeader(acceptHeader, ',');
  if (ranges === null) {
    return false;
  }

  let markdownQ = -1;
  let htmlQ: number | null = null;

  for (const rawRange of ranges) {
    const trimmed = rawRange.trim();
    if (!trimmed) continue;
    const segments = splitUnquotedHeader(trimmed, ';');
    if (segments === null) {
      return false;
    }
    const [rawType, ...params] = segments;
    const mediaType = (rawType ?? '').trim().toLowerCase();
    if (mediaType !== 'text/markdown' && mediaType !== 'text/html') {
      continue;
    }
    const q = parseMediaRangeQ(params);
    if (q === null) continue;
    if (mediaType === 'text/markdown') {
      markdownQ = Math.max(markdownQ, q);
    } else {
      htmlQ = htmlQ === null ? q : Math.max(htmlQ, q);
    }
  }

  if (markdownQ <= 0) return false;
  if (htmlQ !== null) return markdownQ > htmlQ;
  return true;
}

const SUPPORTED_MARKDOWN_LOCALES = new Set<SupportedRateLocale>(['vi', 'en']);

/**
 * RFC 9110 `Accept-Language` q-weight parser used ONLY for `Accept: text/markdown`
 * negotiation when no `NEXT_LOCALE` cookie is set. Matches primary subtags
 * (e.g. `en-US` -> `'en'`, `vi-VN` -> `'vi'`), ignores `q=0`
 * and invalid entries, and falls back to `defaultLocale` (`'vi'`).
 */
export function resolvePreferredMarkdownLocale(
  acceptLanguageHeader: string | null,
  defaultLocale: SupportedRateLocale = 'vi'
): SupportedRateLocale {
  if (
    typeof acceptLanguageHeader !== 'string' ||
    acceptLanguageHeader.trim().length === 0
  ) {
    return defaultLocale;
  }

  let bestLocale: SupportedRateLocale | null = null;
  let bestQ = 0;

  for (const rawRange of acceptLanguageHeader.slice(0, 1024).split(',')) {
    const trimmed = rawRange.trim();
    if (!trimmed) continue;
    const [rawTag, ...params] = trimmed.split(';');
    const tag = (rawTag ?? '').trim().toLowerCase();
    if (
      !tag ||
      tag === '*' ||
      !/^[a-z]{2,3}(?:[-_][a-z0-9]{1,8})*$/.test(tag)
    ) {
      continue;
    }
    const primary = tag.split(/[-_]/)[0] as SupportedRateLocale;
    if (!SUPPORTED_MARKDOWN_LOCALES.has(primary)) continue;

    const q = parseMediaRangeQ(params);
    if (q === null || q <= 0) continue;
    if (q > bestQ) {
      bestQ = q;
      bestLocale = primary;
    }
  }

  return bestLocale ?? defaultLocale;
}

function isValidMarkdownSlug(raw: string, maxLength = 120): boolean {
  if (typeof raw !== 'string') return false;
  const lower = raw.toLowerCase();
  return (
    raw.length >= 1 &&
    raw.length <= maxLength &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(raw) &&
    /[a-zA-Z0-9]/.test(raw) &&
    !/^0+$/.test(raw) &&
    !raw.endsWith('.') &&
    !raw.includes('..') &&
    !STATIC_ASSET_EXT_RE.test(lower) &&
    !DISALLOWED_SLUG_TOKENS.has(lower) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, raw) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, lower)
  );
}

function isValidMarkdownComparePin(raw: string): boolean {
  const atIdx = raw.indexOf('@');
  if (atIdx === -1) {
    return isValidMarkdownSlug(raw, 120);
  }
  if (raw.indexOf('@', atIdx + 1) !== -1) return false;
  const slugPart = raw.slice(0, atIdx);
  const variantPart = raw.slice(atIdx + 1);
  return (
    isValidMarkdownSlug(slugPart, 120) &&
    variantPart.length >= 1 &&
    variantPart.length <= 64 &&
    /^[a-zA-Z0-9_-]+$/.test(variantPart) &&
    /[a-zA-Z0-9]/.test(variantPart) &&
    !DISALLOWED_SLUG_TOKENS.has(variantPart.toLowerCase())
  );
}

const REVIEWER_MARKDOWN_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_REVIEWER_MARKDOWN_SLUG_LENGTH = 80;
const REQUEST_CATEGORY_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VALID_REQUEST_SORTS = new Set<ReviewRequestSort>([
  'hot',
  'bounty',
  'newest',
  'answered',
]);

function isValidReviewerMarkdownSlug(slug: string): boolean {
  return (
    slug.length >= 1 &&
    slug.length <= MAX_REVIEWER_MARKDOWN_SLUG_LENGTH &&
    REVIEWER_MARKDOWN_SLUG_RE.test(slug) &&
    !DISALLOWED_SLUG_TOKENS.has(slug)
  );
}

export function isValidRequestCategorySlug(slug: string): boolean {
  return (
    slug.length >= 1 &&
    slug.length <= 64 &&
    slug !== 'all' &&
    REQUEST_CATEGORY_SLUG_RE.test(slug) &&
    !DISALLOWED_SLUG_TOKENS.has(slug)
  );
}

const STATIC_NEGOTIABLE_PATHS = new Set([
  '/',
  '/businesses',
  '/categories',
  '/deals',
  '/inspect',
  '/leaderboard',
  '/merchants',
  '/methodology',
  '/requests',
  '/compare',
  '/developers',
  '/faq',
  '/about-us',
  '/privacy-policy',
  '/terms',
  '/contact-us',
]);

const KNOWN_HTML_ONLY_EXACT_PATHS = new Set([
  '/admin/moderation',
  '/business',
  '/email/preferences',
  '/email/unsubscribed',
  '/forgot-password',
  '/login',
  '/privacy',
  '/register',
  '/rewards',
  '/terms-of-service',
  '/terms-of-services',
  '/two-factor-auth',
  '/watchlist',
]);

const KNOWN_HTML_ONLY_DYNAMIC_PREFIXES = new Set<string>();

/**
 * Returns true for real App Router HTML-only page routes that do not yet have a
 * Markdown Truth Card renderer so `Accept: text/markdown` does not misclassify
 * them as 404 Not Found.
 */
export function isKnownHtmlOnlyPagePath(pathname: string): boolean {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return false;
  if (
    pathname.length > 512 ||
    /[\p{Cc}?#\\]/u.test(pathname) ||
    pathname.includes('..')
  ) {
    return false;
  }
  const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const lower = trimmed.toLowerCase();
  if (!lower.includes('%') && KNOWN_HTML_ONLY_EXACT_PATHS.has(lower)) {
    return true;
  }
  const segments = trimmed.slice(1).split('/');
  if (segments.length === 2) {
    const head = segments[0]!.toLowerCase();
    const rawTail = segments[1]!;
    if (!KNOWN_HTML_ONLY_DYNAMIC_PREFIXES.has(head) || rawTail.length === 0) {
      return false;
    }
    let decodedTail = rawTail;
    if (rawTail.includes('%')) {
      try {
        decodedTail = decodeURIComponent(rawTail);
      } catch {
        return false;
      }
      if (
        decodedTail.length === 0 ||
        decodedTail.length > 160 ||
        /[\p{Cc}/?#\\]/u.test(decodedTail) ||
        decodedTail.includes('..')
      ) {
        return false;
      }
      return true;
    }
    return isValidMarkdownSlug(rawTail, 120);
  }
  return false;
}

/**
 * Normalizes and validates whether a pathname supports Markdown content negotiation:
 * `/`, `/businesses`, `/businesses/{slug}`, `/categories`, `/deals`, `/inspect`, `/leaderboard`,
 * `/merchants`, `/merchants/{slug}`, `/requests`, `/reviewers/{slug}`, `/compare`, `/compare/{versus}`,
 * `/developers`, `/methodology`, `/faq`, `/about-us`, `/privacy-policy`, `/terms`, `/contact-us`,
 * `/{category}`, `/{category}/{slug}`.
 */
export function normalizeMarkdownPath(pathname: string): string | null {
  if (typeof pathname !== 'string') return null;
  if (
    pathname.length === 0 ||
    pathname.length > 512 ||
    /[\p{Cc}?#\\]/u.test(pathname) ||
    pathname.includes('..') ||
    pathname.includes('%')
  ) {
    return null;
  }
  if (!pathname.startsWith('/')) return null;

  const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (!trimmed) return '/';

  const lower = trimmed.toLowerCase();
  if (
    lower.endsWith('.rsc') ||
    lower.includes('.segments/') ||
    lower.endsWith('.segments') ||
    STATIC_ASSET_EXT_RE.test(lower)
  ) {
    return null;
  }

  if (STATIC_NEGOTIABLE_PATHS.has(lower)) {
    return lower;
  }

  const segments = trimmed.slice(1).split('/');
  if (segments.some((s) => s.length === 0)) return null;

  if (segments.length === 1) {
    const cat = segments[0]!.toLowerCase();
    return isCanonicalCategorySlug(cat) ? `/${cat}` : null;
  }

  if (segments.length === 2) {
    const head = segments[0]!.toLowerCase();
    const tail = segments[1]!;
    if (head === 'businesses') {
      const normalizedBusinessSlug = tail.toLowerCase();
      return isValidPublicBusinessSlug(normalizedBusinessSlug)
        ? `/businesses/${normalizedBusinessSlug}`
        : null;
    }
    if (head === 'reviewers') {
      const normalizedReviewerSlug = tail.toLowerCase();
      return isValidReviewerMarkdownSlug(normalizedReviewerSlug)
        ? `/reviewers/${normalizedReviewerSlug}`
        : null;
    }
    if (head === 'merchants') {
      return isValidMarkdownSlug(tail, 120) ? `/merchants/${tail}` : null;
    }
    if (head === 'compare') {
      const vsParts = tail.split('-vs-');
      if (vsParts.length !== 2) return null;
      const [partA, partB] = [vsParts[0]!, vsParts[1]!];
      if (
        !isValidMarkdownComparePin(partA) ||
        !isValidMarkdownComparePin(partB) ||
        partA.toLowerCase() === partB.toLowerCase()
      ) {
        return null;
      }
      return `/compare/${tail}`;
    }
    if (isCanonicalCategorySlug(head) && isValidMarkdownSlug(tail, 120)) {
      return `/${head}/${tail}`;
    }
    return null;
  }

  return null;
}

export function isMarkdownNegotiablePath(pathname: string): boolean {
  return normalizeMarkdownPath(pathname) !== null;
}

const DIRECT_ONLY_MARKDOWN_API_PATHS = new Set(['/combo-cart']);

/**
 * Normalizes a path accepted by the direct `/api/v1/rate/markdown?path=...`
 * endpoint. Includes all negotiable HTML routes plus direct-only agent tool
 * views (such as `/combo-cart`) that do not rewrite public HTML pages via
 * `proxy.ts`.
 */
export function normalizeDirectMarkdownApiPath(
  pathname: string
): string | null {
  const negotiable = normalizeMarkdownPath(pathname);
  if (negotiable !== null) return negotiable;
  if (typeof pathname !== 'string') return null;
  if (
    pathname.length === 0 ||
    pathname.length > 512 ||
    /[\p{Cc}?#\\]/u.test(pathname) ||
    pathname.includes('..') ||
    pathname.includes('%') ||
    !pathname.startsWith('/')
  ) {
    return null;
  }
  const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const lower = trimmed.toLowerCase();
  return DIRECT_ONLY_MARKDOWN_API_PATHS.has(lower) ? lower : null;
}

const MARKDOWN_UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const MARKDOWN_ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MARKDOWN_URL_DISALLOWED_RE = /[\s\p{Cc}\p{Cf}<>[\]()\\`|*]/u;
const MARKDOWN_UNSAFE_FORMAT_CHAR_RE = /(?!\u200D)\p{Cf}/gu;
const MAX_MARKDOWN_EXTERNAL_URL_LENGTH = 500;
const PRIVATE_172_HOST_RE = /^172\.(1[6-9]|2\d|3[01])\./;
const IPV4_QUAD_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const MAX_PLACE_CUSTOM_FIELD_ROWS = 16;
const MAX_PLACE_RELATIONS = 8;
const MAX_PLACE_RELATIONS_PER_ROLE = 4;

function isNonGlobalIpv4Host(rawHost: string): boolean {
  const match = IPV4_QUAD_RE.exec(rawHost);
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

function ownProp(obj: unknown, key: string): unknown {
  if (
    MARKDOWN_UNSAFE_KEYS.has(key) ||
    typeof obj !== 'object' ||
    obj === null
  ) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeDenseArray<T>(input: unknown, maxItems = 128): T[] {
  const out: T[] = [];
  if (
    typeof maxItems !== 'number' ||
    !Number.isSafeInteger(maxItems) ||
    maxItems <= 0
  ) {
    return out;
  }
  try {
    if (!Array.isArray(input)) return out;
    const len = input.length;
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len <= 0) {
      return out;
    }
    const ownKeys = Object.getOwnPropertyNames(input);
    const indices: number[] = [];
    for (let i = 0; i < ownKeys.length; i += 1) {
      const key = ownKeys[i];
      if (typeof key === 'string' && MARKDOWN_ARRAY_INDEX_RE.test(key)) {
        const idx = Number.parseInt(key, 10);
        if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
          indices.push(idx);
        }
      }
    }
    indices.sort((a, b) => a - b);
    for (let i = 0; i < indices.length; i += 1) {
      if (out.length >= maxItems) break;
      const idx = indices[i]!;
      let hasOwn = false;
      try {
        hasOwn = Object.prototype.hasOwnProperty.call(input, idx);
      } catch {
        continue;
      }
      if (!hasOwn) continue;
      let item: unknown;
      try {
        item = input[idx];
      } catch {
        continue;
      }
      if (item !== undefined) {
        out.push(item as T);
      }
    }
  } catch {
    return out;
  }
  return out;
}

function isSafeExternalHttpHost(host: string): boolean {
  if (
    !host ||
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    PRIVATE_172_HOST_RE.test(host) ||
    host.startsWith('[') ||
    !host.includes('.') ||
    isNonGlobalIpv4Host(host)
  ) {
    return false;
  }
  return true;
}

export function safeMarkdownExternalUrl(
  raw: unknown,
  options?: { maxLen?: number }
): string | null {
  if (typeof raw !== 'string') return null;
  if (stripLoneUtf16Surrogates(raw) !== raw) return null;
  const maxLen =
    typeof options?.maxLen === 'number' &&
    Number.isSafeInteger(options.maxLen) &&
    options.maxLen > 0
      ? options.maxLen
      : MAX_MARKDOWN_EXTERNAL_URL_LENGTH;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > maxLen ||
    MARKDOWN_URL_DISALLOWED_RE.test(trimmed) ||
    trimmed.includes('~~')
  ) {
    return null;
  }
  let fullSerialized: string;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!isSafeExternalHttpHost(host)) {
      return null;
    }
    fullSerialized = parsed.toString();
  } catch {
    return null;
  }
  if (
    !fullSerialized ||
    fullSerialized.length > maxLen ||
    stripLoneUtf16Surrogates(fullSerialized) !== fullSerialized ||
    MARKDOWN_URL_DISALLOWED_RE.test(fullSerialized) ||
    fullSerialized.includes('~~')
  ) {
    return null;
  }
  return fullSerialized;
}

function safeMarkdownHttpsUrl(raw: unknown): string | null {
  const safe = safeMarkdownExternalUrl(raw);
  if (!safe || !safe.startsWith('https://')) {
    return null;
  }
  return safe;
}

const PLACE_RELATION_LABELS: Readonly<Record<string, string>> = {
  part_of_chain: 'Chain',
  developed_by: 'Developer',
  built_by: 'Builder',
  managed_by: 'Operator',
};

const PLACE_RELATION_DEFAULT_CATEGORIES: Readonly<Record<string, string>> = {
  part_of_chain: 'chains',
  developed_by: 'real-estate-developers',
  built_by: 'real-estate-contractors',
  managed_by: 'property-management',
};

function sanitizePlaceRelationTargetSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    stripLoneUtf16Surrogates(raw) !== raw ||
    /[\p{Cc}\p{Cf}]/u.test(raw) ||
    raw.length > 256
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (!isValidMarkdownSlug(trimmed, 120)) {
    return null;
  }
  return trimmed;
}

function normalizeUrlWithoutQueryOrHash(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`
      .replace(/\/+$/, '')
      .toLowerCase();
  } catch {
    return rawUrl.split(/[?#]/)[0]!.replace(/\/+$/, '').toLowerCase();
  }
}

function collectPlaceRelationLines(options: {
  readonly itemRelations: ItemRelationsJsonLdInput;
  readonly canonicalUrl: string;
  readonly selfSlug: string;
  readonly sourceCategorySlug: CanonicalCategorySlug;
}): { readonly lines: string[]; readonly chainNamesLower: Set<string> } {
  const lines: string[] = [];
  const chainNamesLower = new Set<string>();
  const rawRelations = options.itemRelations;
  if (!rawRelations) return { lines, chainNamesLower };

  let forwardList: unknown[];
  if (safeIsArray(rawRelations)) {
    forwardList = safeDenseArray<unknown>(rawRelations, 32);
  } else if (isNonBuiltinRecord(rawRelations)) {
    forwardList = safeDenseArray<unknown>(ownProp(rawRelations, 'forward'), 32);
  } else {
    return { lines, chainNamesLower };
  }
  if (forwardList.length === 0) return { lines, chainNamesLower };

  const normalizedSelfUrl = normalizeUrlWithoutQueryOrHash(
    typeof options.canonicalUrl === 'string' ? options.canonicalUrl : ''
  );
  const normalizedSelfSlug =
    typeof options.selfSlug === 'string'
      ? options.selfSlug.trim().toLowerCase()
      : '';

  const grouped = new Map<string, string[]>();
  const seenByRole = new Map<string, Set<string>>();
  let totalAccepted = 0;

  for (const rel of forwardList) {
    if (totalAccepted >= MAX_PLACE_RELATIONS) break;
    if (!isNonBuiltinRecord(rel)) continue;
    const rawRelType = ownProp(rel, 'relation_type');
    if (
      typeof rawRelType !== 'string' ||
      !Object.prototype.hasOwnProperty.call(PLACE_RELATION_LABELS, rawRelType)
    ) {
      continue;
    }
    const label = PLACE_RELATION_LABELS[rawRelType]!;
    const rawItem = ownProp(rel, 'item');
    if (!isNonBuiltinRecord(rawItem)) continue;

    const targetName = sanitizePlaceText(ownProp(rawItem, 'name'), 120);
    if (!targetName) continue;
    const normalizedTargetName = sanitizeMarkdownPlain(targetName, 120);
    const escapedName = escapeMarkdownText(targetName, 80);
    if (!normalizedTargetName || !escapedName) continue;

    const targetSlug = sanitizePlaceRelationTargetSlug(
      ownProp(rawItem, 'slug')
    );
    const rawTargetCategory = ownProp(rawItem, 'category_slug');
    const cleanTargetCategory =
      typeof rawTargetCategory === 'string'
        ? sanitizeMarkdownPlain(rawTargetCategory, 64).toLowerCase()
        : '';
    const defaultCategory =
      rawRelType === 'part_of_chain' &&
      options.sourceCategorySlug === 'bank-branches'
        ? 'banks'
        : PLACE_RELATION_DEFAULT_CATEGORIES[rawRelType];
    const resolvedTargetCategory = isCanonicalCategorySlug(cleanTargetCategory)
      ? cleanTargetCategory
      : cleanTargetCategory === 'chains'
        ? 'chains'
        : defaultCategory;

    const targetUrl =
      targetSlug && resolvedTargetCategory
        ? safeRateCanonicalUrl(
            `/${resolvedTargetCategory}/${encodeURIComponent(targetSlug)}`
          )
        : null;
    const normalizedTargetUrl = targetUrl
      ? normalizeUrlWithoutQueryOrHash(targetUrl)
      : null;

    if (
      (normalizedTargetUrl && normalizedTargetUrl === normalizedSelfUrl) ||
      (targetSlug &&
        normalizedSelfSlug &&
        targetSlug.toLowerCase() === normalizedSelfSlug &&
        (!normalizedTargetUrl ||
          resolvedTargetCategory === options.sourceCategorySlug))
    ) {
      continue;
    }

    let roleSeen = seenByRole.get(label);
    if (!roleSeen) {
      roleSeen = new Set<string>();
      seenByRole.set(label, roleSeen);
    }
    const dedupeKey = normalizedTargetUrl ?? normalizedTargetName.toLowerCase();
    if (roleSeen.has(dedupeKey)) continue;

    let roleEntries = grouped.get(label);
    if (!roleEntries) {
      roleEntries = [];
      grouped.set(label, roleEntries);
    }
    if (roleEntries.length >= MAX_PLACE_RELATIONS_PER_ROLE) continue;

    roleSeen.add(dedupeKey);
    totalAccepted += 1;
    if (rawRelType === 'part_of_chain') {
      chainNamesLower.add(normalizedTargetName.toLowerCase());
    }
    roleEntries.push(
      targetUrl ? `[${escapedName}](${targetUrl})` : escapedName
    );
  }

  for (const [label, entries] of grouped) {
    if (entries.length > 0) {
      lines.push(`- ${label}: ${entries.join(', ')}`);
    }
  }
  return { lines, chainNamesLower };
}

function buildPlaceTruthLines(options: {
  readonly product: MasterProduct;
  readonly categorySlug: CanonicalCategorySlug;
  readonly locale: SupportedRateLocale;
  readonly canonicalUrl: string;
  readonly selfSlug: string;
  readonly placeDetail?: PlaceDetail | null;
  readonly itemRelations?: ItemRelationsJsonLdInput;
}): string[] {
  const { product, categorySlug, locale } = options;
  const safePlaceDetail = isNonBuiltinRecord(options.placeDetail)
    ? (options.placeDetail as unknown as PlaceDetail)
    : null;

  const placePriceMin = safePlaceDetail
    ? ownProp(safePlaceDetail, 'price_min')
    : undefined;
  const placePriceMax = safePlaceDetail
    ? ownProp(safePlaceDetail, 'price_max')
    : undefined;
  const hasPlacePriceEndpoint =
    (typeof placePriceMin === 'number' &&
      Number.isFinite(placePriceMin) &&
      placePriceMin > 0) ||
    (typeof placePriceMax === 'number' &&
      Number.isFinite(placePriceMax) &&
      placePriceMax > 0);
  const rawMinPrice = ownProp(product, 'min_price');
  const rawMaxPrice = ownProp(product, 'max_price');
  const fallbackPriceMin =
    !hasPlacePriceEndpoint &&
    typeof rawMinPrice === 'number' &&
    Number.isFinite(rawMinPrice)
      ? rawMinPrice
      : null;
  const fallbackPriceMax =
    !hasPlacePriceEndpoint &&
    typeof rawMaxPrice === 'number' &&
    Number.isFinite(rawMaxPrice)
      ? rawMaxPrice
      : null;

  const facts = extractPlaceDisplayFacts({
    placeDetail: safePlaceDetail,
    branches: [],
    categorySlug,
    locale,
    fallbackPriceMin,
    fallbackPriceMax,
  });

  const rawDistrictCode = safePlaceDetail
    ? ownProp(safePlaceDetail, 'district_code')
    : undefined;
  const rawProvinceCode = safePlaceDetail
    ? ownProp(safePlaceDetail, 'province_code')
    : undefined;
  const districtLabel =
    typeof rawDistrictCode === 'string'
      ? formatVietnamDistrictLabel(rawDistrictCode, locale)
      : null;
  const provinceLabel =
    typeof rawProvinceCode === 'string'
      ? formatVietnamProvinceLabel(rawProvinceCode, locale)
      : null;

  const lines: string[] = [];

  const { lines: relationLines, chainNamesLower } = collectPlaceRelationLines({
    itemRelations: options.itemRelations,
    canonicalUrl: options.canonicalUrl,
    selfSlug: options.selfSlug,
    sourceCategorySlug: categorySlug,
  });
  for (const relLine of relationLines) {
    lines.push(relLine);
  }

  const rawBrand = ownProp(product, 'brand');
  if (typeof rawBrand === 'string') {
    const cleanRawBrand = sanitizeMarkdownPlain(
      sanitizePlaceText(rawBrand, 64),
      64
    );
    const brandLower = cleanRawBrand.toLowerCase();
    const isStandaloneDefaultWithChain =
      chainNamesLower.size > 0 && brandLower === 'independent';
    if (
      cleanRawBrand &&
      brandLower !== 'n/a' &&
      !isStandaloneDefaultWithChain &&
      !chainNamesLower.has(brandLower)
    ) {
      const localizedBrand = formatPlaceBrandLabel(cleanRawBrand, locale);
      const escapedBrand = escapeMarkdownText(localizedBrand, 64);
      if (escapedBrand) {
        lines.push(`- Brand: ${escapedBrand}`);
      }
    }
  }

  if (facts.cleanAddress) {
    const escapedAddress = escapeMarkdownText(facts.cleanAddress, 300);
    if (escapedAddress) {
      lines.push(`- Street Address: ${escapedAddress}`);
    }
  }
  if (districtLabel) {
    const escapedDistrict = escapeMarkdownText(districtLabel, 80);
    if (escapedDistrict) {
      lines.push(`- District: ${escapedDistrict}`);
    }
  }
  if (provinceLabel) {
    const escapedProvince = escapeMarkdownText(provinceLabel, 80);
    if (escapedProvince) {
      lines.push(`- City / Province: ${escapedProvince}`);
    }
  }
  if (facts.coords) {
    lines.push(
      `- Coordinates: ${facts.coords.latText}, ${facts.coords.lngText} ([Map](${facts.coords.mapUrl}))`
    );
  }
  if (facts.safePhone) {
    const escapedPhone = escapeMarkdownText(facts.safePhone.display, 40);
    if (escapedPhone) {
      lines.push(`- Phone: ${escapedPhone}`);
    }
  }
  const safeWebsite = facts.safeWebsite
    ? safeMarkdownExternalUrl(facts.safeWebsite)
    : null;
  if (safeWebsite) {
    lines.push(`- Website: ${safeWebsite}`);
  }
  if (facts.cleanOpeningHours) {
    const escapedHours = escapeMarkdownText(facts.cleanOpeningHours, 300);
    if (escapedHours) {
      lines.push(`- Opening Hours: ${escapedHours}`);
    }
  }
  if (facts.cleanCuisine) {
    const escapedCuisine = escapeMarkdownText(facts.cleanCuisine, 160);
    if (escapedCuisine) {
      lines.push(`- Cuisine: ${escapedCuisine}`);
    }
  }
  const rawSpecs = ownProp(product, 'specifications');
  const rawCustomFields = isNonBuiltinRecord(rawSpecs)
    ? ownProp(rawSpecs, 'custom_fields')
    : undefined;
  let customFallbackStarRating: number | null = null;
  if (facts.safeStarRating === null && isNonBuiltinRecord(rawCustomFields)) {
    const rawCustomStar = ownProp(rawCustomFields, 'star_rating');
    const parsedCustomStar =
      typeof rawCustomStar === 'number'
        ? rawCustomStar
        : typeof rawCustomStar === 'string' &&
            /^\d+(?:\.\d+)?$/.test(rawCustomStar.trim())
          ? Number(rawCustomStar.trim())
          : NaN;
    if (
      Number.isFinite(parsedCustomStar) &&
      parsedCustomStar >= 1 &&
      parsedCustomStar <= 5
    ) {
      customFallbackStarRating = parsedCustomStar;
    }
  }
  const officialStarRating = facts.safeStarRating ?? customFallbackStarRating;
  if (officialStarRating !== null) {
    lines.push(
      `- Official Classification: ${formatMarkdownStars5(officialStarRating, locale)}`
    );
  }
  if (facts.safeTier) {
    lines.push(`- Price Tier: ${escapeMarkdownText(facts.safeTier, 16)}`);
  }
  if (facts.formattedPriceRange) {
    const escapedRange = escapeMarkdownText(facts.formattedPriceRange, 120);
    if (escapedRange) {
      lines.push(`- Reference Price Range: ${escapedRange}`);
    }
  }

  if (isNonBuiltinRecord(rawCustomFields)) {
    let customRows: ReturnType<typeof buildCustomFieldDisplayRows> = [];
    try {
      customRows = buildCustomFieldDisplayRows(
        rawCustomFields,
        categorySlug,
        locale
      );
    } catch {
      customRows = [];
    }
    const cleanCuisineLower = facts.cleanCuisine?.trim().toLowerCase() ?? null;
    let emittedCustomRows = 0;
    for (const row of customRows) {
      if (emittedCustomRows >= MAX_PLACE_CUSTOM_FIELD_ROWS) break;
      if (row.key === 'star_rating') {
        continue;
      }
      if (
        row.key === 'cuisine_type' &&
        cleanCuisineLower &&
        row.value.trim().toLowerCase() === cleanCuisineLower
      ) {
        continue;
      }
      const escapedLabel = escapeMarkdownText(row.label, 64);
      const escapedValue = escapeMarkdownText(row.value, 160);
      if (escapedLabel && escapedValue) {
        lines.push(`- ${escapedLabel}: ${escapedValue}`);
        emittedCustomRows += 1;
      }
    }
  }

  return lines;
}

const LONE_UTF16_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function stripLoneUtf16Surrogates(value: string): string {
  return value.replace(LONE_UTF16_SURROGATE_RE, '');
}

function sanitizeMarkdownPlain(raw: unknown, maxLen = 240): string {
  if (raw == null) return '';
  let text: string;
  if (typeof raw === 'string') {
    text = raw;
  } else if (typeof raw === 'number' || typeof raw === 'boolean') {
    text = String(raw);
  } else {
    try {
      text = String(raw);
    } catch {
      return '';
    }
  }
  const preBounded =
    text.length > maxLen * 4 ? text.slice(0, maxLen * 4) : text;
  const sliced = preBounded
    .replace(MARKDOWN_UNSAFE_FORMAT_CHAR_RE, '')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return stripLoneUtf16Surrogates(sliced).trim();
}

export function escapeMarkdownText(raw: unknown, maxLen = 240): string {
  const clean = sanitizeMarkdownPlain(raw, maxLen);
  if (!clean) return '';
  return clean.replace(/[\\[\]()*_`#|<>]/g, '\\$&');
}

/**
 * Fail-closed Markdown table cell sanitizer. Strips control/format chars,
 * lone UTF-16 surrogates, em/en-dashes, and escapes pipe/bracket/link syntax
 * so untrusted catalog text cannot break table columns or inject Markdown.
 */
export function sanitizeMarkdownCell(raw: unknown, maxLen = 240): string {
  return escapeMarkdownText(raw, maxLen);
}

export function safeRateCanonicalUrl(pathOrUrl: string): string {
  const clean = sanitizeMarkdownPlain(pathOrUrl, 300).replace(
    /[\s<>()|[\]\\`*]/g,
    ''
  );
  if (
    clean === CANONICAL_RATE_ORIGIN ||
    clean.startsWith(`${CANONICAL_RATE_ORIGIN}/`)
  ) {
    return clean;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean) || clean.startsWith('//')) {
    return `${CANONICAL_RATE_ORIGIN}/`;
  }
  const rel = clean.startsWith('/') ? clean : `/${clean}`;
  return `${CANONICAL_RATE_ORIGIN}${rel}`;
}

/**
 * Formats a 0-5 score strictly on the 5-star scale (`★ X.X/5`).
 */
export function formatMarkdownStars5(
  starsValue: number | null | undefined,
  locale: SupportedRateLocale = 'vi'
): string {
  if (
    typeof starsValue !== 'number' ||
    !Number.isFinite(starsValue) ||
    starsValue <= 0
  ) {
    return 'N/A';
  }
  const shown = displayedScore5(Math.min(5, starsValue));
  if (shown <= 0) return 'N/A';
  return `★ ${formatRatingValue(shown, locale, 1)}/5`;
}

function formatExpertMarkdownStars(
  rawExpert: unknown,
  locale: SupportedRateLocale
): string {
  const stars = expertScore10ToStars5(rawExpert);
  return formatMarkdownStars5(stars, locale);
}

function resolveDealRatingSource(deal: unknown): DealRadarRatingSource {
  const raw = ownProp(deal, 'ratingSource');
  if (
    raw === 'expert' ||
    raw === 'buyer' ||
    raw === 'marketplace' ||
    raw === 'none'
  ) {
    return raw;
  }
  return 'none';
}

function formatDealMarkdownStars(
  deal: unknown,
  locale: SupportedRateLocale
): string {
  const rawRating5 = ownProp(deal, 'rawRating5');
  if (
    typeof rawRating5 === 'number' &&
    Number.isFinite(rawRating5) &&
    rawRating5 > 0
  ) {
    const formatted = formatMarkdownStars5(rawRating5, locale);
    if (formatted !== 'N/A') return formatted;
  }
  return formatExpertMarkdownStars(ownProp(deal, 'jreviewsScore10'), locale);
}

function formatAutomatedBenchmarkScoreLabel(
  locale: SupportedRateLocale
): string {
  if (locale === 'vi') return 'Điểm benchmark tự động';
  return 'Automated benchmark score';
}

function formatNotRatedYetMarkdownLabel(locale: SupportedRateLocale): string {
  if (locale === 'vi') return 'Chưa có đánh giá';
  return 'Not rated yet';
}

function formatAutomatedBenchmarkMethodologyLabel(
  locale: SupportedRateLocale
): string {
  if (locale === 'vi') return 'Xem phương pháp chấm';
  return 'View methodology';
}

function formatExternalCitationLinkLabel(locale: SupportedRateLocale): string {
  if (locale === 'vi') return 'Xem bài gốc';
  return 'Read review';
}

function finalizeMarkdown(lines: readonly string[]): string {
  const raw = `${stripLoneUtf16Surrogates(
    lines
      .join('\n')
      .replace(MARKDOWN_UNSAFE_FORMAT_CHAR_RE, '')
      .replace(/[\u2013\u2014]/g, '-')
      .trimEnd()
  )}\n`;
  if (Buffer.byteLength(raw, 'utf8') <= MAX_MARKDOWN_OUTPUT_BYTES) {
    return raw;
  }
  const suffix = '\n\n... (truncated)\n';
  const maxBytes =
    MAX_MARKDOWN_OUTPUT_BYTES - Buffer.byteLength(suffix, 'utf8');
  let acc = '';
  for (const ch of raw) {
    const next = acc + ch;
    if (Buffer.byteLength(next, 'utf8') > maxBytes) break;
    acc = next;
  }
  return `${acc.trimEnd()}${suffix}`;
}

export interface RenderHomeMarkdownInput {
  locale?: string | null;
  observedAt: string;
  stats: RatePlatformStats;
  topDeals?: readonly CrossPlatformDealRadarItem[];
}

export function renderHomeMarkdown(input: RenderHomeMarkdownInput): string {
  const locale = normalizeRateLocale(input.locale);
  const { stats } = input;
  const observedAt = sanitizeMarkdownPlain(input.observedAt, 64);

  const populatedCats = (stats.categoriesWithCounts ?? []).filter(
    (c) => c.productCount > 0
  );
  const topDeals = (input.topDeals ?? []).slice(0, 5);

  const lines: string[] = [
    '# Rate - Verified Price Truth & 6-Axis Review Trust Platform',
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Platform Coverage',
    '',
    `- Tracked Items: ${formatRatingCount(stats.masterProductsCount, locale)}`,
    `- Active Storefront Listings: ${formatRatingCount(stats.listingsCount, locale)}`,
    `- Tracked Merchants: ${formatRatingCount(stats.merchantsCount, locale)}`,
    `- Audited Buyer Reviews: ${formatRatingCount(stats.totalReviewsCount, locale)} (${formatRatingCount(stats.authenticReviewsCount, locale)} authentic)`,
    `- Tracked Retail Platforms: 22`,
    '',
  ];

  if (populatedCats.length > 0) {
    lines.push('## Categories', '');
    for (const cat of populatedCats.slice(0, 38)) {
      const catUrl = safeRateCanonicalUrl(cat.routeHref || `/${cat.slug}`);
      lines.push(
        `- [${escapeMarkdownText(cat.slug, 64)}](${catUrl}): ${formatRatingCount(cat.productCount, locale)} items`
      );
    }
    lines.push('');
  }

  if (topDeals.length > 0) {
    lines.push('## Top Genuine Deals', '');
    for (const deal of topDeals) {
      const title = escapeMarkdownText(
        localizedDealProductName(deal, locale),
        140
      );
      const url = safeRateCanonicalUrl(deal.productHref);
      const priceStr = formatListingPrice(deal.priceCurrent, 'VND', locale, {
        categorySlug: deal.categorySlug,
      });
      const ratingSource = resolveDealRatingSource(deal);
      let scoreSegment = '';
      if (ratingSource !== 'none') {
        const stars = formatDealMarkdownStars(deal, locale);
        if (stars !== 'N/A') {
          const isAutoDeal =
            ratingSource === 'expert' &&
            ownProp(deal, 'expertScoreOrigin') === 'automated_benchmark';
          const scorePrefix =
            ratingSource === 'expert'
              ? isAutoDeal
                ? formatAutomatedBenchmarkScoreLabel(locale)
                : 'Expert'
              : ratingSource === 'buyer'
                ? 'Buyer'
                : 'Marketplace';
          scoreSegment = `, ${scorePrefix}: ${stars}`;
        }
      }
      lines.push(
        `- [${title}](${url}) - ${priceStr} (${escapeMarkdownText(deal.merchantName, 80)}, ${escapeMarkdownText(deal.platform, 32)}${scoreSegment})`
      );
    }
    lines.push('');
  }

  lines.push(
    '## AI Discovery & APIs',
    '',
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Full AI Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
    `- API Catalog (RFC 9727): ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
    `- Rate MCP Server (Streamable HTTP): https://mcp.rate.vn (alias: ${CANONICAL_RATE_ORIGIN}/api/mcp)`,
    `- MCP Server Card: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json (legacy descriptor: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json)`,
    `- Deal Radar: ${CANONICAL_RATE_ORIGIN}/deals`,
    `- Leaderboard: ${CANONICAL_RATE_ORIGIN}/leaderboard`,
    `- Merchants Directory: ${CANONICAL_RATE_ORIGIN}/merchants`,
    `- Verified Businesses Directory: ${CANONICAL_RATE_ORIGIN}/businesses`
  );

  return finalizeMarkdown(lines);
}

export interface RenderDealsMarkdownInput {
  locale?: string | null;
  observedAt?: string;
  radar: CrossPlatformDealRadarResponse;
  userRatingsBySlug?: Readonly<Record<string, number | null | undefined>>;
  limit?: number;
}

function finiteNonNegativeInt(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  const truncated = Math.trunc(raw);
  return Object.is(truncated, -0) ? 0 : truncated;
}

function finiteNumberOrNull(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Object.is(raw, -0) ? 0 : raw;
}

function formatDealVerdictLabel(verdict: unknown): string {
  if (verdict === 'genuine_all_time_low') return 'All-Time Floor';
  if (verdict === 'best_market_deal') return 'Best Market Deal';
  if (verdict === 'inflated_fake_sale') return 'Fake Sale Trap';
  return 'Deal';
}

function resolveDealPriceCurrency(raw: unknown): 'VND' | 'PCT' {
  return raw === 'PCT' ? 'PCT' : 'VND';
}

function formatSafeDealPrice(
  rawPrice: unknown,
  currency: 'VND' | 'PCT',
  locale: SupportedRateLocale,
  categorySlug: string | undefined
): string {
  const price = finiteNumberOrNull(rawPrice);
  if (price === null || price <= 0) return 'N/A';
  return formatListingPrice(price, currency, locale, {
    categorySlug:
      categorySlug && isCanonicalCategorySlug(categorySlug)
        ? categorySlug
        : undefined,
  });
}

function formatSafePercent(
  rawPct: unknown,
  locale: SupportedRateLocale
): string {
  const pct = finiteNumberOrNull(rawPct);
  if (pct === null || pct < 0) return 'N/A';
  const rounded = Math.round(pct * 10) / 10;
  return `${formatPlainPercent(Object.is(rounded, -0) ? 0 : rounded, locale)}%`;
}

export function renderDealsMarkdown(input: RenderDealsMarkdownInput): string {
  const safeInput = isNonBuiltinRecord(input) ? input : null;
  const rawLocale = safeInput ? ownProp(safeInput, 'locale') : null;
  const locale = normalizeRateLocale(
    typeof rawLocale === 'string' ? rawLocale : null
  );
  const rawRadar = safeInput ? ownProp(safeInput, 'radar') : null;
  const radar = isNonBuiltinRecord(rawRadar) ? rawRadar : null;
  const rawObservedAt = safeInput ? ownProp(safeInput, 'observedAt') : null;
  const rawGeneratedAt = radar ? ownProp(radar, 'generatedAt') : null;
  const observedAt =
    sanitizeMarkdownPlain(
      typeof rawObservedAt === 'string' && rawObservedAt.trim().length > 0
        ? rawObservedAt
        : rawGeneratedAt,
      64
    ) || 'N/A';

  const rawLimit = safeInput ? ownProp(safeInput, 'limit') : undefined;
  const boundedLimit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(25, Math.trunc(rawLimit))
      : 15;

  const rawUserRatings = safeInput
    ? ownProp(safeInput, 'userRatingsBySlug')
    : null;
  const userRatingsMap = isNonBuiltinRecord(rawUserRatings)
    ? rawUserRatings
    : null;

  const categoryFilter =
    sanitizeMarkdownPlain(
      radar ? ownProp(radar, 'categoryFilter') : null,
      64
    ) || 'all';
  const platformFilter =
    sanitizeMarkdownPlain(
      radar ? ownProp(radar, 'platformFilter') : null,
      64
    ) || 'all';
  const totalClustersAnalyzed = finiteNonNegativeInt(
    radar ? ownProp(radar, 'totalClustersAnalyzed') : 0
  );
  const totalOffersAnalyzed = finiteNonNegativeInt(
    radar ? ownProp(radar, 'totalOffersAnalyzed') : 0
  );
  const totalMerchantsAnalyzed = finiteNonNegativeInt(
    radar ? ownProp(radar, 'totalMerchantsAnalyzed') : 0
  );
  const genuineDealsAll = safeDenseArray<CrossPlatformDealRadarItem>(
    radar ? ownProp(radar, 'genuineDeals') : null,
    50
  ).filter((entry) => isNonBuiltinRecord(entry));
  const fakeSaleTrapsAll = safeDenseArray<CrossPlatformDealRadarItem>(
    radar ? ownProp(radar, 'fakeSaleTraps') : null,
    50
  ).filter((entry) => isNonBuiltinRecord(entry));
  const priceSpreadLeadersAll = safeDenseArray<CrossPlatformPriceSpreadItem>(
    radar ? ownProp(radar, 'priceSpreadLeaders') : null,
    50
  ).filter((entry) => isNonBuiltinRecord(entry));

  const lines: string[] = [
    '# Rate - Cross-Platform Deal Radar',
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/deals`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Radar Summary',
    '',
    `- Category Filter: ${sanitizeMarkdownCell(categoryFilter, 64)}`,
    `- Platform Filter: ${sanitizeMarkdownCell(platformFilter, 64)}`,
    `- Product Clusters Analyzed: ${formatRatingCount(totalClustersAnalyzed, locale)}`,
    `- Offers Audited: ${formatRatingCount(totalOffersAnalyzed, locale)}`,
    `- Merchants Audited: ${formatRatingCount(totalMerchantsAnalyzed, locale)}`,
    `- Genuine Deals Found: ${genuineDealsAll.length}`,
    `- Fake Sale Traps Flagged: ${fakeSaleTrapsAll.length}`,
    `- Cross-Platform Price Spreads: ${priceSpreadLeadersAll.length}`,
    '',
  ];

  const deals = genuineDealsAll.slice(0, boundedLimit);
  lines.push('## Genuine Deals', '');
  if (deals.length === 0) {
    lines.push('No genuine deals matched the current filters.', '');
  } else {
    const expertStarsByDeal = deals.map((d) =>
      resolveDealRatingSource(d) === 'expert'
        ? formatDealMarkdownStars(d, locale)
        : 'N/A'
    );
    const scoredDeals = deals.filter((_, i) => expertStarsByDeal[i] !== 'N/A');
    const hasAutoDeal = scoredDeals.some(
      (d) => ownProp(d, 'expertScoreOrigin') === 'automated_benchmark'
    );
    const allAutoDeals =
      scoredDeals.length > 0 &&
      scoredDeals.every(
        (d) => ownProp(d, 'expertScoreOrigin') === 'automated_benchmark'
      );
    const autoLabel = formatAutomatedBenchmarkScoreLabel(locale);
    const dealScoreHeader = allAutoDeals
      ? autoLabel
      : hasAutoDeal
        ? 'Expert / Benchmark Rating'
        : 'Expert Rating';
    lines.push(
      `| Product | Verdict | Platform | Seller | Current Price | Market Median | Savings | User Rating | ${dealScoreHeader} |`,
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'
    );
    for (let i = 0; i < deals.length; i += 1) {
      const deal = deals[i]!;
      const rawTitle = localizedDealProductName(deal, locale);
      const title = sanitizeMarkdownCell(
        rawTitle || ownProp(deal, 'productSlug'),
        100
      );
      const rawHref = ownProp(deal, 'productHref');
      const url = safeRateCanonicalUrl(
        typeof rawHref === 'string' ? rawHref : '/'
      );
      const verdict = sanitizeMarkdownCell(
        formatDealVerdictLabel(ownProp(deal, 'verdict')),
        32
      );
      const platform =
        sanitizeMarkdownCell(ownProp(deal, 'platform'), 32) || 'N/A';
      const merchantName =
        sanitizeMarkdownCell(ownProp(deal, 'merchantName'), 60) ||
        'Unknown Seller';
      const isOfficial = ownProp(deal, 'isOfficialMall') === true;
      const seller = `${merchantName}${isOfficial ? ' (Official)' : ''}`;
      const rawCat = ownProp(deal, 'categorySlug');
      const categorySlug = typeof rawCat === 'string' ? rawCat : undefined;
      const currency = resolveDealPriceCurrency(ownProp(deal, 'currency'));
      const price = formatSafeDealPrice(
        ownProp(deal, 'priceCurrent'),
        currency,
        locale,
        categorySlug
      );
      const median = formatSafeDealPrice(
        ownProp(deal, 'marketMedianPrice'),
        currency,
        locale,
        categorySlug
      );
      const savings = formatSafePercent(
        ownProp(deal, 'savingsVsMedianPct'),
        locale
      );
      const rawSlug = ownProp(deal, 'productSlug');
      const rawUserRating =
        typeof rawSlug === 'string' && userRatingsMap
          ? ownProp(userRatingsMap, rawSlug)
          : null;
      const userStars = formatMarkdownStars5(
        finiteNumberOrNull(rawUserRating),
        locale
      );
      const expertStars = expertStarsByDeal[i] ?? 'N/A';
      const isDealAuto =
        ownProp(deal, 'expertScoreOrigin') === 'automated_benchmark';
      const dealScoreCell =
        !allAutoDeals && isDealAuto && expertStars !== 'N/A'
          ? `${expertStars} (${autoLabel})`
          : expertStars;
      lines.push(
        `| [${title || 'Product'}](${url}) | ${verdict} | ${platform} | ${seller} | ${price} | ${median} | ${savings} | ${userStars} | ${dealScoreCell} |`
      );
    }
    lines.push('');
  }

  const traps = fakeSaleTrapsAll.slice(0, Math.min(10, boundedLimit));
  if (traps.length > 0) {
    lines.push('## Fake Sale Traps Flagged', '');
    for (const trap of traps) {
      const rawTitle = localizedDealProductName(trap, locale);
      const title =
        sanitizeMarkdownCell(rawTitle || ownProp(trap, 'productSlug'), 120) ||
        'Product';
      const rawHref = ownProp(trap, 'productHref');
      const url = safeRateCanonicalUrl(
        typeof rawHref === 'string' ? rawHref : '/'
      );
      const rawCat = ownProp(trap, 'categorySlug');
      const categorySlug = typeof rawCat === 'string' ? rawCat : undefined;
      const currency = resolveDealPriceCurrency(ownProp(trap, 'currency'));
      const currentPrice = formatSafeDealPrice(
        ownProp(trap, 'priceCurrent'),
        currency,
        locale,
        categorySlug
      );
      const medianPrice = formatSafeDealPrice(
        ownProp(trap, 'marketMedianPrice'),
        currency,
        locale,
        categorySlug
      );
      const claimedPct = finiteNumberOrNull(
        ownProp(trap, 'claimedDiscountPct')
      );
      const fakeMarkupPct = finiteNumberOrNull(ownProp(trap, 'fakeMarkupPct'));
      const claimedRounded = claimedPct !== null ? Math.round(claimedPct) : 0;
      const fakeMarkupRounded =
        fakeMarkupPct !== null ? Math.round(fakeMarkupPct) : 0;
      const claimedLabel =
        claimedRounded > 0
          ? `claimed ${claimedRounded}% off`
          : 'inflated list price';
      const markupLabel =
        fakeMarkupRounded > 0 ? `, +${fakeMarkupRounded}% above median` : '';
      const platform =
        sanitizeMarkdownCell(ownProp(trap, 'platform'), 32) || 'N/A';
      const merchantName =
        sanitizeMarkdownCell(ownProp(trap, 'merchantName'), 60) ||
        'Unknown Seller';
      lines.push(
        `- [${title}](${url}) on ${platform} (${merchantName}): ${currentPrice} vs market median ${medianPrice} (${claimedLabel}${markupLabel})`
      );
    }
    lines.push('');
  }

  const spreads = priceSpreadLeadersAll.slice(0, Math.min(10, boundedLimit));
  if (spreads.length > 0) {
    lines.push('## Cross-Platform Price Spread Leaders', '');
    lines.push(
      '| Product | Platforms | Cheapest | Priciest | Price Spread |',
      '| --- | --- | --- | --- | --- |'
    );
    for (const spread of spreads) {
      const rawTitle = localizedDealProductName(spread, locale);
      const title =
        sanitizeMarkdownCell(rawTitle || ownProp(spread, 'productSlug'), 100) ||
        'Product';
      const rawHref = ownProp(spread, 'productHref');
      const url = safeRateCanonicalUrl(
        typeof rawHref === 'string' ? rawHref : '/'
      );
      const rawCat = ownProp(spread, 'categorySlug');
      const categorySlug = typeof rawCat === 'string' ? rawCat : undefined;
      const currency = resolveDealPriceCurrency(ownProp(spread, 'currency'));
      const platformCount = finiteNonNegativeInt(
        ownProp(spread, 'platformCount')
      );
      const offerCount = finiteNonNegativeInt(ownProp(spread, 'offerCount'));
      const minPrice = formatSafeDealPrice(
        ownProp(spread, 'minPrice'),
        currency,
        locale,
        categorySlug
      );
      const maxPrice = formatSafeDealPrice(
        ownProp(spread, 'maxPrice'),
        currency,
        locale,
        categorySlug
      );
      const spreadAmount = formatSafeDealPrice(
        ownProp(spread, 'spreadVnd'),
        currency,
        locale,
        categorySlug
      );
      const spreadPct = formatSafePercent(ownProp(spread, 'spreadPct'), locale);
      const cheapestPlatform =
        sanitizeMarkdownCell(ownProp(spread, 'cheapestPlatform'), 32) || 'N/A';
      const cheapestMerchant =
        sanitizeMarkdownCell(ownProp(spread, 'cheapestMerchantName'), 48) ||
        'Seller';
      const priciestPlatform =
        sanitizeMarkdownCell(ownProp(spread, 'priciestPlatform'), 32) || 'N/A';
      const priciestMerchant =
        sanitizeMarkdownCell(ownProp(spread, 'priciestMerchantName'), 48) ||
        'Seller';
      const spreadCell =
        spreadAmount !== 'N/A' && spreadPct !== 'N/A'
          ? `${spreadAmount} (${spreadPct})`
          : spreadPct !== 'N/A'
            ? spreadPct
            : spreadAmount;
      lines.push(
        `| [${title}](${url}) | ${platformCount} (${offerCount} offers) | ${minPrice} (${cheapestPlatform} - ${cheapestMerchant}) | ${maxPrice} (${priciestPlatform} - ${priciestMerchant}) | ${spreadCell} |`
      );
    }
    lines.push('');
  }

  lines.push(
    '## Shopping Agent APIs',
    '',
    `- Deals Radar JSON API: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/deals`,
    `- Multi-Platform Combo Cart JSON API: ${CANONICAL_API_ORIGIN}/v1/combo-cart`,
    `- Multi-Platform Combo Cart Markdown View: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/markdown?path=/combo-cart`,
    `- OpenAPI 3.1 Specification: https://api.rate.vn/v1/openapi.json (alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json)`
  );

  return finalizeMarkdown(lines);
}

export interface RenderComboCartMarkdownInput {
  locale?: string | null;
  observedAt?: string;
  result?: Extract<ComboCartOrchestrationResult, { ok: true }> | null;
}

function formatComboVnd(raw: unknown, locale: SupportedRateLocale): string {
  const val = finiteNumberOrNull(raw);
  if (val === null || val < 0) return 'N/A';
  return formatListingPrice(Math.round(val), 'VND', locale);
}

const HIGH_RISK_BADGE_REASONS: ReadonlySet<string> = new Set([
  'dosafe_risk_too_high',
  'review_risk_too_high',
  'active_fake_discounts_detected',
  'bait_price_pattern_detected',
]);

const CAUTION_BADGE_REASONS: ReadonlySet<string> = new Set([
  'trust_score_below_threshold',
  'invalid_review_score',
]);

function formatComboBadgeLabel(rawBadge: unknown): string {
  if (!isNonBuiltinRecord(rawBadge)) return 'Unverified';
  if (
    ownProp(rawBadge, 'verifiedSafe') === true &&
    ownProp(rawBadge, 'badgeCode') === 'verified_safe'
  ) {
    return 'Verified Safe';
  }
  const failedReasons = safeDenseArray<unknown>(
    ownProp(rawBadge, 'failedReasons'),
    16
  );
  for (const reason of failedReasons) {
    if (typeof reason === 'string' && HIGH_RISK_BADGE_REASONS.has(reason)) {
      return 'High Risk';
    }
  }
  for (const reason of failedReasons) {
    if (typeof reason === 'string' && CAUTION_BADGE_REASONS.has(reason)) {
      return 'Caution';
    }
  }
  return 'Unverified';
}

function formatClampedTrustScore(raw: unknown, fallback = 'N/A'): string {
  const val = finiteNumberOrNull(raw);
  if (val === null) return fallback;
  const clamped = Math.min(100, Math.max(0, Math.round(val)));
  return `${clamped}/100`;
}

function formatClampedTrustThreshold(
  raw: unknown,
  fallback = '80/100'
): string {
  const val = finiteNumberOrNull(raw);
  if (val === null) return fallback;
  const clamped = Math.min(100, Math.max(0, val));
  const normalized = Number(clamped.toFixed(2));
  return `${Object.is(normalized, -0) ? 0 : normalized}/100`;
}

function formatComboDealRadarCell(
  rawRadar: unknown,
  locale: SupportedRateLocale
): string {
  if (!isNonBuiltinRecord(rawRadar)) return 'N/A';
  const verdict = ownProp(rawRadar, 'verdict');
  if (verdict === 'genuine_deal') {
    const savingsPct = finiteNumberOrNull(ownProp(rawRadar, 'savingsPct'));
    if (savingsPct !== null && savingsPct > 0) {
      return `Genuine Deal (-${formatSafePercent(savingsPct, locale)})`;
    }
    return 'Genuine Deal';
  }
  if (verdict === 'fake_sale_trap') {
    const fakeMarkupPct = finiteNumberOrNull(
      ownProp(rawRadar, 'fakeMarkupPct')
    );
    if (fakeMarkupPct !== null && fakeMarkupPct > 0) {
      return `Fake Sale Trap (+${formatSafePercent(fakeMarkupPct, locale)})`;
    }
    return 'Fake Sale Trap';
  }
  if (verdict === 'none') {
    const spreadPct = finiteNumberOrNull(ownProp(rawRadar, 'spreadPct'));
    if (spreadPct !== null && spreadPct > 0) {
      return `Price Spread (+${formatSafePercent(spreadPct, locale)})`;
    }
    return 'None';
  }
  return 'N/A';
}

function appendComboPlanLines(
  lines: string[],
  heading: string,
  rawPlan: unknown,
  locale: SupportedRateLocale
): void {
  lines.push(`## ${heading}`, '');
  if (!isNonBuiltinRecord(rawPlan)) {
    lines.push(
      'No qualifying plan available under the active trust and store constraints.',
      ''
    );
    return;
  }

  const distinctStores = finiteNonNegativeInt(
    ownProp(rawPlan, 'distinctStoreCount')
  );
  const itemsSubtotal = formatComboVnd(
    ownProp(rawPlan, 'itemsSubtotalVnd'),
    locale
  );
  const shipping = formatComboVnd(ownProp(rawPlan, 'shippingVnd'), locale);
  const total = formatComboVnd(ownProp(rawPlan, 'totalVnd'), locale);
  const allOfficial = ownProp(rawPlan, 'allOfficial') === true;
  const avgTrustLabel = formatClampedTrustScore(
    ownProp(rawPlan, 'avgTrustScore')
  );

  lines.push(
    `- Stores Used: ${distinctStores}`,
    `- Items Subtotal: ${itemsSubtotal}`,
    `- Estimated Shipping: ${shipping}`,
    `- Total Estimated Cost: ${total}`,
    `- All Official Mall: ${allOfficial ? 'Yes' : 'No'}`,
    `- Average Merchant Trust: ${avgTrustLabel}`,
    ''
  );

  const storeGroups = safeDenseArray<ComboCartApiStoreGroup>(
    ownProp(rawPlan, 'storeGroups'),
    10
  ).filter((group) => isNonBuiltinRecord(group));
  if (storeGroups.length > 0) {
    lines.push(
      '| Store | Platform | Trust | Badge | Items | Subtotal | Shipping | Store Total |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const group of storeGroups) {
      const merchantName =
        sanitizeMarkdownCell(ownProp(group, 'merchantName'), 60) || 'Store';
      const isOfficial = ownProp(group, 'isOfficial') === true;
      const storeLabel = `${merchantName}${isOfficial ? ' (Official)' : ''}`;
      const platform =
        sanitizeMarkdownCell(ownProp(group, 'platform'), 32) || 'N/A';
      const trustLabel = formatClampedTrustScore(ownProp(group, 'trustScore'));
      const badgeStatus = formatComboBadgeLabel(ownProp(group, 'trustBadge'));
      const itemCount = finiteNonNegativeInt(ownProp(group, 'itemCount'));
      const subtotal = formatComboVnd(
        ownProp(group, 'itemsSubtotalVnd'),
        locale
      );
      const groupShipping = formatComboVnd(
        ownProp(group, 'shippingVnd'),
        locale
      );
      const storeTotal = formatComboVnd(
        ownProp(group, 'storeTotalVnd'),
        locale
      );
      lines.push(
        `| ${storeLabel} | ${platform} | ${trustLabel} | ${badgeStatus} | ${itemCount} | ${subtotal} | ${groupShipping} | ${storeTotal} |`
      );
    }
    lines.push('');
  }

  const allocations = safeDenseArray<ComboCartApiSelectedAllocation>(
    ownProp(rawPlan, 'allocations'),
    10
  ).filter((alloc) => isNonBuiltinRecord(alloc));
  if (allocations.length > 0) {
    lines.push('### Item Allocations', '');
    lines.push(
      '| Item | Store | Platform | Price | Offer Link |',
      '| --- | --- | --- | --- | --- |'
    );
    for (const alloc of allocations) {
      const itemLabel =
        sanitizeMarkdownCell(
          ownProp(alloc, 'display_name') ||
            ownProp(alloc, 'itemName') ||
            ownProp(alloc, 'itemSlug'),
          100
        ) || 'Item';
      const storeLabel =
        sanitizeMarkdownCell(ownProp(alloc, 'merchantName'), 60) || 'Store';
      const platform =
        sanitizeMarkdownCell(ownProp(alloc, 'platform'), 32) || 'N/A';
      const price = formatComboVnd(ownProp(alloc, 'priceVnd'), locale);
      const safeOfferUrl = safeMarkdownHttpsUrl(ownProp(alloc, 'offerUrl'));
      const linkCell = safeOfferUrl ? `[Offer](${safeOfferUrl})` : 'N/A';
      lines.push(
        `| ${itemLabel} | ${storeLabel} | ${platform} | ${price} | ${linkCell} |`
      );
    }
    lines.push('');
  }
}

/**
 * Renders either the Multi-Platform Combo Cart usage guide (when no `result` is
 * provided) or a complete bounded Markdown optimization report for 2 to 5 items.
 */
export function renderComboCartMarkdown(
  input: RenderComboCartMarkdownInput
): string {
  const safeInput = isNonBuiltinRecord(input) ? input : null;
  const rawLocale = safeInput ? ownProp(safeInput, 'locale') : null;
  const locale = normalizeRateLocale(
    typeof rawLocale === 'string' ? rawLocale : null
  );
  const observedAt =
    sanitizeMarkdownPlain(
      safeInput ? ownProp(safeInput, 'observedAt') : null,
      64
    ) || 'N/A';
  const rawResult = safeInput ? ownProp(safeInput, 'result') : null;
  const resultRecord =
    isNonBuiltinRecord(rawResult) && ownProp(rawResult, 'ok') === true
      ? rawResult
      : null;
  const rawData = resultRecord ? ownProp(resultRecord, 'data') : null;
  const data = isNonBuiltinRecord(rawData) ? rawData : null;

  if (!data) {
    return finalizeMarkdown([
      '# Rate - Multi-Platform Combo Cart Optimizer',
      '',
      `Canonical URL: ${CANONICAL_RATE_ORIGIN}/watchlist`,
      `JSON API: ${CANONICAL_API_ORIGIN}/v1/combo-cart`,
      `Locale: ${locale}`,
      `Observed At: ${observedAt}`,
      '',
      '## How AI Shopping Agents Use Combo Cart',
      '',
      'Solve exact single-store (Plan A) and bounded multi-store (Plan B) purchase plans for 2 to 5 products across 22 Vietnamese retailers, automatically filtering out unavailable, bait-priced, and low-trust offers.',
      '',
      '## Query Parameters',
      '',
      '- `items` (required for optimization): 2 to 5 comma-separated canonical product or Item slugs (e.g. `apple-iphone-16-128gb,apple-airpods-pro-2-usb-c`).',
      '- `officialOnly` (optional, `0` or `1`, default `0`): restrict offers strictly to Official Mall / authorized stores.',
      '- `minTrust` (optional, `0` to `100`, default `80`): minimum merchant trust score (fails closed on unknown risk when `minTrust > 0`).',
      '- `maxStores` (optional, `1` to `5`, default `3`): maximum distinct stores allowed in Plan B.',
      '- `shippingVnd` (optional, `0` to `500000`, default `0`): estimated shipping cost in VND per distinct store order.',
      '- `locale` (optional, `vi` or `en`, default `vi`): display language for product titles and pricing.',
      '',
      '## Example Requests',
      '',
      `- Markdown Plan: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/markdown?path=/combo-cart&items=apple-iphone-16-128gb,apple-airpods-pro-2-usb-c&locale=en`,
      `- JSON API: ${CANONICAL_API_ORIGIN}/v1/combo-cart?items=apple-iphone-16-128gb,apple-airpods-pro-2-usb-c&locale=en`,
      `- Deals Radar Markdown: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/markdown?path=/deals&locale=en`,
      `- OpenAPI 3.1 Specification: https://api.rate.vn/v1/openapi.json (alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json)`,
    ]);
  }

  const rawQuery = ownProp(data, 'query');
  const queryRec = isNonBuiltinRecord(rawQuery) ? rawQuery : null;
  const queryItems = safeDenseArray<string>(
    queryRec ? ownProp(queryRec, 'items') : null,
    5
  )
    .map((slug) => sanitizeMarkdownCell(slug, 120))
    .filter(Boolean);
  const officialOnly = queryRec
    ? ownProp(queryRec, 'officialOnly') === true
    : false;
  const minTrust = finiteNumberOrNull(
    queryRec ? ownProp(queryRec, 'minTrust') : null
  );
  const maxStores = finiteNonNegativeInt(
    queryRec ? ownProp(queryRec, 'maxStores') : 3
  );
  const shippingVnd = formatComboVnd(
    queryRec ? ownProp(queryRec, 'shippingVnd') : 0,
    locale
  );

  const singleStoreBest = ownProp(data, 'singleStoreBest');
  const multiStoreOptimal = ownProp(data, 'multiStoreOptimal');
  const savingsVnd = formatComboVnd(
    ownProp(data, 'savingsVsSingleStoreVnd'),
    locale
  );
  const savingsPct = formatSafePercent(
    ownProp(data, 'savingsVsSingleStorePct'),
    locale
  );
  const cheapestSubtotal = formatComboVnd(
    ownProp(data, 'cheapestPerItemSubtotalVnd'),
    locale
  );
  const missingSlugs = safeDenseArray<string>(ownProp(data, 'missingSlugs'), 10)
    .map((s) => sanitizeMarkdownCell(s, 120))
    .filter(Boolean);
  const uncoveredSlugs = safeDenseArray<string>(
    ownProp(data, 'uncoveredSlugs'),
    10
  )
    .map((s) => sanitizeMarkdownCell(s, 120))
    .filter(Boolean);
  const rawDiag = ownProp(data, 'diagnostics');
  const diagRec = isNonBuiltinRecord(rawDiag) ? rawDiag : null;
  const searchComplete = diagRec
    ? ownProp(diagRec, 'searchComplete') === true
    : false;

  const lines: string[] = [
    '# Rate - Multi-Platform Combo Cart Plan',
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/watchlist`,
    `JSON API: ${CANONICAL_API_ORIGIN}/v1/combo-cart`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Query Constraints',
    '',
    `- Requested Slugs (${queryItems.length}): ${queryItems.length > 0 ? queryItems.join(', ') : 'None'}`,
    `- Official Mall Only: ${officialOnly ? 'Yes' : 'No'}`,
    `- Minimum Merchant Trust: ${formatClampedTrustThreshold(minTrust, '80/100')}`,
    `- Max Stores (Plan B): ${maxStores || 3}`,
    `- Shipping Per Store Order: ${shippingVnd}`,
    '',
    '## Optimization Summary',
    '',
    `- Plan A (Single-Store Best): ${isNonBuiltinRecord(singleStoreBest) ? formatComboVnd(ownProp(singleStoreBest, 'totalVnd'), locale) : 'Unavailable'}`,
    `- Plan B (Multi-Store Optimal): ${isNonBuiltinRecord(multiStoreOptimal) ? `${formatComboVnd(ownProp(multiStoreOptimal, 'totalVnd'), locale)} (${finiteNonNegativeInt(ownProp(multiStoreOptimal, 'distinctStoreCount'))} stores)` : 'Unavailable'}`,
    `- Savings vs Single-Store: ${savingsVnd} (${savingsPct})`,
    `- Cheapest Per-Item Subtotal: ${cheapestSubtotal}`,
    `- Search Completeness: ${searchComplete ? 'Exhaustive' : 'Bounded'}`,
  ];

  if (missingSlugs.length > 0) {
    lines.push(`- Missing Slugs: ${missingSlugs.join(', ')}`);
  }
  if (uncoveredSlugs.length > 0) {
    lines.push(`- Uncovered Slugs: ${uncoveredSlugs.join(', ')}`);
  }
  lines.push('');

  const items = safeDenseArray<Record<string, unknown>>(
    ownProp(data, 'items'),
    10
  ).filter((item) => isNonBuiltinRecord(item));
  if (items.length > 0) {
    lines.push('## Items Audited', '');
    lines.push(
      '| Item | Status | Offers | Deal Radar |',
      '| --- | --- | --- | --- |'
    );
    for (const item of items) {
      const label =
        sanitizeMarkdownCell(
          ownProp(item, 'display_name') ||
            ownProp(item, 'name') ||
            ownProp(item, 'requestedSlug'),
          100
        ) || 'Item';
      const rawHref = ownProp(item, 'productHref');
      const itemCell =
        typeof rawHref === 'string' && rawHref.trim().length > 0
          ? `[${label}](${safeRateCanonicalUrl(rawHref)})`
          : label;
      const found = ownProp(item, 'found') === true;
      const retiredVariant = ownProp(item, 'retiredVariant') === true;
      const status = retiredVariant
        ? 'Size Required'
        : !found
          ? 'Missing'
          : 'Resolved';
      const offerCount = finiteNonNegativeInt(ownProp(item, 'offerCount'));
      const radarStatus = formatComboDealRadarCell(
        ownProp(item, 'dealRadar'),
        locale
      );
      lines.push(
        `| ${itemCell} | ${status} | ${offerCount} | ${radarStatus} |`
      );
    }
    lines.push('');
  }

  appendComboPlanLines(
    lines,
    'Plan A - Single-Store Best',
    singleStoreBest,
    locale
  );
  appendComboPlanLines(
    lines,
    'Plan B - Multi-Store Optimal',
    multiStoreOptimal,
    locale
  );

  const badges = safeDenseArray<ComboCartApiMerchantBadge>(
    ownProp(data, 'merchantBadges'),
    10
  ).filter((badge) => isNonBuiltinRecord(badge));
  if (badges.length > 0) {
    lines.push('## Merchant Trust Audits', '');
    lines.push(
      '| Store | Platform | Badge | Audit Scope | Cart Fake Discounts |',
      '| --- | --- | --- | --- | --- |'
    );
    for (const badge of badges) {
      const store =
        sanitizeMarkdownCell(ownProp(badge, 'merchantName'), 60) || 'Store';
      const platform =
        sanitizeMarkdownCell(ownProp(badge, 'platform'), 32) || 'N/A';
      const status = formatComboBadgeLabel(badge);
      const scope =
        ownProp(badge, 'auditScope') === 'merchant_wide'
          ? 'Merchant-Wide'
          : 'Cart-Only (Unverified)';
      const fakeCount = finiteNonNegativeInt(
        ownProp(badge, 'cartFakeDiscountCount')
      );
      lines.push(
        `| ${store} | ${platform} | ${status} | ${scope} | ${fakeCount} |`
      );
    }
    lines.push('');
  }

  return finalizeMarkdown(lines);
}

export interface RenderLeaderboardMarkdownInput {
  locale?: string | null;
  observedAt: string;
  category: string;
  criterion: string;
  items: readonly ScoredLeaderboardItem[];
}

export function renderLeaderboardMarkdown(
  input: RenderLeaderboardMarkdownInput
): string {
  const locale = normalizeRateLocale(input.locale);
  const observedAt = sanitizeMarkdownPlain(input.observedAt, 64);
  const category = sanitizeMarkdownPlain(input.category, 64) || 'smartphones';
  const criterion = sanitizeMarkdownPlain(input.criterion, 64) || 'combined';
  const rows = input.items.slice(0, 20);

  const lines: string[] = [
    `# Rate Leaderboard - ${escapeMarkdownText(category, 64)}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/leaderboard`,
    `Category: ${escapeMarkdownText(category, 64)}`,
    `Criterion: ${escapeMarkdownText(criterion, 64)}`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Top Ranked Items (5-Star Scale)',
    '',
  ];

  if (rows.length === 0) {
    lines.push('No published items ranked in this category yet.', '');
  } else {
    const isRowAuto = (row: ScoredLeaderboardItem) =>
      row.expertScoreOrigin === 'automated_benchmark' ||
      isRecordAutomatedBenchmarkOnly(row.product);
    const scoredRows = rows.filter(
      (r) => typeof r.expertScore10 === 'number' && r.expertScore10 > 0
    );
    const hasAutoRow = scoredRows.some(isRowAuto);
    const allAutoRows = scoredRows.length > 0 && scoredRows.every(isRowAuto);
    const autoLabel = formatAutomatedBenchmarkScoreLabel(locale);
    const scoreHeader = allAutoRows
      ? autoLabel
      : hasAutoRow
        ? 'Expert / Benchmark Rating'
        : 'Expert Rating';
    lines.push(
      `| Rank | Item | User Rating | ${scoreHeader} | Floor Price | Sellers |`,
      '| --- | --- | --- | --- | --- | --- |'
    );
    for (const row of rows) {
      const displayName = escapeMarkdownText(
        formatProductDisplayTitle(row.product, locale, {
          categorySlug: row.categorySlug,
        }),
        110
      );
      const url = safeRateCanonicalUrl(row.productHref);
      const userStars = formatMarkdownStars5(row.userScore5, locale);
      const expertStars = formatExpertMarkdownStars(row.expertScore10, locale);
      const expertCell =
        !allAutoRows && isRowAuto(row) && expertStars !== 'N/A'
          ? `${expertStars} (${autoLabel})`
          : expertStars;
      const currency = resolveListingPriceCurrency({
        master: row.product,
        categorySlug: row.categorySlug,
      });
      const priceText =
        row.minPrice > 0
          ? formatListingPrice(row.minPrice, currency, locale, {
              categorySlug: row.categorySlug,
            })
          : 'N/A';
      lines.push(
        `| ${row.rank} | [${displayName}](${url}) | ${userStars} | ${expertCell} | ${priceText} | ${row.merchantCount} |`
      );
    }
    lines.push('');
  }

  return finalizeMarkdown(lines);
}

export type MarkdownItemSlugMap =
  ReadonlyMap<string, string> | Readonly<Record<string, string>>;

function isSafeMarkdownVariantKey(raw: unknown): string | null {
  const clean = cleanVariantKey(raw);
  if (!clean || isUnsafeCatalogSlugKey(clean)) {
    return null;
  }
  return clean;
}

function readSafeMarkdownItemSlug(rawSlug: unknown): string | null {
  const clean = stripControlAndTrim(rawSlug);
  if (
    !clean ||
    isUnsafeCatalogSlugKey(clean) ||
    !isValidMarkdownSlug(clean, 256)
  ) {
    return null;
  }
  return clean;
}

function readMappedItemSlug(
  rawSlug: unknown,
  itemSlugs?: MarkdownItemSlugMap | null
): string | null {
  const cleanSlug = stripControlAndTrim(rawSlug);
  if (!cleanSlug || isUnsafeCatalogSlugKey(cleanSlug) || !itemSlugs) {
    return null;
  }
  let candidate: unknown;
  if (itemSlugs instanceof Map) {
    candidate = itemSlugs.get(cleanSlug);
    if (candidate === undefined) {
      const lower = cleanSlug.toLowerCase();
      if (lower !== cleanSlug) candidate = itemSlugs.get(lower);
    }
  } else if (isNonBuiltinRecord(itemSlugs)) {
    candidate = ownProp(itemSlugs, cleanSlug);
    if (candidate === undefined) {
      const lower = cleanSlug.toLowerCase();
      if (lower !== cleanSlug) candidate = ownProp(itemSlugs, lower);
    }
  }
  return readSafeMarkdownItemSlug(candidate);
}

export interface RenderCategoryMarkdownInput {
  locale?: string | null;
  observedAt: string;
  categorySlug: CanonicalCategorySlug;
  products: readonly ItemCatalogRow[];
  totalCount?: number;
  itemSlugs?: MarkdownItemSlugMap | null;
}

export function renderCategoryMarkdown(
  input: RenderCategoryMarkdownInput
): string {
  const safeInput = isNonBuiltinRecord(input) ? input : null;
  const rawLocale = safeInput ? ownProp(safeInput, 'locale') : undefined;
  const locale = normalizeRateLocale(
    typeof rawLocale === 'string' ? rawLocale : undefined
  );
  const observedAt = sanitizeMarkdownPlain(
    safeInput ? ownProp(safeInput, 'observedAt') : undefined,
    64
  );
  const rawCategory = safeInput
    ? ownProp(safeInput, 'categorySlug')
    : undefined;
  const category =
    typeof rawCategory === 'string' && isCanonicalCategorySlug(rawCategory)
      ? rawCategory
      : ('smartphones' as CanonicalCategorySlug);
  const rawProducts = safeDenseArray<ItemCatalogRow>(
    safeInput ? ownProp(safeInput, 'products') : undefined,
    100
  );
  const rawItemSlugs = safeInput ? ownProp(safeInput, 'itemSlugs') : undefined;
  const itemSlugsMap =
    rawItemSlugs instanceof Map || isNonBuiltinRecord(rawItemSlugs)
      ? (rawItemSlugs as MarkdownItemSlugMap)
      : null;
  const rawTotalCount = safeInput
    ? ownProp(safeInput, 'totalCount')
    : undefined;
  const safeTotalCount =
    typeof rawTotalCount === 'number' &&
    Number.isFinite(rawTotalCount) &&
    rawTotalCount >= 0
      ? Math.trunc(rawTotalCount)
      : null;

  const dedupedItems: Array<{ product: ItemCatalogRow; targetSlug: string }> =
    [];
  const seenCanonicalTargets = new Set<string>();
  for (const product of rawProducts) {
    if (!isNonBuiltinRecord(product)) continue;
    const catSlug = getMasterProductCategorySlug(product);
    const rawItemSlug = ownProp(product, 'item_slug');
    const rawSlug = ownProp(product, 'slug');
    const rowItemSlug = readSafeMarkdownItemSlug(rawItemSlug);
    const mappedItemSlug =
      rowItemSlug ??
      readMappedItemSlug(
        typeof rawSlug === 'string' ? rawSlug : undefined,
        itemSlugsMap
      );
    const targetSlug =
      mappedItemSlug ?? readSafeMarkdownItemSlug(rawSlug) ?? '';
    const dedupeKey = `${catSlug}/${targetSlug.toLowerCase()}`;
    if (targetSlug && seenCanonicalTargets.has(dedupeKey)) {
      continue;
    }
    if (targetSlug) {
      seenCanonicalTargets.add(dedupeKey);
    }
    dedupedItems.push({ product, targetSlug });
    if (dedupedItems.length >= 20) break;
  }

  const lines: string[] = [
    `# Rate Category - ${escapeMarkdownText(category, 64)}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/${category}`,
    `Category: ${category}`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(safeTotalCount !== null
      ? [`Total Published Items: ${formatRatingCount(safeTotalCount, locale)}`]
      : []),
    '',
    '## Published Items',
    '',
  ];

  if (dedupedItems.length === 0) {
    lines.push('No published items in this category yet.', '');
  } else {
    const scoredCatItems = dedupedItems.filter(
      ({ product }) =>
        formatExpertMarkdownStars(ownProp(product, 'expert_rating'), locale) !==
        'N/A'
    );
    const hasAutoItem = scoredCatItems.some(({ product }) =>
      isRecordAutomatedBenchmarkOnly(product)
    );
    const allAutoItems =
      scoredCatItems.length > 0 &&
      scoredCatItems.every(({ product }) =>
        isRecordAutomatedBenchmarkOnly(product)
      );
    const autoLabel = formatAutomatedBenchmarkScoreLabel(locale);
    const catScoreHeader = allAutoItems
      ? autoLabel
      : hasAutoItem
        ? 'Expert / Benchmark Rating'
        : 'Expert Rating';
    lines.push(
      `| Item | Brand | User Rating | ${catScoreHeader} | Floor Price | Sellers |`,
      '| --- | --- | --- | --- | --- | --- |'
    );
    for (const { product, targetSlug } of dedupedItems) {
      const catSlug = getMasterProductCategorySlug(product);
      let rawTitle = '';
      try {
        rawTitle = formatProductDisplayTitle(product, locale, {
          categorySlug: catSlug,
        });
      } catch {
        const fallbackName = ownProp(product, 'name');
        rawTitle = typeof fallbackName === 'string' ? fallbackName : '';
      }
      const displayName =
        escapeMarkdownText(rawTitle, 110) ||
        escapeMarkdownText(targetSlug, 80) ||
        'Item';
      const url = targetSlug
        ? safeRateCanonicalUrl(`/${catSlug}/${encodeURIComponent(targetSlug)}`)
        : safeRateCanonicalUrl(`/${catSlug}`);
      let userVal = 0;
      try {
        userVal = resolveCompareEffectiveUserRating(product);
      } catch {
        userVal = 0;
      }
      const userStars = formatMarkdownStars5(userVal, locale);
      const expertStars = formatExpertMarkdownStars(
        ownProp(product, 'expert_rating'),
        locale
      );
      const expertCell =
        !allAutoItems &&
        isRecordAutomatedBenchmarkOnly(product) &&
        expertStars !== 'N/A'
          ? `${expertStars} (${autoLabel})`
          : expertStars;
      const currency = resolveListingPriceCurrency({
        master: product,
        categorySlug: catSlug,
      });
      const rawMinPrice = ownProp(product, 'min_price');
      const minPrice =
        typeof rawMinPrice === 'number' || typeof rawMinPrice === 'string'
          ? Number(rawMinPrice)
          : Number.NaN;
      const priceText =
        Number.isFinite(minPrice) && minPrice > 0
          ? formatListingPrice(minPrice, currency, locale, {
              categorySlug: catSlug,
            })
          : 'N/A';
      const rawMerchantCount = ownProp(product, 'merchant_count');
      const merchantCountNum =
        typeof rawMerchantCount === 'number' &&
        Number.isFinite(rawMerchantCount) &&
        rawMerchantCount > 0
          ? Math.trunc(rawMerchantCount)
          : 0;
      lines.push(
        `| [${displayName}](${url}) | ${escapeMarkdownText(ownProp(product, 'brand'), 48) || '-'} | ${userStars} | ${expertCell} | ${priceText} | ${formatRatingCount(merchantCountNum, locale)} |`
      );
    }
    lines.push('');
  }

  return finalizeMarkdown(lines);
}

export interface RenderProductMarkdownInput {
  locale?: string | null;
  observedAt: string;
  canonicalPath?: string;
  product: MasterProduct;
  categorySlug?: CanonicalCategorySlug;
  itemSlug?: string | null;
  variantKey?: string | null;
  offers: readonly MerchantOffer[];
  priceHistory?: MasterProductPriceHistorySummary | null;
  reviewSummary?: ReviewAnalysisSummary | null;
  radarSignal?: RadarSignal | null;
  placeDetail?: PlaceDetail | null;
  itemRelations?: ItemRelationsJsonLdInput;
  chainBranches?: ChainBranchesPayload | null;
  expertCitations?: readonly ExpertCitationItem[] | null;
  originProfile?: ProductOriginProfile | null;
  variants?: ReadonlyArray<{
    slug: string;
    variantKey?: string | null;
    label: string;
    minPrice?: number | null;
  }>;
}

const MARKDOWN_GTIN_TYPE_SET: ReadonlySet<string> = new Set(
  GTIN_IDENTIFIER_TYPES
);

function resolveMarkdownGs1LookupDigits(normalizedGtin: string): string {
  const gtin14 = normalizedGtin.padStart(14, '0');
  if (gtin14.startsWith('000000')) {
    const ean8Form = gtin14.slice(6);
    const expectedCheck = computeGtinCheckDigit(ean8Form.slice(0, -1));
    const actualCheck = ean8Form.charCodeAt(ean8Form.length - 1) - 48;
    if (expectedCheck !== null && expectedCheck === actualCheck) {
      return ean8Form;
    }
  }
  return gtin14.slice(1);
}

function buildProductOriginMarkdownLines(options: {
  readonly originProfile: ProductOriginProfile | null | undefined;
  readonly locale: SupportedRateLocale;
  readonly canonicalUrl: string;
}): string[] {
  const { originProfile, locale, canonicalUrl } = options;
  if (!isNonBuiltinRecord(originProfile)) return [];

  const identifiers = safeDenseArray<ProductIdentifierRecord>(
    ownProp(originProfile, 'identifiers'),
    50
  ).filter((entry): entry is ProductIdentifierRecord =>
    isNonBuiltinRecord(entry)
  );
  const certifications = safeDenseArray<ProductCertificationRecord>(
    ownProp(originProfile, 'certifications'),
    50
  ).filter((entry): entry is ProductCertificationRecord =>
    isNonBuiltinRecord(entry)
  );
  const rawStandalone = ownProp(originProfile, 'originProfile');
  const rawAttestation = ownProp(originProfile, 'attestation');

  const safeProfile: ProductOriginProfile = {
    identifiers,
    certifications,
    originProfile: isNonBuiltinRecord(rawStandalone)
      ? (rawStandalone as unknown as ProductOriginProfile['originProfile'])
      : null,
    attestation: isNonBuiltinRecord(rawAttestation)
      ? (rawAttestation as unknown as ProductOriginProfile['attestation'])
      : null,
    schemaReady: Boolean(ownProp(originProfile, 'schemaReady')),
  };

  const detailLines: string[] = [];

  // Fail-closed: only render Country of Origin when canonically resolved
  // (never emit a manufacturing country on conflicted or unknown origin).
  const canonicalOrigin = resolveCanonicalDisplayOrigin(safeProfile);
  if (canonicalOrigin?.status === 'resolved') {
    const safeCountry = escapeMarkdownText(canonicalOrigin.countryOfOrigin, 64);
    const safeProvenance = sanitizeMarkdownPlain(
      canonicalOrigin.provenance,
      40
    ).replace(/`/g, '');
    if (safeCountry) {
      const provSuffix = safeProvenance
        ? ` (Source: \`${safeProvenance}\`)`
        : '';
      detailLines.push(`- Country of Origin: ${safeCountry}${provSuffix}`);
    }
  }

  const seenGtins = new Set<string>();
  const gtinItems: string[] = [];
  const seenMpns = new Set<string>();
  const mpnItems: string[] = [];

  for (const ident of identifiers) {
    const rawType = ownProp(ident, 'identifierType');
    const rawNorm = ownProp(ident, 'normalizedValue');
    const rawVal = ownProp(ident, 'identifierValue');
    if (typeof rawType !== 'string') continue;

    if (MARKDOWN_GTIN_TYPE_SET.has(rawType)) {
      if (gtinItems.length >= 5) continue;
      const gtinCandidate =
        typeof rawNorm === 'string' && rawNorm.trim()
          ? rawNorm
          : typeof rawVal === 'string'
            ? rawVal
            : '';
      const validated = normalizeGtinQuery(gtinCandidate);
      if (!validated.ok || seenGtins.has(validated.normalized)) continue;
      seenGtins.add(validated.normalized);
      const gs1Code = resolveMarkdownGs1LookupDigits(validated.normalized);
      const gs1 = lookupGs1Prefix(gs1Code);
      const gs1Label = gs1
        ? escapeMarkdownText(
            locale === 'vi' ? gs1.countryNameVi : gs1.countryNameEn,
            64
          )
        : escapeMarkdownText(ownProp(ident, 'gs1PrefixCountry'), 64);
      const gs1Note = gs1Label ? ` (GS1 barcode prefix: ${gs1Label})` : '';
      gtinItems.push(`\`${validated.normalized}\`${gs1Note}`);
    } else if (rawType === 'brand_mpn' || rawType === 'market_code') {
      if (mpnItems.length >= 5) continue;
      const safeVal = sanitizeMarkdownPlain(rawVal, 64).replace(/`/g, '');
      if (
        !safeVal ||
        safeVal.includes('@') ||
        /^(?:imei|imeisv|s\/n|sn|serial)\s*[:#-]/i.test(safeVal)
      ) {
        continue;
      }
      const dedupeKey = safeVal.toLowerCase();
      if (seenMpns.has(dedupeKey)) continue;
      seenMpns.add(dedupeKey);
      mpnItems.push(`\`${safeVal}\``);
    }
  }

  if (gtinItems.length > 0) {
    detailLines.push(`- Validated GTIN / Barcode: ${gtinItems.join(', ')}`);
  }
  if (mpnItems.length > 0) {
    detailLines.push(`- Brand MPN / Market Code: ${mpnItems.join(', ')}`);
  }

  const certLines: string[] = [];
  for (const cert of certifications) {
    if (certLines.length >= 8) break;
    const certType = sanitizeMarkdownPlain(
      ownProp(cert, 'certType'),
      40
    ).replace(/`/g, '');
    const certNumber = sanitizeMarkdownPlain(
      ownProp(cert, 'certNumber'),
      80
    ).replace(/`/g, '');
    const authority = escapeMarkdownText(
      ownProp(cert, 'issuingAuthority'),
      120
    );
    const status = sanitizeMarkdownPlain(
      ownProp(cert, 'verificationStatus'),
      32
    ).replace(/`/g, '');
    if (!certType || !certNumber) continue;
    const lookupUrl = safeMarkdownExternalUrl(
      ownProp(cert, 'officialLookupUrl'),
      { maxLen: 1000 }
    );
    const authorityPart = authority ? ` - ${authority}` : '';
    const statusPart = status ? ` (Status: \`${status}\`)` : '';
    const linkPart = lookupUrl ? ` - [Official Lookup](${lookupUrl})` : '';
    certLines.push(
      `  - \`${certType}\`: \`${certNumber}\`${authorityPart}${statusPart}${linkPart}`
    );
  }
  if (certLines.length > 0) {
    detailLines.push('- Regulatory Certifications:', ...certLines);
  }

  if (isNonBuiltinRecord(rawAttestation)) {
    const uid = normalizeHex32(ownProp(rawAttestation, 'attestationUid'));
    const network = getDosChainNetworkFromChainId(
      ownProp(rawAttestation, 'chainId')
    );
    if (uid && network) {
      const status =
        sanitizeMarkdownPlain(ownProp(rawAttestation, 'status'), 32).replace(
          /`/g,
          ''
        ) || 'active';
      const txHash = normalizeHex32(ownProp(rawAttestation, 'txHash'));
      const evidencePath = buildOriginEvidencePath(uid, network);
      const evidenceUrl = `${CANONICAL_RATE_ORIGIN}${evidencePath}`;
      const explorerUrl = safeMarkdownHttpsUrl(
        buildDosChainAttestationUrl(uid, network)
      );
      const txPart = txHash ? `, tx \`${truncateHexMiddle(txHash)}\`` : '';
      const links: string[] = [`[Canonical Evidence JSON](${evidenceUrl})`];
      if (explorerUrl) {
        links.push(`[DOS Chain Attestation](${explorerUrl})`);
      }
      detailLines.push(
        `- DOS Chain Verification: status \`${status}\` (${network}${txPart}) - ${links.join(' | ')}`
      );
    }
  }

  if (detailLines.length === 0) return [];

  return [
    '## Product Origin & Verification',
    '',
    ...detailLines,
    `- Canonical Citation: ${canonicalUrl}`,
    `- Origin & Barcode Inspector: ${CANONICAL_RATE_ORIGIN}/inspect`,
    '',
  ];
}

export function renderProductMarkdown(
  input: RenderProductMarkdownInput
): string {
  const locale = normalizeRateLocale(input.locale);
  const observedAt = sanitizeMarkdownPlain(input.observedAt, 64);
  const { product } = input;
  const categorySlug =
    input.categorySlug ?? getMasterProductCategorySlug(product);
  const isPlace =
    isPlaceCategorySlug(categorySlug) ||
    ownProp(product, 'entity_type') === 'place';
  const safeItemSlug = readSafeMarkdownItemSlug(input.itemSlug);
  const safeSelectedVariantKey = isSafeMarkdownVariantKey(input.variantKey);
  const denseVariants = safeDenseArray<{
    slug: string;
    variantKey?: string | null;
    label: string;
    minPrice?: number | null;
  }>(input.variants, 100);
  const defaultCanonicalPath = safeItemSlug
    ? resolveCanonicalItemHref({
        slug: product.slug,
        categorySlug,
        itemSlug: safeItemSlug,
        variantKey: safeSelectedVariantKey,
        variantCount:
          denseVariants.length > 0 ? denseVariants.length : undefined,
      })
    : input.categorySlug &&
        typeof product.slug === 'string' &&
        isValidMarkdownSlug(product.slug)
      ? `/${categorySlug}/${encodeURIComponent(product.slug)}`
      : getMasterProductHref(product);
  const canonicalUrl = safeRateCanonicalUrl(
    input.canonicalPath || defaultCanonicalPath
  );
  const displayName = formatProductDisplayTitle(product, locale, {
    categorySlug,
  });
  const currency = resolveListingPriceCurrency({
    master: product,
    categorySlug,
  });

  const denseOffers = safeDenseArray<MerchantOffer>(
    input.offers,
    Number.MAX_SAFE_INTEGER
  );
  const currentOffers = denseOffers.filter(
    (o) => isOfferCurrent(o) && !isOfferNonNew(o)
  );
  const safeOffers = plausibleOffers(currentOffers).filter(
    (o) => Number.isFinite(o.price_current) && o.price_current > 0
  );
  const sortedOffers = [...safeOffers].sort(
    (a, b) => a.price_current - b.price_current
  );

  const userVal = resolveCompareEffectiveUserRating(product);
  const userStars = formatMarkdownStars5(userVal, locale);
  const expertStars = formatExpertMarkdownStars(product.expert_rating, locale);
  const authenticReviews =
    product.authentic_review_count ?? product.total_reviews ?? 0;

  const lines: string[] = [
    `# ${escapeMarkdownText(displayName, 160)}`,
    '',
    `Canonical URL: ${canonicalUrl}`,
    `Category: ${categorySlug}`,
  ];

  if (isPlace) {
    const placeKind = formatPlaceKindLabel(categorySlug, locale);
    const escapedPlaceKind = escapeMarkdownText(placeKind, 64);
    if (escapedPlaceKind) {
      lines.push(`Place Type: ${escapedPlaceKind}`);
    }
  } else {
    const saleState = saleStateOfMaster(
      product,
      listingCountForSaleState(denseOffers.length, currentOffers.length)
    );
    lines.push(
      `Brand: ${escapeMarkdownText(ownProp(product, 'brand'), 64) || 'N/A'}`,
      `Sale State: ${saleState}`
    );
  }

  const denseCitations = safeDenseArray<ExpertCitationItem>(
    input.expertCitations,
    20
  );
  const resolvedScoreOrigin = mergeExpertScoreOrigins(
    denseCitations.length > 0 ? resolveExpertScoreOrigin(denseCitations) : null,
    readExpertScoreOrigin(product)
  );
  const isAutomatedOnlyProduct = resolvedScoreOrigin === 'automated_benchmark';
  const scoreSummaryLine = isAutomatedOnlyProduct
    ? `- ${formatAutomatedBenchmarkScoreLabel(locale)}: ${expertStars}${
        expertStars !== 'N/A'
          ? ` ([${formatAutomatedBenchmarkMethodologyLabel(locale)}](${AUTOMATED_BENCHMARK_METHODOLOGY_URL}))`
          : ''
      }`
    : `- Expert Rating: ${expertStars}`;

  lines.push(
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Ratings (5-Star Scale)',
    '',
    `- Buyer Rating (Bayesian): ${userStars} (${formatRatingCount(authenticReviews, locale)} reviews)`,
    scoreSummaryLine
  );

  for (const cit of denseCitations) {
    if (!isNonBuiltinRecord(cit)) continue;
    const citName =
      escapeMarkdownText(ownProp(cit, 'sourceName'), 80) ||
      escapeMarkdownText(ownProp(cit, 'sourceSlug'), 80);
    if (!citName) continue;
    const rawCitScore5 = ownProp(cit, 'normalizedScore5');
    const citStars =
      typeof rawCitScore5 === 'number'
        ? formatMarkdownStars5(rawCitScore5, locale)
        : formatExpertMarkdownStars(ownProp(cit, 'normalizedScore10'), locale);
    if (citStars === 'N/A') continue;
    const citIsAuto = isAutomatedBenchmarkSource({
      sourceKind: ownProp(cit, 'sourceKind') as string | null | undefined,
      domain: ownProp(cit, 'sourceDomain') as string | null | undefined,
      slug: ownProp(cit, 'sourceSlug') as string | null | undefined,
      sourceUrl: ownProp(cit, 'sourceUrl') as string | null | undefined,
    });
    if (citIsAuto) {
      lines.push(
        `  - ${citName} (${formatAutomatedBenchmarkScoreLabel(locale)}): ${citStars} - [${formatAutomatedBenchmarkMethodologyLabel(locale)}](${AUTOMATED_BENCHMARK_METHODOLOGY_URL})`
      );
    } else {
      const safeCitUrl = safeMarkdownExternalUrl(ownProp(cit, 'sourceUrl'));
      const linkSuffix = safeCitUrl
        ? ` - [${formatExternalCitationLinkLabel(locale)}](${safeCitUrl})`
        : '';
      lines.push(`  - ${citName}: ${citStars}${linkSuffix}`);
    }
  }

  const criteriaObj: unknown = ownProp(product, 'criteria_scores');

  if (
    isAutomatedOnlyProduct &&
    hasSubjectiveAutomatedBenchmarkCriteria(categorySlug)
  ) {
    const criterionMeta = new Map(
      getRatingCriteria(categorySlug).map((c) => [c.key, c.label[locale]])
    );
    const objectiveScores = extractObjectiveAutomatedBenchmarkCriteria5(
      ownProp(product, 'expert_criteria_scores'),
      categorySlug,
      true
    );
    const activeKeys = categoryCriteriaForSlug(categorySlug);
    const notRatedLabel = formatNotRatedYetMarkdownLabel(locale);
    for (const key of activeKeys) {
      const label = escapeMarkdownText(criterionMeta.get(key) ?? key, 48);
      const userVal = readStoredCommunityCriterionScore5(
        criteriaObj,
        categorySlug,
        key,
        1
      );
      if (userVal !== null) {
        lines.push(`- ${label}: ${formatMarkdownStars5(userVal, locale)}`);
        continue;
      }
      const isSubj = isSubjectiveAutomatedBenchmarkCriterion(categorySlug, key);
      if (!isSubj && Object.hasOwn(objectiveScores, key)) {
        lines.push(
          `- ${label}: ${formatMarkdownStars5(objectiveScores[key]!, locale)}`
        );
        continue;
      }
      lines.push(
        `- ${label}: ${isSubj ? notRatedLabel : formatMarkdownStars5(null, locale)}`
      );
    }
  } else if (isNonBuiltinRecord(criteriaObj)) {
    const criterionMeta = new Map(
      getRatingCriteria(categorySlug).map((c) => [c.key, c.label[locale]])
    );
    const activeKeys = categoryCriteriaForSlug(categorySlug);
    for (const key of activeKeys) {
      const rawScore = readStoredCommunityCriterionScore5(
        criteriaObj,
        categorySlug,
        key,
        1
      );
      if (rawScore !== null) {
        const label = criterionMeta.get(key) ?? key;
        lines.push(
          `- ${escapeMarkdownText(label, 48)}: ${formatMarkdownStars5(rawScore, locale)}`
        );
      }
    }
  }
  lines.push('');

  if (isPlace) {
    const placeTruthLines = buildPlaceTruthLines({
      product,
      categorySlug,
      locale,
      canonicalUrl,
      selfSlug:
        safeItemSlug ?? (typeof product.slug === 'string' ? product.slug : ''),
      placeDetail: input.placeDetail,
      itemRelations: input.itemRelations,
    });
    if (placeTruthLines.length > 0) {
      lines.push('## Location & Local Business Truth', '');
      for (const placeLine of placeTruthLines) {
        lines.push(placeLine);
      }
      lines.push('');
    }
  }

  const isChainOrg = categorySlug === 'chains';
  const hasLowestEverPrice =
    input.priceHistory?.lowestEverPrice != null &&
    input.priceHistory.lowestEverPrice > 0;
  const hasActiveRadarVerdict = Boolean(
    input.radarSignal && input.radarSignal.verdict !== 'none'
  );
  const showPriceTruthSection =
    (!isPlace && !isChainOrg) ||
    sortedOffers.length > 0 ||
    hasLowestEverPrice ||
    hasActiveRadarVerdict;

  if (showPriceTruthSection) {
    lines.push('## Price Truth & Verified Offers', '');
    const freshStats = freshMarketStats(
      productMarketStats(product),
      denseOffers
    );
    const floorPrice =
      sortedOffers[0]?.price_current ??
      (freshStats.minPrice > 0 ? freshStats.minPrice : null);
    const ceilingPrice =
      sortedOffers.length > 0
        ? sortedOffers[sortedOffers.length - 1]!.price_current
        : freshStats.maxPrice > 0
          ? freshStats.maxPrice
          : null;

    if (floorPrice !== null) {
      lines.push(
        `- Verified Floor Price: ${formatListingPrice(floorPrice, currency, locale, { categorySlug })}`
      );
    }
    if (ceilingPrice !== null && ceilingPrice !== floorPrice) {
      lines.push(
        `- Verified Max Price: ${formatListingPrice(ceilingPrice, currency, locale, { categorySlug })}`
      );
    }
    if (hasLowestEverPrice && input.priceHistory?.lowestEverPrice != null) {
      const lowStr = formatListingPrice(
        input.priceHistory.lowestEverPrice,
        currency,
        locale,
        { categorySlug }
      );
      const lowDate = input.priceHistory.lowestEverDate
        ? ` on ${sanitizeMarkdownPlain(input.priceHistory.lowestEverDate, 32)}`
        : '';
      lines.push(`- Historical All-Time Low: ${lowStr}${lowDate}`);
    }
    if (hasActiveRadarVerdict && input.radarSignal) {
      lines.push(
        `- Deal Radar Verdict: ${escapeMarkdownText(input.radarSignal.verdict, 48)}`
      );
    }
    lines.push('');

    if (sortedOffers.length > 0) {
      lines.push(
        '| Platform | Seller | Official | Price | Seller Rating |',
        '| --- | --- | --- | --- | --- |'
      );
      for (const offer of sortedOffers.slice(0, 10)) {
        const offerCurrency = resolveListingPriceCurrency({
          master: product,
          categorySlug,
          currency: offer.currency,
        });
        const offerPrice = formatListingPrice(
          offer.price_current,
          offerCurrency,
          locale,
          { categorySlug }
        );
        const sellerName = escapeMarkdownText(
          offer.merchant?.name ?? offer.platform,
          72
        );
        const sellerStars = formatMarkdownStars5(
          offer.merchant?.rating_star ?? offer.rating_star,
          locale
        );
        const officialLabel = offer.merchant?.is_official ? 'Yes' : 'No';
        lines.push(
          `| ${escapeMarkdownText(offer.platform, 32)} | ${sellerName} | ${officialLabel} | ${offerPrice} | ${sellerStars} |`
        );
      }
      lines.push('');
    }
  }

  if (denseVariants.length > 0) {
    lines.push('## Variants', '');
    const variantCount = denseVariants.length;
    for (const v of denseVariants.slice(0, 10)) {
      if (!isNonBuiltinRecord(v)) continue;
      const vSlug = ownProp(v, 'slug');
      const vLabel = ownProp(v, 'label');
      if (typeof vSlug !== 'string' || !isValidMarkdownSlug(vSlug, 120)) {
        continue;
      }
      const safeVKey = isSafeMarkdownVariantKey(
        ownProp(v, 'variantKey') as string | null | undefined
      );
      const variantPath =
        safeItemSlug && safeVKey
          ? resolveCanonicalItemHref({
              slug: vSlug,
              categorySlug,
              itemSlug: safeItemSlug,
              variantKey: safeVKey,
              variantCount,
            })
          : safeItemSlug && variantCount === 1
            ? `/${categorySlug}/${encodeURIComponent(safeItemSlug)}`
            : `/${categorySlug}/${encodeURIComponent(vSlug)}`;
      const vUrl = safeRateCanonicalUrl(variantPath);
      const rawVMinPrice = ownProp(v, 'minPrice');
      const vPrice =
        typeof rawVMinPrice === 'number' &&
        Number.isFinite(rawVMinPrice) &&
        rawVMinPrice > 0
          ? ` - ${formatListingPrice(rawVMinPrice, currency, locale, { categorySlug })}`
          : '';
      lines.push(`- [${escapeMarkdownText(vLabel, 64)}](${vUrl})${vPrice}`);
    }
    lines.push('');
  }

  const keySpecs: unknown = ownProp(product, 'key_specs');
  if (isNonBuiltinRecord(keySpecs)) {
    const entries: Array<[string, string | number | boolean]> = [];
    let specKeys: string[] = [];
    try {
      specKeys = Object.keys(keySpecs);
    } catch {
      specKeys = [];
    }
    for (const k of specKeys) {
      if (entries.length >= 12) break;
      const val = ownProp(keySpecs, k);
      if (
        (typeof val === 'string' && val.trim().length > 0) ||
        (typeof val === 'number' && Number.isFinite(val)) ||
        typeof val === 'boolean'
      ) {
        entries.push([k, val]);
      }
    }
    if (entries.length > 0) {
      lines.push('## Key Specifications', '');
      for (const [k, v] of entries) {
        lines.push(
          `- \`${escapeMarkdownText(k, 48)}\`: ${escapeMarkdownText(v, 140)}`
        );
      }
      lines.push('');
    }
  }

  const summary = input.reviewSummary;
  if (summary && summary.total_analyzed > 0) {
    lines.push('## 6-Axis Review Trust Summary', '');
    lines.push(
      `- Analyzed Reviews: ${formatRatingCount(summary.total_analyzed, locale)} (Authentic: ${Math.round(summary.authentic_pct)}%, Suspicious: ${Math.round(summary.suspicious_pct)}%, Filtered Fake: ${Math.round(summary.fake_pct)}%)`
    );
    if (summary.ai_summary) {
      lines.push(`- Summary: ${escapeMarkdownText(summary.ai_summary, 400)}`);
    }
    for (const pro of safeDenseArray<unknown>(summary.pros, 3)) {
      lines.push(`- Pro: ${escapeMarkdownText(pro, 160)}`);
    }
    for (const con of safeDenseArray<unknown>(summary.cons, 3)) {
      lines.push(`- Con: ${escapeMarkdownText(con, 160)}`);
    }
    lines.push('');
  }

  const isChainOrBankCategory =
    categorySlug === 'chains' || categorySlug === 'banks';
  const rawChainBranches =
    isChainOrBankCategory && isNonBuiltinRecord(input.chainBranches)
      ? input.chainBranches
      : null;
  if (rawChainBranches) {
    const chainSlugForBranches =
      safeItemSlug ??
      (typeof product.slug === 'string' && isValidMarkdownSlug(product.slug)
        ? product.slug
        : '');
    const branchLines = buildChainBranchesSummaryLines(
      rawChainBranches,
      locale,
      chainSlugForBranches
    );
    if (branchLines.length > 0) {
      lines.push(...branchLines);
    }
  }

  const originLines = buildProductOriginMarkdownLines({
    originProfile: input.originProfile,
    locale,
    canonicalUrl,
  });
  if (originLines.length > 0) {
    lines.push(...originLines);
  }

  return finalizeMarkdown(lines);
}

export type UnrankedLeaderboardItem = Omit<ScoredLeaderboardItem, 'rank'>;

export interface RenderVersusMarkdownInput {
  locale?: string | null;
  observedAt: string;
  canonicalPath: string;
  categorySlug: CanonicalCategorySlug;
  productA: MasterProduct;
  productB: MasterProduct;
  scoreA: UnrankedLeaderboardItem;
  scoreB: UnrankedLeaderboardItem;
}

export function renderVersusMarkdown(input: RenderVersusMarkdownInput): string {
  const locale = normalizeRateLocale(input.locale);
  const observedAt = sanitizeMarkdownPlain(input.observedAt, 64);
  const { categorySlug, productA, productB, scoreA, scoreB } = input;
  const nameA = formatProductDisplayTitle(productA, locale, { categorySlug });
  const nameB = formatProductDisplayTitle(productB, locale, { categorySlug });
  const escapedA = escapeMarkdownText(nameA, 100);
  const escapedB = escapeMarkdownText(nameB, 100);
  const canonicalUrl = safeRateCanonicalUrl(input.canonicalPath);

  const curA = resolveListingPriceCurrency({ master: productA, categorySlug });
  const curB = resolveListingPriceCurrency({ master: productB, categorySlug });
  const priceA =
    scoreA.minPrice > 0
      ? formatListingPrice(scoreA.minPrice, curA, locale, { categorySlug })
      : 'N/A';
  const priceB =
    scoreB.minPrice > 0
      ? formatListingPrice(scoreB.minPrice, curB, locale, { categorySlug })
      : 'N/A';

  const expertStarsA = formatExpertMarkdownStars(scoreA.expertScore10, locale);
  const expertStarsB = formatExpertMarkdownStars(scoreB.expertScore10, locale);
  const hasExpertA = expertStarsA !== 'N/A';
  const hasExpertB = expertStarsB !== 'N/A';
  const isAutoA =
    scoreA.expertScoreOrigin === 'automated_benchmark' ||
    isRecordAutomatedBenchmarkOnly(productA);
  const isAutoB =
    scoreB.expertScoreOrigin === 'automated_benchmark' ||
    isRecordAutomatedBenchmarkOnly(productB);
  const allVersusAuto =
    (hasExpertA || hasExpertB) &&
    (!hasExpertA || isAutoA) &&
    (!hasExpertB || isAutoB) &&
    (isAutoA || isAutoB);
  const hasVersusAuto = (hasExpertA && isAutoA) || (hasExpertB && isAutoB);
  const autoLabel = formatAutomatedBenchmarkScoreLabel(locale);
  const versusScoreRowLabel = allVersusAuto
    ? autoLabel
    : hasVersusAuto
      ? 'Expert / Benchmark Rating'
      : 'Expert Rating';
  const versusScoreCellA =
    !allVersusAuto && isAutoA && hasExpertA
      ? `${expertStarsA} (${autoLabel})`
      : expertStarsA;
  const versusScoreCellB =
    !allVersusAuto && isAutoB && hasExpertB
      ? `${expertStarsB} (${autoLabel})`
      : expertStarsB;

  const lines: string[] = [
    `# ${escapedA} vs ${escapedB}`,
    '',
    `Canonical URL: ${canonicalUrl}`,
    `Category: ${categorySlug}`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Head-to-Head Comparison (5-Star Scale)',
    '',
    `| Metric | ${escapedA} | ${escapedB} |`,
    '| --- | --- | --- |',
    `| Buyer Rating | ${formatMarkdownStars5(scoreA.userScore5, locale)} | ${formatMarkdownStars5(scoreB.userScore5, locale)} |`,
    `| ${versusScoreRowLabel} | ${versusScoreCellA} | ${versusScoreCellB} |`,
    `| Combined Score | ${formatMarkdownStars5(scoreA.combinedScore5, locale)} | ${formatMarkdownStars5(scoreB.combinedScore5, locale)} |`,
    `| Verified Floor Price | ${priceA} | ${priceB} |`,
    `| Verified Sellers | ${scoreA.merchantCount} | ${scoreB.merchantCount} |`,
    `| Authentic Reviews | ${formatRatingCount(scoreA.authenticReviewCount, locale)} | ${formatRatingCount(scoreB.authenticReviewCount, locale)} |`,
  ];

  const criteriaMeta = new Map(
    getRatingCriteria(categorySlug).map((c) => [c.key, c.label[locale]])
  );
  const showSubjectiveNotRatedRows =
    (isAutoA || isAutoB) &&
    hasSubjectiveAutomatedBenchmarkCriteria(categorySlug);
  const criteriaObjA: unknown = ownProp(productA, 'criteria_scores');
  const criteriaObjB: unknown = ownProp(productB, 'criteria_scores');
  const notRatedLabel = formatNotRatedYetMarkdownLabel(locale);
  for (const key of categoryCriteriaForSlug(categorySlug)) {
    const isSubj = isSubjectiveAutomatedBenchmarkCriterion(categorySlug, key);
    const rawValA = scoreA.categoryCriteria[key] ?? null;
    const rawValB = scoreB.categoryCriteria[key] ?? null;
    const valA =
      isAutoA && isSubj
        ? (readStoredCommunityCriterionScore5(
            criteriaObjA,
            categorySlug,
            key,
            1
          ) ??
          (scoreA.expertScoreOrigin === 'automated_benchmark' ? rawValA : null))
        : rawValA;
    const valB =
      isAutoB && isSubj
        ? (readStoredCommunityCriterionScore5(
            criteriaObjB,
            categorySlug,
            key,
            1
          ) ??
          (scoreB.expertScoreOrigin === 'automated_benchmark' ? rawValB : null))
        : rawValB;
    if (
      valA !== null ||
      valB !== null ||
      (showSubjectiveNotRatedRows && isSubj)
    ) {
      const label = escapeMarkdownText(criteriaMeta.get(key) ?? key, 48);
      const cellA =
        valA !== null
          ? formatMarkdownStars5(valA, locale)
          : isAutoA && isSubj
            ? notRatedLabel
            : formatMarkdownStars5(null, locale);
      const cellB =
        valB !== null
          ? formatMarkdownStars5(valB, locale)
          : isAutoB && isSubj
            ? notRatedLabel
            : formatMarkdownStars5(null, locale);
      lines.push(`| ${label} | ${cellA} | ${cellB} |`);
    }
  }

  lines.push(
    '',
    '## Canonical Product Links',
    '',
    `- [${escapedA}](${safeRateCanonicalUrl(scoreA.productHref || getMasterProductHref(productA))})`,
    `- [${escapedB}](${safeRateCanonicalUrl(scoreB.productHref || getMasterProductHref(productB))})`,
    ''
  );

  return finalizeMarkdown(lines);
}

export interface RenderMerchantMarkdownInput {
  locale?: string | null;
  observedAt: string;
  canonicalPath?: string;
  profile: MerchantProfileDetail;
  itemSlugs?: MarkdownItemSlugMap | null;
}

export function renderMerchantMarkdown(
  input: RenderMerchantMarkdownInput
): string {
  const locale = normalizeRateLocale(input.locale);
  const observedAt = sanitizeMarkdownPlain(input.observedAt, 64);
  const { profile } = input;
  const canonicalMerchantId = stripControlAndTrim(profile.id || profile.slug);
  const canonicalUrl = safeRateCanonicalUrl(
    input.canonicalPath ||
      (canonicalMerchantId
        ? `/merchants/${encodeURIComponent(canonicalMerchantId)}`
        : '/merchants')
  );

  const dosafeKnown = knownDosafeRiskScore(profile);
  const pricingRisk = resolveMerchantPricingRisk(profile);
  const pricingRiskReason = formatMerchantPricingRiskSummaryText(
    pricingRisk,
    locale
  );
  const reviewRisk = reviewRiskScoreOrNull(profile);

  const lines: string[] = [
    `# ${escapeMarkdownText(profile.name, 140)}`,
    '',
    `Canonical URL: ${canonicalUrl}`,
    `Platform: ${escapeMarkdownText(profile.platform, 32)}`,
    `Official Mall: ${profile.is_official ? 'Yes' : 'No'}`,
    `Location: ${escapeMarkdownText(profile.location, 80) || 'Vietnam'}`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Trust & Risk Breakdown',
    '',
    `- Store Rating: ${formatMarkdownStars5(profile.rating_star, locale)}`,
    `- Followers: ${formatRatingCount(profile.follower_count ?? 0, locale)}`,
    `- DOSafe Scam Risk: ${dosafeKnown !== null ? `${Math.round(dosafeKnown)}/100` : 'Unknown'}`,
    `- Rate Pricing Risk: ${
      pricingRisk !== null
        ? pricingRiskReason
          ? `${Math.round(pricingRisk.score)}/100 (${escapeMarkdownText(pricingRiskReason, 160)})`
          : `${Math.round(pricingRisk.score)}/100`
        : 'Unknown'
    }`,
    `- AI Review Risk: ${reviewRisk !== null ? `${Math.round(reviewRisk)}/100` : 'Unanalyzed'}`,
    `- Combined Trust Score: ${profile.trust_score !== null && Number.isFinite(profile.trust_score) ? `${Math.round(profile.trust_score)}/100` : 'Unknown'}`,
    '',
  ];

  const listings = (profile.listings ?? []).slice(0, 15);
  lines.push('## Active Listings', '');
  if (listings.length === 0) {
    lines.push('No active listings recorded for this merchant.', '');
  } else {
    lines.push(
      '| Product | Price | Verdict | Seller Rating |',
      '| --- | --- | --- | --- |'
    );
    for (const listing of listings) {
      const mp = listing.master_product;
      const catSlug = mp?.category_slug || undefined;
      const title = escapeMarkdownText(
        mp
          ? mp.display_names?.[locale] ||
              formatProductDisplayTitle(
                { name: mp.name, brand: mp.brand },
                locale,
                { categorySlug: mp.category_slug }
              )
          : listing.title,
        100
      );
      const mappedItemSlug =
        mp && mp.slug ? readMappedItemSlug(mp.slug, input.itemSlugs) : null;
      const fallbackMpSlug = mp?.slug
        ? readSafeMarkdownItemSlug(mp.slug)
        : null;
      const targetSlug = mappedItemSlug ?? fallbackMpSlug;
      const href =
        mp && mp.category_slug && targetSlug
          ? safeRateCanonicalUrl(
              resolveCanonicalItemHref({
                slug: targetSlug,
                categorySlug: mp.category_slug,
                itemSlug: mappedItemSlug,
              })
            )
          : null;
      const cellTitle = href ? `[${title}](${href})` : title;
      const priceText =
        listing.price_current > 0
          ? formatListingPrice(
              listing.price_current,
              listing.currency ?? 'VND',
              locale,
              { categorySlug: catSlug }
            )
          : 'N/A';
      const verdict = escapeMarkdownText(
        listing.discount_analysis?.verdict ?? 'unverified',
        40
      );
      const ratingText = formatMarkdownStars5(listing.rating_star, locale);
      lines.push(
        `| ${cellTitle} | ${priceText} | ${verdict} | ${ratingText} |`
      );
    }
    lines.push('');
  }

  return finalizeMarkdown(lines);
}

export interface RenderMerchantsDirectoryMarkdownInput {
  locale?: string | null;
  observedAt: string;
  merchants: readonly MerchantSummary[];
}

export function renderMerchantsDirectoryMarkdown(
  input: RenderMerchantsDirectoryMarkdownInput
): string {
  const locale = normalizeRateLocale(input.locale);
  const observedAt = sanitizeMarkdownPlain(input.observedAt, 64);
  const rows = input.merchants.slice(0, 25);

  const lines: string[] = [
    '# Rate - Verified Merchants Directory',
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/merchants`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Tracked Merchants',
    '',
  ];

  if (rows.length === 0) {
    lines.push('No merchants found.', '');
  } else {
    lines.push(
      '| Merchant | Platform | Official | Store Rating | Trust Score |',
      '| --- | --- | --- | --- | --- |'
    );
    for (const m of rows) {
      const name = escapeMarkdownText(m.name, 80);
      const idOrSlug = encodeURIComponent(m.id || m.slug || '');
      const url = safeRateCanonicalUrl(`/merchants/${idOrSlug}`);
      const stars = formatMarkdownStars5(m.rating_star, locale);
      const trust =
        m.trust_score !== null && Number.isFinite(m.trust_score)
          ? `${Math.round(m.trust_score)}/100`
          : 'Unknown';
      lines.push(
        `| [${name}](${url}) | ${escapeMarkdownText(m.platform, 32)} | ${m.is_official ? 'Yes' : 'No'} | ${stars} | ${trust} |`
      );
    }
    lines.push('');
  }

  return finalizeMarkdown(lines);
}

export interface RenderDevelopersMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  title: string;
  subtitle: string;
}

export function renderDevelopersMarkdown(
  options: RenderDevelopersMarkdownInput
): string {
  const locale = normalizeRateLocale(options.locale);
  const observedAt = sanitizeMarkdownPlain(options.observedAt, 64);
  const title = escapeMarkdownText(options.title, 200) || 'Rate Developers';
  const subtitle = escapeMarkdownText(options.subtitle, 600);

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/developers`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(subtitle ? ['', subtitle] : []),
    '',
    '## Public APIs & AI Discovery (Rate API & Rate MCP Server)',
    '',
    `- Rate API (REST v1 Base): ${CANONICAL_RATE_ORIGIN}/api/v1/rate`,
    `- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json)`,
    `- API Catalog (RFC 9727): ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
    `- Rate MCP Server (Streamable HTTP): https://mcp.rate.vn (alias: ${CANONICAL_RATE_ORIGIN}/api/mcp)`,
    `- MCP Server Card: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json (legacy descriptor: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json)`,
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Full AI Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
    '',
    '## Content Negotiation & Localization',
    '',
    '- HTTP Content Negotiation (`Accept: text/markdown`): Negotiable public routes (`/`, `/categories`, `/chains`, `/chains/{slug}`, `/businesses`, `/businesses/{slug}`, `/deals`, `/inspect`, `/leaderboard`, `/merchants`, `/merchants/{slug}`, `/methodology`, `/requests`, `/reviewers/{slug}`, `/compare`, `/compare/{versus}`, `/developers`, `/mcp` (`Accept` header only), `/faq`, `/about-us`, `/privacy-policy`, `/terms`, `/contact-us`, `/{category}`, `/{category}/{slug}`) serve `text/markdown; charset=utf-8` with `Vary: Accept, Accept-Language`, `Content-Signal`, `X-Markdown-Tokens`, and canonical `Link` headers (direct `/api/v1/rate/markdown` requests retain `X-Robots-Tag: noindex`). Nonexistent paths requested with `Accept: text/markdown` return HTTP 404 `text/markdown; charset=utf-8` with discovery links.',
    `- Direct Markdown Endpoint: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/markdown?path={route}&locale=vi|en`,
    '- Supported Locales: `?locale=vi|en` (`vi` default, `en`).',
    '',
    '## 5-Star Rating Policy',
    '',
    '- All user-facing ratings (buyer, expert, criteria, and combined scores) are strictly normalized and displayed on the 5-star scale (`★ X.X/5`).',
    '',
  ];

  return finalizeMarkdown(lines);
}

export interface RenderCompareHubMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  title: string;
  subtitle: string;
}

export function renderCompareHubMarkdown(
  options: RenderCompareHubMarkdownInput
): string {
  const locale = normalizeRateLocale(options.locale);
  const observedAt = sanitizeMarkdownPlain(options.observedAt, 64);
  const title =
    escapeMarkdownText(options.title, 200) ||
    'Rate Product & Service Comparison Hub';
  const subtitle = escapeMarkdownText(options.subtitle, 600);

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/compare`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(subtitle ? ['', subtitle] : []),
    '',
    '## Programmatic Comparison for AI Agents',
    '',
    `- Side-by-Side REST Compare Endpoint (2 to 4 same-category slugs): ${CANONICAL_RATE_ORIGIN}/api/v1/rate/compare?slugs=<slug1>,<slug2>`,
    `- Head-to-Head REST Versus Endpoint (1v1 verdict & category criteria): ${CANONICAL_RATE_ORIGIN}/api/v1/rate/versus?a=<slug1>&b=<slug2>`,
    `- Canonical 1v1 Versus Pages (HTML & Accept: text/markdown): ${CANONICAL_RATE_ORIGIN}/compare/{slug-a}-vs-{slug-b}`,
    `- MCP Tool (\`compare_devices_by_use_case\`): POST https://mcp.rate.vn (alias: ${CANONICAL_RATE_ORIGIN}/api/mcp)`,
    `- MCP Server Card: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json (legacy descriptor: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json)`,
    `- Direct Markdown Endpoint: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/markdown?path=/compare&locale=${locale}`,
    '',
    '## Comparison Integrity & 5-Star Rating Policy',
    '',
    '- Enforces the Same-Category Comparison Lock across all 38 canonical categories using standardized category-scoped specification groups and verified multi-store floor prices.',
    '- Head-to-head versus comparisons support optional persona presets and custom criteria weights while preserving transparent buyer and expert ratings.',
    '- All user-facing ratings (buyer, expert, criteria, and combined scores) are strictly normalized and displayed on the 5-star scale (`1-5` stars, formatted as `★ X.X/5`).',
    '',
    '## AI Discovery & APIs',
    '',
    `- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json)`,
    `- API Catalog (RFC 9727): ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Full AI Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
    `- [Developers & REST API v1](${CANONICAL_RATE_ORIGIN}/developers)`,
    `- [Category Leaderboard](${CANONICAL_RATE_ORIGIN}/leaderboard)`,
    `- [Cross-Platform Deal Radar](${CANONICAL_RATE_ORIGIN}/deals)`,
    '',
  ];

  return finalizeMarkdown(lines);
}

export interface RenderInspectMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  title: string;
  subtitle: string;
}

export function renderInspectMarkdown(
  options: RenderInspectMarkdownInput
): string {
  const locale = normalizeRateLocale(options.locale);
  const observedAt = sanitizeMarkdownPlain(options.observedAt, 64);
  const title =
    escapeMarkdownText(options.title, 200) ||
    'Rate URL & Fake-Discount Inspector';
  const subtitle = escapeMarkdownText(options.subtitle, 600);

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/inspect`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(subtitle ? ['', subtitle] : []),
    '',
    '## Programmatic URL & Origin Inspection for AI Agents',
    '',
    `- REST URL Audit Endpoint: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/inspect?url=<encoded_listing_url>`,
    `- REST Barcode / GTIN Origin Lookup: ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin>`,
    `- REST DOS Chain Origin Evidence: ${CANONICAL_API_ORIGIN}/v1/origin-evidence/<uid>.json`,
    `- Canonical MCP Endpoint (\`audit_listing_url\`, \`verify_product_origin\`): POST https://mcp.rate.vn (alias: ${CANONICAL_RATE_ORIGIN}/api/mcp)`,
    `- MCP Server Card: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json (legacy descriptor: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json)`,
    `- Direct Markdown Endpoint: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/markdown?path=/inspect&locale=${locale}`,
    '',
    '## Barcode, QR & Product Origin Verification (Zero-PII)',
    '',
    `- Verify retail GTIN/EAN/UPC barcodes (8, 12, 13, or 14 digits), GS1 Digital Link QR codes, public brand MPNs, Rate product slugs, Vietnam Decree 43/2017 & 111/2021 regulatory permits, and immutable DOS Chain attestations via \`/inspect\`, \`GET ${CANONICAL_API_ORIGIN}/v1/origin-lookup?code=<gtin>\`, or MCP \`verify_product_origin\`.`,
    '- Strict Zero-PII privacy: personal 15-digit IMEIs, 16-digit IMEISVs, and private serial numbers are never accepted by Rate server endpoints or MCP tools.',
    '- GS1 barcode prefix indicates barcode registration country only and is kept strictly separate from verified physical manufacturing Country of Origin.',
    '',
    '## Price Truth, Fake-Discount & 5-Star Rating Policy',
    '',
    '- Audits listing URLs across 22 supported Vietnamese marketplaces and retail chains by comparing live selling prices against recorded historical medians and all-time lows rather than seller-declared strikethrough prices.',
    '- Flags inflated original list prices, accessory bait listings, DOSafe seller scam risk, and 6-axis Review Trust Model v2 noise filtering.',
    '- All user-facing ratings (buyer, expert, criteria, and combined scores) are strictly normalized and displayed on the 5-star scale (`1-5` stars, formatted as `★ X.X/5`).',
    '',
    '## AI Discovery & APIs',
    '',
    `- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json)`,
    `- API Catalog (RFC 9727): ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Full AI Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
    `- [MCP Hub](${CANONICAL_RATE_ORIGIN}/mcp)`,
    `- [Developers & REST API v1](${CANONICAL_RATE_ORIGIN}/developers)`,
    `- [Cross-Platform Deal Radar](${CANONICAL_RATE_ORIGIN}/deals)`,
    '',
  ];

  return finalizeMarkdown(lines);
}

export interface RenderFaqMarkdownItem {
  question: string;
  answer: string;
}

export interface RenderFaqMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  title: string;
  subtitle: string;
  items: readonly RenderFaqMarkdownItem[];
}

export function renderFaqMarkdown(options: RenderFaqMarkdownInput): string {
  const locale = normalizeRateLocale(options.locale);
  const observedAt = sanitizeMarkdownPlain(options.observedAt, 64);
  const title = escapeMarkdownText(options.title, 200) || 'Rate FAQ';
  const subtitle = escapeMarkdownText(options.subtitle, 600);

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/faq`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(subtitle ? ['', subtitle] : []),
    '',
  ];

  options.items.forEach((item, idx) => {
    const question = escapeMarkdownText(item.question, 300);
    const answer = escapeMarkdownText(item.answer, 1500);
    if (!question && !answer) return;
    lines.push(`## Q${idx + 1}: ${question}`, '', answer, '');
  });

  lines.push(
    '## Related Links',
    '',
    `- [About Rate](${CANONICAL_RATE_ORIGIN}/about-us)`,
    `- [Developers & REST API v1](${CANONICAL_RATE_ORIGIN}/developers)`,
    `- [Rate Home](${CANONICAL_RATE_ORIGIN}/)`,
    ''
  );

  return finalizeMarkdown(lines);
}

export interface RenderAboutMarkdownBullet {
  title: string;
  desc: string;
}

export interface RenderAboutMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  title: string;
  subtitle: string;
  bullets: readonly RenderAboutMarkdownBullet[];
}

export function renderAboutMarkdown(options: RenderAboutMarkdownInput): string {
  const locale = normalizeRateLocale(options.locale);
  const observedAt = sanitizeMarkdownPlain(options.observedAt, 64);
  const title = escapeMarkdownText(options.title, 200) || 'About Rate';
  const subtitle = escapeMarkdownText(options.subtitle, 800);

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/about-us`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Mission & Overview',
    '',
    ...(subtitle ? [subtitle, ''] : []),
  ];

  if (options.bullets.length > 0) {
    lines.push('## Methodology & Open-Core Principles', '');
    for (const bullet of options.bullets) {
      const bulletTitle = escapeMarkdownText(
        bullet.title.replace(/:+$/, ''),
        200
      );
      const bulletDesc = escapeMarkdownText(bullet.desc, 1500);
      if (!bulletTitle && !bulletDesc) continue;
      lines.push(`### ${bulletTitle}`, '', bulletDesc, '');
    }
  }

  lines.push(
    '## Related Links',
    '',
    `- [Scoring Methodology](${CANONICAL_RATE_ORIGIN}/methodology)`,
    `- [FAQ](${CANONICAL_RATE_ORIGIN}/faq)`,
    `- [Developers & REST API v1](${CANONICAL_RATE_ORIGIN}/developers)`,
    `- [Verified Merchants Directory](${CANONICAL_RATE_ORIGIN}/merchants)`,
    ''
  );

  return finalizeMarkdown(lines);
}

export interface RenderMethodologyMarkdownTier {
  title: string;
  desc: string;
}

export interface RenderMethodologyMarkdownBenchmark {
  slug: string;
  title: string;
  inputsLabel?: string;
  inputs: string;
}

export interface RenderMethodologyMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  title: string;
  subtitle: string;
  tiersTitle?: string;
  tiers: readonly RenderMethodologyMarkdownTier[];
  automatedTitle: string;
  automatedSubtitle?: string;
  automatedDisclaimer?: string;
  benchmarks: readonly RenderMethodologyMarkdownBenchmark[];
}

export function renderMethodologyMarkdown(
  options: RenderMethodologyMarkdownInput
): string {
  const safeOpts = isNonBuiltinRecord(options) ? options : null;
  const rawLocale = safeOpts ? ownProp(safeOpts, 'locale') : undefined;
  const locale = normalizeRateLocale(
    typeof rawLocale === 'string' ? rawLocale : undefined
  );
  const observedAt = sanitizeMarkdownPlain(
    safeOpts ? ownProp(safeOpts, 'observedAt') : '',
    64
  );
  const title =
    escapeMarkdownText(safeOpts ? ownProp(safeOpts, 'title') : '', 200) ||
    'Rate Scoring Methodology';
  const subtitle = escapeMarkdownText(
    safeOpts ? ownProp(safeOpts, 'subtitle') : '',
    800
  );
  const tiersTitle =
    escapeMarkdownText(safeOpts ? ownProp(safeOpts, 'tiersTitle') : '', 200) ||
    'Three Distinct Score Sources';
  const tiers = safeDenseArray<RenderMethodologyMarkdownTier>(
    safeOpts ? ownProp(safeOpts, 'tiers') : undefined,
    8
  );
  const automatedTitle =
    escapeMarkdownText(
      safeOpts ? ownProp(safeOpts, 'automatedTitle') : '',
      200
    ) || formatAutomatedBenchmarkScoreLabel(locale);
  const automatedSubtitle = escapeMarkdownText(
    safeOpts ? ownProp(safeOpts, 'automatedSubtitle') : '',
    800
  );
  const automatedDisclaimer = escapeMarkdownText(
    safeOpts ? ownProp(safeOpts, 'automatedDisclaimer') : '',
    1200
  );
  const benchmarks = safeDenseArray<RenderMethodologyMarkdownBenchmark>(
    safeOpts ? ownProp(safeOpts, 'benchmarks') : undefined,
    16
  );

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/methodology`,
    `Automated Benchmark Anchor: ${AUTOMATED_BENCHMARK_METHODOLOGY_URL}`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(subtitle ? ['', subtitle] : []),
    '',
    'All ratings across Rate are displayed strictly on the 5-star scale (`★ X.X/5`).',
    '',
  ];

  if (tiers.length > 0) {
    lines.push(`## ${tiersTitle}`, '');
    for (const tier of tiers) {
      if (!isNonBuiltinRecord(tier)) continue;
      const tierTitle = escapeMarkdownText(ownProp(tier, 'title'), 200);
      const tierDesc = escapeMarkdownText(ownProp(tier, 'desc'), 1500);
      if (!tierTitle && !tierDesc) continue;
      lines.push(`### ${tierTitle}`, '', tierDesc, '');
    }
  }

  lines.push(`## ${automatedTitle} (\`#automated-benchmark\`)`, '');
  if (automatedSubtitle) {
    lines.push(automatedSubtitle, '');
  }
  if (automatedDisclaimer) {
    lines.push(`> ${automatedDisclaimer}`, '');
  }

  for (const bench of benchmarks) {
    if (!isNonBuiltinRecord(bench)) continue;
    const rawSlug = ownProp(bench, 'slug');
    const cleanSlug =
      typeof rawSlug === 'string' &&
      isValidReviewerMarkdownSlug(rawSlug.trim().toLowerCase())
        ? rawSlug.trim().toLowerCase()
        : '';
    const benchTitle = escapeMarkdownText(ownProp(bench, 'title'), 200);
    const inputsLabel =
      escapeMarkdownText(ownProp(bench, 'inputsLabel'), 80) ||
      'Structured inputs:';
    const benchInputs = escapeMarkdownText(ownProp(bench, 'inputs'), 1200);
    if (!benchTitle && !benchInputs) continue;
    lines.push(`### ${benchTitle}`, '');
    if (cleanSlug) {
      lines.push(
        `- Source Profile: [\`${cleanSlug}\`](${safeRateCanonicalUrl(`/reviewers/${cleanSlug}`)})`
      );
    }
    if (benchInputs) {
      lines.push(`- ${inputsLabel} ${benchInputs}`);
    }
    lines.push('');
  }

  lines.push(
    '## Related Links',
    '',
    `- [About Rate](${CANONICAL_RATE_ORIGIN}/about-us)`,
    `- [FAQ](${CANONICAL_RATE_ORIGIN}/faq)`,
    `- [Developers & REST API v1](${CANONICAL_RATE_ORIGIN}/developers)`,
    ''
  );

  return finalizeMarkdown(lines);
}

export interface RenderPrivacyPolicyMarkdownSection {
  title: string;
  desc: string;
}

export interface RenderPrivacyPolicyMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  title: string;
  subtitle: string;
  sections: readonly RenderPrivacyPolicyMarkdownSection[];
  notes?: readonly RenderPrivacyPolicyMarkdownSection[];
}

export function renderPrivacyPolicyMarkdown(
  options: RenderPrivacyPolicyMarkdownInput
): string {
  const locale = normalizeRateLocale(options.locale);
  const observedAt = sanitizeMarkdownPlain(options.observedAt, 64);
  const title =
    escapeMarkdownText(options.title, 200) ||
    'Privacy Policy & Data Protection';
  const subtitle = escapeMarkdownText(options.subtitle, 800);

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/privacy-policy`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(subtitle ? ['', subtitle] : []),
    '',
  ];

  for (const section of options.sections) {
    const sectionTitle = escapeMarkdownText(section.title, 200);
    const sectionDesc = escapeMarkdownText(section.desc, 4000);
    if (!sectionTitle && !sectionDesc) continue;
    lines.push(`## ${sectionTitle}`, '', sectionDesc, '');
  }

  if (options.notes && options.notes.length > 0) {
    for (const note of options.notes) {
      const noteTitle = escapeMarkdownText(note.title, 200);
      const noteDesc = escapeMarkdownText(note.desc, 1500);
      if (!noteTitle && !noteDesc) continue;
      lines.push(`## ${noteTitle}`, '', noteDesc, '');
    }
  }

  lines.push(
    '## Related Links',
    '',
    `- [Developers & REST API v1](${CANONICAL_RATE_ORIGIN}/developers)`,
    `- [Contact & Reporting](${CANONICAL_RATE_ORIGIN}/contact-us)`,
    `- [About Rate](${CANONICAL_RATE_ORIGIN}/about-us)`,
    `- [Terms of Service](${CANONICAL_RATE_ORIGIN}/terms)`,
    ''
  );

  return finalizeMarkdown(lines);
}

export interface RenderTermsMarkdownSection {
  title: string;
  desc: string;
}

export interface RenderTermsMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  title: string;
  subtitle: string;
  sections: readonly RenderTermsMarkdownSection[];
  notes?: readonly RenderTermsMarkdownSection[];
}

function safeOwnOptionProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

export function renderTermsMarkdown(options: RenderTermsMarkdownInput): string {
  const rawLocale = safeOwnOptionProp(options, 'locale');
  const locale = normalizeRateLocale(
    typeof rawLocale === 'string' ? rawLocale : undefined
  );
  const rawObservedAt = safeOwnOptionProp(options, 'observedAt');
  const observedAt = sanitizeMarkdownPlain(
    typeof rawObservedAt === 'string' ? rawObservedAt : '',
    64
  );
  const rawTitle = safeOwnOptionProp(options, 'title');
  const title =
    escapeMarkdownText(typeof rawTitle === 'string' ? rawTitle : '', 200) ||
    'Terms of Service';
  const rawSubtitle = safeOwnOptionProp(options, 'subtitle');
  const subtitle = escapeMarkdownText(
    typeof rawSubtitle === 'string' ? rawSubtitle : '',
    800
  );

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/terms`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(subtitle ? ['', subtitle] : []),
    '',
  ];

  const appendSections = (rawList: unknown, descLimit: number) => {
    if (!Array.isArray(rawList)) return;
    let rawLength = 0;
    try {
      rawLength =
        typeof rawList.length === 'number' &&
        Number.isSafeInteger(rawList.length) &&
        rawList.length > 0
          ? rawList.length
          : 0;
    } catch {
      return;
    }
    const limit = Math.min(rawLength, 32);
    for (let i = 0; i < limit; i += 1) {
      let item: unknown;
      try {
        item = Object.hasOwn(rawList, i) ? rawList[i] : undefined;
      } catch {
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const rawItemTitle = safeOwnOptionProp(item, 'title');
      const rawItemDesc = safeOwnOptionProp(item, 'desc');
      const sectionTitle = escapeMarkdownText(
        typeof rawItemTitle === 'string' ? rawItemTitle : '',
        200
      );
      const sectionDesc = escapeMarkdownText(
        typeof rawItemDesc === 'string' ? rawItemDesc : '',
        descLimit
      );
      if (!sectionTitle && !sectionDesc) continue;
      lines.push(
        `## ${sectionTitle || 'Terms'}`,
        '',
        ...(sectionDesc ? [sectionDesc, ''] : [])
      );
    }
  };

  appendSections(safeOwnOptionProp(options, 'sections'), 4000);
  appendSections(safeOwnOptionProp(options, 'notes'), 1500);

  lines.push(
    '## Related Links',
    '',
    `- [Privacy Policy](${CANONICAL_RATE_ORIGIN}/privacy-policy)`,
    `- [Contact & Reporting](${CANONICAL_RATE_ORIGIN}/contact-us)`,
    `- [About Rate](${CANONICAL_RATE_ORIGIN}/about-us)`,
    `- [Developers & REST API v1](${CANONICAL_RATE_ORIGIN}/developers)`,
    ''
  );

  return finalizeMarkdown(lines);
}

export interface RenderContactUsMarkdownSection {
  title: string;
  desc: string;
}

export interface RenderContactUsMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  title: string;
  subtitle: string;
  channels: readonly RenderContactUsMarkdownSection[];
  officialContactTitle?: string;
  officialContactDesc?: string;
}

export function renderContactUsMarkdown(
  options: RenderContactUsMarkdownInput
): string {
  const locale = normalizeRateLocale(options.locale);
  const observedAt = sanitizeMarkdownPlain(options.observedAt, 64);
  const title =
    escapeMarkdownText(options.title, 200) ||
    'Contact & Suspicious Merchant Reporting';
  const subtitle = escapeMarkdownText(options.subtitle, 1000);

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/contact-us`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(subtitle ? ['', subtitle] : []),
    '',
  ];

  for (const channel of options.channels) {
    const channelTitle = escapeMarkdownText(channel.title, 200);
    const channelDesc = escapeMarkdownText(channel.desc, 1500);
    if (!channelTitle && !channelDesc) continue;
    lines.push(`## ${channelTitle}`, '', channelDesc, '');
  }

  const officialTitle = escapeMarkdownText(options.officialContactTitle, 200);
  const officialDesc = escapeMarkdownText(options.officialContactDesc, 1500);
  if (officialTitle || officialDesc) {
    lines.push(
      `## ${officialTitle || 'Official Contact'}`,
      '',
      ...(officialDesc ? [officialDesc, ''] : [])
    );
  }

  lines.push(
    '## Related Links',
    '',
    `- [FAQ](${CANONICAL_RATE_ORIGIN}/faq)`,
    `- [Developers & REST API v1](${CANONICAL_RATE_ORIGIN}/developers)`,
    `- [Privacy Policy](${CANONICAL_RATE_ORIGIN}/privacy-policy)`,
    `- [Verified Merchants Directory](${CANONICAL_RATE_ORIGIN}/merchants)`,
    ''
  );

  return finalizeMarkdown(lines);
}

export interface RenderNotFoundMarkdownInput {
  path?: string | null;
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  reason?: string | null;
}

/**
 * Renders a concise, agent-friendly HTTP 404 Markdown response guiding AI
 * agents and crawlers to canonical discovery endpoints.
 */
export function renderNotFoundMarkdown(
  input: RenderNotFoundMarkdownInput
): string {
  const locale = normalizeRateLocale(input.locale);
  const observedAt = sanitizeMarkdownPlain(input.observedAt, 64);
  const requestedPath =
    sanitizeMarkdownPlain(input.path || '/', 200).replace(/`/g, '') || '/';
  const reason = escapeMarkdownText(input.reason, 240);

  const lines: string[] = [
    '# 404 - Page Not Found',
    '',
    `Requested Path: \`${requestedPath}\``,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    reason ||
      'The requested Rate page or entity could not be found. It may have moved, been removed, or never existed.',
    '',
    '## AI Discovery & Canonical Endpoints',
    '',
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Full AI Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
    `- XML Sitemap: ${CANONICAL_RATE_ORIGIN}/sitemap.xml`,
    `- Rate API & MCP Developers Portal: ${CANONICAL_RATE_ORIGIN}/developers`,
    `- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json)`,
    `- Rate MCP Server (Streamable HTTP): https://mcp.rate.vn (alias: ${CANONICAL_RATE_ORIGIN}/api/mcp)`,
    `- MCP Server Card: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json (legacy descriptor: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json)`,
    `- API Catalog (RFC 9727): ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
    `- Verified Businesses Directory: ${CANONICAL_RATE_ORIGIN}/businesses`,
    `- Verified Merchants Directory: ${CANONICAL_RATE_ORIGIN}/merchants`,
    `- Rate Home: ${CANONICAL_RATE_ORIGIN}/`,
    '',
  ];

  return finalizeMarkdown(lines);
}

export interface RenderBusinessesDirectoryMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  businesses: readonly PublicBusinessProfile[];
  total?: number;
}

/**
 * Renders the public Verified Businesses Directory (`/businesses`) as a Markdown
 * Truth Card using strictly public business profile columns.
 */
export function renderBusinessesDirectoryMarkdown(
  input: RenderBusinessesDirectoryMarkdownInput
): string {
  const locale = normalizeRateLocale(input.locale);
  const observedAt = sanitizeMarkdownPlain(input.observedAt, 64);
  const rows = input.businesses.slice(0, 25);
  const totalCount =
    typeof input.total === 'number' &&
    Number.isFinite(input.total) &&
    input.total >= rows.length
      ? Math.trunc(input.total)
      : rows.length;

  const lines: string[] = [
    '# Rate - Verified Businesses Directory',
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/businesses`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    `Published Businesses: ${formatRatingCount(totalCount, locale)}`,
    '',
    'Verified brands, retailers, service providers, and organizations on Rate with domain-checked identities and approved catalog listings. All ratings across Rate are displayed strictly on the 5-star scale (`★ X.X/5`).',
    '',
    '## Verified Businesses',
    '',
  ];

  if (rows.length === 0) {
    lines.push('No verified businesses found.', '');
  } else {
    lines.push(
      '| Business | Type | Verification | Country | Approved Listings | Domain |',
      '| --- | --- | --- | --- | --- | --- |'
    );
    for (const biz of rows) {
      const name = escapeMarkdownText(biz.name, 100);
      const safeSlug = isValidPublicBusinessSlug(biz.slug) ? biz.slug : '';
      const cellName = safeSlug
        ? `[${name}](${safeRateCanonicalUrl(`/businesses/${safeSlug}`)})`
        : name;
      const typeLabel = escapeMarkdownText(biz.primary_type, 32) || 'business';
      const verification =
        escapeMarkdownText(biz.verification_status, 32) || 'verified';
      const country = escapeMarkdownText(biz.country_code, 8) || 'VN';
      const listingCount = formatRatingCount(
        Math.max(0, Math.trunc(biz.approved_listing_count || 0)),
        locale
      );
      const domain = biz.primary_domain
        ? escapeMarkdownText(biz.primary_domain, 120)
        : 'N/A';
      lines.push(
        `| ${cellName} | ${typeLabel} | ${verification} | ${country} | ${listingCount} | ${domain} |`
      );
    }
    lines.push('');
  }

  lines.push(
    '## Related APIs & Discovery',
    '',
    `- Public Businesses REST Endpoint: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/businesses`,
    `- Business Detail REST Endpoint: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/businesses/{slug}`,
    `- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json)`,
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    ''
  );

  return finalizeMarkdown(lines);
}

function formatBusinessListingStars5(
  listing: PublicBusinessListing,
  locale: SupportedRateLocale
): string {
  const authenticCount = resolveEffectiveReviewCount(listing);
  if (authenticCount <= 0) return 'N/A';
  const rawWeighted = listing.user_rating_weighted;
  const hasWeighted =
    typeof rawWeighted === 'number' &&
    Number.isFinite(rawWeighted) &&
    rawWeighted !== 0;
  const rawScore = hasWeighted
    ? rawWeighted
    : typeof listing.average_rating === 'number' &&
        Number.isFinite(listing.average_rating)
      ? listing.average_rating
      : null;
  if (rawScore === null || rawScore < 1 || rawScore > 5) return 'N/A';
  return formatMarkdownStars5(rawScore, locale);
}

export interface RenderBusinessDetailMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  canonicalPath?: string;
  detail: PublicBusinessDetail;
  organizationRating?: AggregateRatingJsonLdNode | null;
}

/**
 * Renders a verified business profile (`/businesses/{slug}`) as a Markdown
 * Truth Card with strict 5-star ratings, zero-review safety, and public-only
 * fields (no private contact or moderation columns).
 */
export function renderBusinessDetailMarkdown(
  input: RenderBusinessDetailMarkdownInput
): string {
  const locale = normalizeRateLocale(input.locale);
  const observedAt = sanitizeMarkdownPlain(input.observedAt, 64);
  const { business, listings } = input.detail;
  const safeSlug = isValidPublicBusinessSlug(business.slug)
    ? business.slug
    : '';
  const canonicalUrl = safeRateCanonicalUrl(
    input.canonicalPath ||
      (safeSlug ? `/businesses/${safeSlug}` : '/businesses')
  );
  const aggregate =
    input.organizationRating ??
    computeBusinessAggregateRating(listings, business);
  const safeWebsiteUrl = safeExternalHttpUrl(business.website_url);
  const roles =
    Array.isArray(business.business_roles) && business.business_roles.length > 0
      ? business.business_roles
          .map((role) => escapeMarkdownText(role, 32))
          .filter(Boolean)
          .join(', ')
      : escapeMarkdownText(business.primary_type, 32);

  const lines: string[] = [
    `# ${escapeMarkdownText(business.name, 140)}`,
    '',
    `Canonical URL: ${canonicalUrl}`,
    `Verification Status: ${escapeMarkdownText(business.verification_status, 32)}`,
    `Primary Type: ${escapeMarkdownText(business.primary_type, 32)}`,
    `Business Roles: ${roles || 'business'}`,
    `Country: ${escapeMarkdownText(business.country_code, 8) || 'VN'}`,
    ...(business.legal_name
      ? [`Legal Name: ${escapeMarkdownText(business.legal_name, 180)}`]
      : []),
    ...(business.primary_domain
      ? [`Primary Domain: ${escapeMarkdownText(business.primary_domain, 120)}`]
      : []),
    ...(safeWebsiteUrl
      ? [`Official Website: ${sanitizeMarkdownPlain(safeWebsiteUrl, 240)}`]
      : []),
    ...(business.verified_at
      ? [`Verified At: ${sanitizeMarkdownPlain(business.verified_at, 64)}`]
      : []),
    `Approved Listings: ${formatRatingCount(Math.max(0, Math.trunc(business.approved_listing_count || 0)), locale)}`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
  ];

  if (business.description) {
    lines.push(
      '## Overview',
      '',
      escapeMarkdownText(business.description, 1000),
      ''
    );
  }

  lines.push('## Verified Rating Summary (5-Star Scale)', '');
  if (aggregate) {
    lines.push(
      `- Aggregate Buyer Rating: ${formatMarkdownStars5(aggregate.ratingValue, locale)} (${formatRatingCount(aggregate.reviewCount, locale)} authentic reviews)`
    );
  } else {
    lines.push('- Aggregate Buyer Rating: N/A (0 verified reviews)');
  }
  lines.push(
    `- Domain Verified: ${business.domain_verified_at ? 'Yes' : 'No'}`,
    ''
  );

  const visibleListings = listings.slice(0, 20);
  lines.push('## Approved Listings', '');
  if (visibleListings.length === 0) {
    lines.push('No approved listings published for this business yet.', '');
  } else {
    lines.push(
      '| Listing | Category | Role | Buyer Rating | Authentic Reviews | Price |',
      '| --- | --- | --- | --- | --- | --- |'
    );
    for (const listing of visibleListings) {
      const title = escapeMarkdownText(listing.item_name || listing.title, 100);
      const cellTitle = listing.public_href
        ? `[${title}](${safeRateCanonicalUrl(listing.public_href)})`
        : title;
      const categorySlug =
        listing.item_category_slug || listing.category_slug || '';
      const categoryCell = categorySlug
        ? escapeMarkdownText(categorySlug, 48)
        : escapeMarkdownText(listing.listing_kind, 32);
      const roleCell = escapeMarkdownText(listing.relationship_role, 32);
      const ratingCell = formatBusinessListingStars5(listing, locale);
      const authenticReviewCount = resolveEffectiveReviewCount(listing);
      const reviewCell = formatRatingCount(authenticReviewCount, locale);
      const numericPrice =
        typeof listing.min_price === 'number' &&
        Number.isFinite(listing.min_price) &&
        listing.min_price > 0
          ? listing.min_price
          : typeof listing.price_vnd === 'number' &&
              Number.isFinite(listing.price_vnd) &&
              listing.price_vnd > 0
            ? listing.price_vnd
            : null;
      const currency = resolveListingPriceCurrency({
        categorySlug: categorySlug || undefined,
      });
      const priceCell =
        numericPrice !== null
          ? formatListingPrice(numericPrice, currency, locale, {
              categorySlug: categorySlug || undefined,
            })
          : 'N/A';
      lines.push(
        `| ${cellTitle} | ${categoryCell} | ${roleCell} | ${ratingCell} | ${reviewCell} | ${priceCell} |`
      );
    }
    lines.push('');
  }

  lines.push(
    '## Related Links',
    '',
    `- [Verified Businesses Directory](${CANONICAL_RATE_ORIGIN}/businesses)`,
    ...(safeSlug
      ? [
          `- Business Detail REST API: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/businesses/${safeSlug}`,
        ]
      : []),
    `- [Rate Developers & API](${CANONICAL_RATE_ORIGIN}/developers)`,
    ''
  );

  return finalizeMarkdown(lines);
}

export interface CategoriesDirectoryMarkdownItem {
  readonly slug: string;
  readonly name: string;
  readonly groupLabel: string;
  readonly productCount: number;
}

export interface RenderCategoriesDirectoryMarkdownInput {
  readonly locale?: SupportedRateLocale | string | null;
  readonly observedAt: string;
  readonly title?: string | null;
  readonly subtitle?: string | null;
  readonly categories: readonly CategoriesDirectoryMarkdownItem[];
}

/**
 * Renders the public Categories Directory (`/categories`) as a clean, bounded
 * Markdown Truth Card organized by macro groups.
 */
export function renderCategoriesDirectoryMarkdown(
  input: RenderCategoriesDirectoryMarkdownInput
): string {
  const safeInput = isNonBuiltinRecord(input) ? input : null;
  const rawLocale = safeInput ? ownProp(safeInput, 'locale') : undefined;
  const locale = normalizeRateLocale(
    typeof rawLocale === 'string' ? rawLocale : undefined
  );
  const observedAt = sanitizeMarkdownPlain(
    safeInput ? ownProp(safeInput, 'observedAt') : undefined,
    64
  );
  const heading =
    escapeMarkdownText(
      safeInput ? ownProp(safeInput, 'title') : undefined,
      160
    ) || 'Rate - Categories Directory';
  const subtitle =
    escapeMarkdownText(
      safeInput ? ownProp(safeInput, 'subtitle') : undefined,
      500
    ) ||
    'All active product, service, and place review categories tracked on Rate with 5-star ratings and verified price history.';

  const rawCategories = safeDenseArray<CategoriesDirectoryMarkdownItem>(
    safeInput ? ownProp(safeInput, 'categories') : undefined,
    100
  );
  const cleanCategories: Array<{
    slug: CanonicalCategorySlug;
    name: string;
    groupLabel: string;
    productCount: number;
  }> = [];
  const seenSlugs = new Set<string>();
  let totalItems = 0;
  let populatedCount = 0;

  for (const item of rawCategories) {
    if (!isNonBuiltinRecord(item)) continue;
    const rawSlug = ownProp(item, 'slug');
    if (typeof rawSlug !== 'string') continue;
    const slug = rawSlug.trim().toLowerCase();
    if (!isCanonicalCategorySlug(slug) || seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    const name =
      escapeMarkdownText(ownProp(item, 'name'), 100) ||
      escapeMarkdownText(slug, 64);
    const groupLabel =
      escapeMarkdownText(ownProp(item, 'groupLabel'), 80) || 'Other';
    const rawCount = ownProp(item, 'productCount');
    const productCount =
      typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 0
        ? Math.trunc(rawCount)
        : 0;
    if (productCount > 0) populatedCount += 1;
    totalItems += productCount;
    cleanCategories.push({ slug, name, groupLabel, productCount });
  }

  const lines: string[] = [
    `# ${heading}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/categories`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    populatedCount > 0
      ? `Populated Categories: ${formatRatingCount(populatedCount, locale)}`
      : `Categories: ${formatRatingCount(cleanCategories.length, locale)}`,
    ...(totalItems > 0
      ? [`Tracked Products & Places: ${formatRatingCount(totalItems, locale)}`]
      : []),
    '',
    subtitle,
    '',
    'All ratings across Rate are displayed strictly on the 5-star scale (`★ X.X/5`).',
    '',
  ];

  if (cleanCategories.length === 0) {
    lines.push('No populated categories found.', '');
  } else {
    const byGroup = new Map<string, typeof cleanCategories>();
    for (const cat of cleanCategories) {
      const list = byGroup.get(cat.groupLabel);
      if (list) list.push(cat);
      else byGroup.set(cat.groupLabel, [cat]);
    }
    for (const [groupLabel, items] of byGroup) {
      lines.push(
        `## ${groupLabel}`,
        '',
        '| Category | Tracked Items | Canonical URL |',
        '| --- | --- | --- |'
      );
      for (const cat of items) {
        const url = safeRateCanonicalUrl(`/${cat.slug}`);
        lines.push(
          `| [${cat.name}](${url}) | ${formatRatingCount(cat.productCount, locale)} | ${url} |`
        );
      }
      lines.push('');
    }
  }

  lines.push(
    '## Related Links',
    '',
    `- [Brand Chains](${CANONICAL_RATE_ORIGIN}/chains)`,
    `- [Leaderboard](${CANONICAL_RATE_ORIGIN}/leaderboard)`,
    `- [Deals Radar](${CANONICAL_RATE_ORIGIN}/deals)`,
    `- [Compare Products](${CANONICAL_RATE_ORIGIN}/compare)`,
    `- [Verified Merchants](${CANONICAL_RATE_ORIGIN}/merchants)`,
    `- [Verified Businesses](${CANONICAL_RATE_ORIGIN}/businesses)`,
    `- [Concise AI Guide](${CANONICAL_RATE_ORIGIN}/llms.txt)`,
    ''
  );

  return finalizeMarkdown(lines);
}

function buildChainBranchesSummaryLines(
  rawPayload: Record<string, unknown>,
  locale: SupportedRateLocale,
  chainSlug: string
): string[] {
  const rawTotal = ownProp(rawPayload, 'total');
  const rawBranches = safeDenseArray<unknown>(
    ownProp(rawPayload, 'branches'),
    25
  );
  const rawProvinces = safeDenseArray<unknown>(
    ownProp(rawPayload, 'provinces'),
    10
  );
  const cleanBranches: Array<{
    slug: string;
    name: string;
    categorySlug: string | null;
    address: string | null;
    provinceCode: string | null;
    districtCode: string | null;
    userRating: number | null;
    reviewCount: number;
    expertRating: number | null;
    isAutomated: boolean;
  }> = [];
  const seenBranchSlugs = new Set<string>();
  for (const entry of rawBranches) {
    if (!isNonBuiltinRecord(entry)) continue;
    const rawSlug = ownProp(entry, 'slug');
    if (typeof rawSlug !== 'string' || !isValidMarkdownSlug(rawSlug, 120)) {
      continue;
    }
    const lowerSlug = rawSlug.toLowerCase();
    if (seenBranchSlugs.has(lowerSlug)) continue;
    seenBranchSlugs.add(lowerSlug);
    const name =
      escapeMarkdownText(ownProp(entry, 'name'), 110) ||
      escapeMarkdownText(rawSlug, 80);
    const rawCat = ownProp(entry, 'category_slug');
    const catSlug =
      typeof rawCat === 'string' &&
      isCanonicalCategorySlug(rawCat.trim().toLowerCase())
        ? rawCat.trim().toLowerCase()
        : null;
    const rawAddr = ownProp(entry, 'address');
    const rawProv = ownProp(entry, 'province_code');
    const rawDist = ownProp(entry, 'district_code');
    const rawRatingScore = ownProp(entry, 'rating_score');
    const rawUserWeighted = ownProp(entry, 'user_rating_weighted');
    const userRating =
      typeof rawRatingScore === 'number' &&
      Number.isFinite(rawRatingScore) &&
      rawRatingScore > 0
        ? rawRatingScore
        : typeof rawUserWeighted === 'number' &&
            Number.isFinite(rawUserWeighted) &&
            rawUserWeighted > 0
          ? rawUserWeighted
          : null;
    const rawReviewCount = ownProp(entry, 'authentic_review_count');
    const reviewCount =
      typeof rawReviewCount === 'number' &&
      Number.isFinite(rawReviewCount) &&
      rawReviewCount > 0
        ? Math.trunc(rawReviewCount)
        : 0;
    const rawExpert = ownProp(entry, 'expert_rating');
    const expertRating =
      typeof rawExpert === 'number' &&
      Number.isFinite(rawExpert) &&
      rawExpert > 0
        ? rawExpert
        : null;
    const isAutomated = isRecordAutomatedBenchmarkOnly(entry);
    cleanBranches.push({
      slug: rawSlug,
      name,
      categorySlug: catSlug,
      address:
        typeof rawAddr === 'string' ? escapeMarkdownText(rawAddr, 120) : null,
      provinceCode:
        typeof rawProv === 'string' ? rawProv.trim().toLowerCase() : null,
      districtCode:
        typeof rawDist === 'string' ? rawDist.trim().toLowerCase() : null,
      userRating,
      reviewCount,
      expertRating,
      isAutomated,
    });
    if (cleanBranches.length >= 15) break;
  }

  const totalBranches = Math.max(
    cleanBranches.length,
    typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal > 0
      ? Math.trunc(rawTotal)
      : 0
  );
  if (totalBranches === 0 && cleanBranches.length === 0) {
    return [];
  }

  const provinceSummaries: string[] = [];
  for (const provEntry of rawProvinces) {
    if (!isNonBuiltinRecord(provEntry)) continue;
    const code = ownProp(provEntry, 'code');
    const count = ownProp(provEntry, 'count');
    if (
      typeof code === 'string' &&
      code.trim().length > 0 &&
      typeof count === 'number' &&
      Number.isFinite(count) &&
      count > 0
    ) {
      const label =
        formatVietnamProvinceLabel(code.trim().toLowerCase(), locale) ??
        code.trim().toLowerCase();
      const escapedLabel = escapeMarkdownText(label, 64);
      if (escapedLabel) {
        provinceSummaries.push(
          `${escapedLabel} (${formatRatingCount(Math.trunc(count), locale)})`
        );
      }
    }
    if (provinceSummaries.length >= 6) break;
  }

  const lines: string[] = [
    '## Published Branches & Coverage',
    '',
    `- Total Published Branches: ${formatRatingCount(totalBranches, locale)}`,
    ...(provinceSummaries.length > 0
      ? [`- Top Provinces: ${provinceSummaries.join(', ')}`]
      : []),
    ...(chainSlug && isValidMarkdownSlug(chainSlug, 120)
      ? [
          `- Branches JSON API: ${CANONICAL_API_ORIGIN}/v1/chains/${encodeURIComponent(chainSlug)}/branches`,
        ]
      : []),
    '',
  ];

  if (cleanBranches.length > 0) {
    const scoredBranches = cleanBranches.filter((b) => b.expertRating !== null);
    const hasAutoBranch = scoredBranches.some((b) => b.isAutomated);
    const allAutoBranches =
      scoredBranches.length > 0 && scoredBranches.every((b) => b.isAutomated);
    const autoLabel = formatAutomatedBenchmarkScoreLabel(locale);
    const branchScoreHeader = allAutoBranches
      ? autoLabel
      : hasAutoBranch
        ? 'Expert / Benchmark Rating'
        : 'Expert Rating';
    lines.push(
      `| Branch | Location | Buyer Rating | ${branchScoreHeader} |`,
      '| --- | --- | --- | --- |'
    );
    for (const branch of cleanBranches) {
      const branchPath = branch.categorySlug
        ? `/${branch.categorySlug}/${encodeURIComponent(branch.slug)}`
        : null;
      const branchLabel = branchPath
        ? `[${branch.name}](${safeRateCanonicalUrl(branchPath)})`
        : branch.name;
      const provLabel = branch.provinceCode
        ? (formatVietnamProvinceLabel(branch.provinceCode, locale) ??
          branch.provinceCode)
        : null;
      const distLabel = branch.districtCode
        ? (formatVietnamDistrictLabel(branch.districtCode, locale) ??
          branch.districtCode)
        : null;
      const locationParts = [distLabel, provLabel]
        .filter((part): part is string => Boolean(part))
        .map((part) => escapeMarkdownText(part, 60))
        .filter((part) => part.length > 0);
      const locationText =
        locationParts.length > 0
          ? locationParts.join(', ')
          : branch.address || '-';
      const userStars = formatMarkdownStars5(branch.userRating, locale);
      const userCell =
        branch.reviewCount > 0 && userStars !== 'N/A'
          ? `${userStars} (${formatRatingCount(branch.reviewCount, locale)})`
          : userStars;
      const expertStars5 =
        branch.expertRating !== null
          ? resolveCompareExpertRating5Shown({
              expert_rating: branch.expertRating,
            })
          : null;
      const expertStars = formatMarkdownStars5(expertStars5, locale);
      const expertCell =
        !allAutoBranches && branch.isAutomated && expertStars !== 'N/A'
          ? `${expertStars} (${autoLabel})`
          : expertStars;
      lines.push(
        `| ${branchLabel} | ${locationText} | ${userCell} | ${expertCell} |`
      );
    }
    lines.push('');
  }

  return lines;
}

export interface RenderChainsDirectoryMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  title?: string | null;
  subtitle?: string | null;
  chains: readonly ItemCatalogRow[];
  sectors?: readonly ChainSectorFacet[] | null;
  branchCountsBySlug?: Readonly<Record<string, number>> | null;
  itemSlugs?: MarkdownItemSlugMap | null;
  totalCount?: number;
}

/**
 * Renders the public Brand Chains Hub (`/chains`) as a clean, bounded Markdown
 * Truth Card with sector metadata, branch counts, 5-star ratings, and canonical
 * directory links.
 */
export function renderChainsDirectoryMarkdown(
  input: RenderChainsDirectoryMarkdownInput
): string {
  const safeInput = isNonBuiltinRecord(input) ? input : null;
  const rawLocale = safeInput ? ownProp(safeInput, 'locale') : undefined;
  const locale = normalizeRateLocale(
    typeof rawLocale === 'string' ? rawLocale : undefined
  );
  const observedAt = sanitizeMarkdownPlain(
    safeInput ? ownProp(safeInput, 'observedAt') : undefined,
    64
  );
  const heading =
    escapeMarkdownText(
      safeInput ? ownProp(safeInput, 'title') : undefined,
      160
    ) || 'Rate - Brand Chains Directory';
  const subtitle =
    escapeMarkdownText(
      safeInput ? ownProp(safeInput, 'subtitle') : undefined,
      500
    ) ||
    'Compare multi-branch chains across cafes, restaurants, hotels, clinics, gyms, spas, and English centers on Rate.';

  const rawChains = safeDenseArray<ItemCatalogRow>(
    safeInput ? ownProp(safeInput, 'chains') : undefined,
    100
  );
  const rawSectors = safeDenseArray<ChainSectorFacet>(
    safeInput ? ownProp(safeInput, 'sectors') : undefined,
    50
  );
  const rawBranchCounts = safeInput
    ? ownProp(safeInput, 'branchCountsBySlug')
    : undefined;
  const branchCountsMap = isNonBuiltinRecord(rawBranchCounts)
    ? rawBranchCounts
    : null;
  const rawItemSlugs = safeInput ? ownProp(safeInput, 'itemSlugs') : undefined;
  const itemSlugsMap =
    rawItemSlugs instanceof Map || isNonBuiltinRecord(rawItemSlugs)
      ? (rawItemSlugs as MarkdownItemSlugMap)
      : null;

  const cleanSectors: Array<{
    sectorSlug: string;
    sectorName: string;
    chainCount: number;
    branchCount: number;
  }> = [];
  const seenSectors = new Set<string>();
  let totalSectorBranches = 0;

  for (const sector of rawSectors) {
    if (!isNonBuiltinRecord(sector)) continue;
    const rawSlug = ownProp(sector, 'sector_slug');
    if (typeof rawSlug !== 'string') continue;
    const sectorSlug = rawSlug.trim().toLowerCase();
    if (!isValidMarkdownSlug(sectorSlug, 64) || seenSectors.has(sectorSlug)) {
      continue;
    }
    const rawChainCount = ownProp(sector, 'chain_count');
    const chainCount =
      typeof rawChainCount === 'number' &&
      Number.isFinite(rawChainCount) &&
      rawChainCount > 0
        ? Math.trunc(rawChainCount)
        : 0;
    if (chainCount <= 0) continue;
    const rawBranchCount = ownProp(sector, 'branch_count');
    const branchCount =
      typeof rawBranchCount === 'number' &&
      Number.isFinite(rawBranchCount) &&
      rawBranchCount > 0
        ? Math.trunc(rawBranchCount)
        : 0;
    seenSectors.add(sectorSlug);
    totalSectorBranches += branchCount;
    cleanSectors.push({
      sectorSlug,
      sectorName:
        escapeMarkdownText(ownProp(sector, 'sector_name'), 100) ||
        escapeMarkdownText(sectorSlug, 64),
      chainCount,
      branchCount,
    });
  }

  const dedupedChains: Array<{
    chain: ItemCatalogRow;
    targetSlug: string;
    branchCount: number;
  }> = [];
  const seenChainSlugs = new Set<string>();
  let countedBranchesFromChains = 0;

  for (const chain of rawChains) {
    if (!isNonBuiltinRecord(chain)) continue;
    const rowItemSlug = readSafeMarkdownItemSlug(ownProp(chain, 'item_slug'));
    const rawSlug = ownProp(chain, 'slug');
    const mappedItemSlug =
      rowItemSlug ??
      (typeof rawSlug === 'string'
        ? readMappedItemSlug(rawSlug, itemSlugsMap)
        : null);
    const targetSlug =
      mappedItemSlug ?? readSafeMarkdownItemSlug(rawSlug) ?? '';
    if (!targetSlug) continue;
    const dedupeKey = targetSlug.toLowerCase();
    if (seenChainSlugs.has(dedupeKey)) continue;
    seenChainSlugs.add(dedupeKey);

    let branchCount = 0;
    if (branchCountsMap) {
      const lookupKey = !MARKDOWN_UNSAFE_KEYS.has(dedupeKey) ? dedupeKey : '';
      const rawCount =
        (lookupKey ? ownProp(branchCountsMap, lookupKey) : undefined) ??
        (!MARKDOWN_UNSAFE_KEYS.has(targetSlug)
          ? ownProp(branchCountsMap, targetSlug)
          : undefined);
      if (
        typeof rawCount === 'number' &&
        Number.isFinite(rawCount) &&
        rawCount > 0
      ) {
        branchCount = Math.trunc(rawCount);
      }
    }
    countedBranchesFromChains += branchCount;
    dedupedChains.push({ chain, targetSlug, branchCount });
    if (dedupedChains.length >= 30) break;
  }

  const rawTotalCount = safeInput
    ? ownProp(safeInput, 'totalCount')
    : undefined;
  const publishedChainCount =
    typeof rawTotalCount === 'number' &&
    Number.isFinite(rawTotalCount) &&
    rawTotalCount >= dedupedChains.length
      ? Math.trunc(rawTotalCount)
      : null;
  const totalTrackedBranches = Math.max(
    totalSectorBranches,
    countedBranchesFromChains
  );

  const lines: string[] = [
    `# ${heading}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/chains`,
    `Category: chains`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(publishedChainCount !== null
      ? [`Published Chains: ${formatRatingCount(publishedChainCount, locale)}`]
      : []),
    ...(totalTrackedBranches > 0
      ? [
          `Total Tracked Branches: ${formatRatingCount(totalTrackedBranches, locale)}`,
        ]
      : []),
    ...(cleanSectors.length > 0
      ? [`Sectors Covered: ${formatRatingCount(cleanSectors.length, locale)}`]
      : []),
    '',
    subtitle,
    '',
    'All ratings across Rate are displayed strictly on the 5-star scale (`★ X.X/5`).',
    '',
  ];

  if (cleanSectors.length > 0) {
    lines.push(
      '## Chain Sectors',
      '',
      '| Sector | Chains | Branches | Filter URL |',
      '| --- | --- | --- | --- |'
    );
    for (const sector of cleanSectors) {
      // Intentionally preserved (DOS/Rate#7093): no non-query sector route
      // exists (/chains/[slug] is for brand profiles), Canonical URL is already
      // /chains, and markdown-view.test.ts mandates ?sector=fnb.
      const filterUrl = `${CANONICAL_RATE_ORIGIN}/chains?sector=${encodeURIComponent(sector.sectorSlug)}`;
      lines.push(
        `| ${sector.sectorName} | ${formatRatingCount(sector.chainCount, locale)} | ${formatRatingCount(sector.branchCount, locale)} | ${filterUrl} |`
      );
    }
    lines.push('');
  }

  lines.push('## Published Brand Chains', '');
  if (dedupedChains.length === 0) {
    lines.push('No published brand chains yet.', '');
  } else {
    const scoredChains = dedupedChains.filter(
      ({ chain }) =>
        formatExpertMarkdownStars(
          ownProp(chain, 'expert_rating') as number | null | undefined,
          locale
        ) !== 'N/A'
    );
    const hasAutoChain = scoredChains.some(({ chain }) =>
      isRecordAutomatedBenchmarkOnly(chain)
    );
    const allAutoChains =
      scoredChains.length > 0 &&
      scoredChains.every(({ chain }) => isRecordAutomatedBenchmarkOnly(chain));
    const autoLabel = formatAutomatedBenchmarkScoreLabel(locale);
    const chainScoreHeader = allAutoChains
      ? autoLabel
      : hasAutoChain
        ? 'Expert / Benchmark Rating'
        : 'Expert Rating';
    lines.push(
      `| Chain | Branches | User Rating | ${chainScoreHeader} | Canonical URL |`,
      '| --- | --- | --- | --- | --- |'
    );
    for (const { chain, targetSlug, branchCount } of dedupedChains) {
      let rawDisplayName = '';
      try {
        rawDisplayName = formatProductDisplayTitle(chain, locale, {
          categorySlug: 'chains',
        });
      } catch {
        const fallbackName = ownProp(chain, 'name');
        rawDisplayName = typeof fallbackName === 'string' ? fallbackName : '';
      }
      const displayName =
        escapeMarkdownText(rawDisplayName, 110) ||
        escapeMarkdownText(targetSlug, 80) ||
        'Brand Chain';
      const chainUrl = safeRateCanonicalUrl(
        `/chains/${encodeURIComponent(targetSlug)}`
      );
      let userVal = 0;
      try {
        userVal = resolveCompareEffectiveUserRating(chain);
      } catch {
        userVal = 0;
      }
      const userStars = formatMarkdownStars5(userVal, locale);
      const expertStars = formatExpertMarkdownStars(
        ownProp(chain, 'expert_rating') as number | null | undefined,
        locale
      );
      const expertCell =
        !allAutoChains &&
        isRecordAutomatedBenchmarkOnly(chain) &&
        expertStars !== 'N/A'
          ? `${expertStars} (${autoLabel})`
          : expertStars;
      const branchLabel =
        branchCount > 0 ? formatRatingCount(branchCount, locale) : '-';
      lines.push(
        `| [${displayName}](${chainUrl}) | ${branchLabel} | ${userStars} | ${expertCell} | ${chainUrl} |`
      );
    }
    lines.push('');
  }

  lines.push(
    '## Related Links',
    '',
    `- [Categories Directory](${CANONICAL_RATE_ORIGIN}/categories)`,
    `- [Leaderboard](${CANONICAL_RATE_ORIGIN}/leaderboard)`,
    `- [Verified Businesses](${CANONICAL_RATE_ORIGIN}/businesses)`,
    `- [Verified Merchants](${CANONICAL_RATE_ORIGIN}/merchants)`,
    `- [Chain Branches API Template](${CANONICAL_API_ORIGIN}/v1/chains/{slug}/branches)`,
    `- [Concise AI Guide](${CANONICAL_RATE_ORIGIN}/llms.txt)`,
    ''
  );

  return finalizeMarkdown(lines);
}

export interface RenderChainBranchesMarkdownInput {
  locale?: SupportedRateLocale | string | null;
  observedAt: string;
  chain: {
    slug: string;
    name: string;
    categorySlug?: string | null;
  };
  payload: ChainBranchesPayload;
}

/**
 * Renders a published brand chain or bank organization's branches directory
 * as a clean, bounded Markdown Truth Card for MCP `rate://chains/{slug}/branches`.
 */
export function renderChainBranchesMarkdown(
  input: RenderChainBranchesMarkdownInput
): string {
  const safeInput = isNonBuiltinRecord(input) ? input : null;
  const rawLocale = safeInput ? ownProp(safeInput, 'locale') : undefined;
  const locale = normalizeRateLocale(
    typeof rawLocale === 'string' ? rawLocale : undefined
  );
  const observedAt = sanitizeMarkdownPlain(
    safeInput ? ownProp(safeInput, 'observedAt') : undefined,
    64
  );
  const rawChain = safeInput ? ownProp(safeInput, 'chain') : undefined;
  const chainRec = isNonBuiltinRecord(rawChain) ? rawChain : null;
  const rawSlug = chainRec ? ownProp(chainRec, 'slug') : undefined;
  const safeSlug =
    typeof rawSlug === 'string' && isValidMarkdownSlug(rawSlug, 120)
      ? rawSlug.toLowerCase()
      : '';
  const chainName =
    escapeMarkdownText(chainRec ? ownProp(chainRec, 'name') : undefined, 160) ||
    escapeMarkdownText(safeSlug, 120) ||
    'Brand Chain';
  const rawCatSlug = chainRec ? ownProp(chainRec, 'categorySlug') : undefined;
  const chainCategory =
    typeof rawCatSlug === 'string' &&
    (rawCatSlug === 'chains' || rawCatSlug === 'banks')
      ? rawCatSlug
      : 'chains';
  const canonicalUrl = safeSlug
    ? safeRateCanonicalUrl(`/${chainCategory}/${encodeURIComponent(safeSlug)}`)
    : `${CANONICAL_RATE_ORIGIN}/${chainCategory}`;

  const rawPayload = safeInput ? ownProp(safeInput, 'payload') : undefined;
  const payloadRec = isNonBuiltinRecord(rawPayload) ? rawPayload : null;
  const rawTotal = payloadRec ? ownProp(payloadRec, 'total') : undefined;
  const rawBranches = payloadRec
    ? safeDenseArray<unknown>(ownProp(payloadRec, 'branches'), 50)
    : [];
  const rawProvinces = payloadRec
    ? safeDenseArray<unknown>(ownProp(payloadRec, 'provinces'), 20)
    : [];

  const cleanBranches: Array<{
    slug: string;
    name: string;
    categorySlug: string | null;
    address: string | null;
    provinceCode: string | null;
    districtCode: string | null;
    userRating: number | null;
    reviewCount: number;
    expertRating: number | null;
    isAutomated: boolean;
  }> = [];
  const seenSlugs = new Set<string>();
  for (const entry of rawBranches) {
    if (!isNonBuiltinRecord(entry)) continue;
    const bSlug = ownProp(entry, 'slug');
    if (typeof bSlug !== 'string' || !isValidMarkdownSlug(bSlug, 120)) {
      continue;
    }
    const lowerSlug = bSlug.toLowerCase();
    if (seenSlugs.has(lowerSlug)) continue;
    seenSlugs.add(lowerSlug);
    const bName =
      escapeMarkdownText(ownProp(entry, 'name'), 110) ||
      escapeMarkdownText(bSlug, 80);
    const bCatRaw = ownProp(entry, 'category_slug');
    const bCat =
      typeof bCatRaw === 'string' &&
      isCanonicalCategorySlug(bCatRaw.trim().toLowerCase())
        ? bCatRaw.trim().toLowerCase()
        : null;
    const bAddr = ownProp(entry, 'address');
    const bProv = ownProp(entry, 'province_code');
    const bDist = ownProp(entry, 'district_code');
    const rScore = ownProp(entry, 'rating_score');
    const rWeighted = ownProp(entry, 'user_rating_weighted');
    const userRating =
      typeof rScore === 'number' && Number.isFinite(rScore) && rScore > 0
        ? rScore
        : typeof rWeighted === 'number' &&
            Number.isFinite(rWeighted) &&
            rWeighted > 0
          ? rWeighted
          : null;
    const rCountRaw = ownProp(entry, 'authentic_review_count');
    const reviewCount =
      typeof rCountRaw === 'number' &&
      Number.isFinite(rCountRaw) &&
      rCountRaw > 0
        ? Math.trunc(rCountRaw)
        : 0;
    const rExpert = ownProp(entry, 'expert_rating');
    const expertRating =
      typeof rExpert === 'number' && Number.isFinite(rExpert) && rExpert > 0
        ? rExpert
        : null;
    const isAutomated = isRecordAutomatedBenchmarkOnly(entry);
    cleanBranches.push({
      slug: bSlug,
      name: bName,
      categorySlug: bCat,
      address:
        typeof bAddr === 'string' ? escapeMarkdownText(bAddr, 140) : null,
      provinceCode:
        typeof bProv === 'string' ? bProv.trim().toLowerCase() : null,
      districtCode:
        typeof bDist === 'string' ? bDist.trim().toLowerCase() : null,
      userRating,
      reviewCount,
      expertRating,
      isAutomated,
    });
    if (cleanBranches.length >= 25) break;
  }

  const totalBranches = Math.max(
    cleanBranches.length,
    typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal > 0
      ? Math.trunc(rawTotal)
      : 0
  );

  const lines: string[] = [
    `# ${chainName} - Branches Directory`,
    '',
    `Canonical URL: ${canonicalUrl}`,
    `Category: ${chainCategory}`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    `Total Published Branches: ${formatRatingCount(totalBranches, locale)}`,
    ...(safeSlug
      ? [
          `Branches JSON API: ${CANONICAL_API_ORIGIN}/v1/chains/${encodeURIComponent(safeSlug)}/branches`,
        ]
      : []),
    '',
    'All ratings across Rate are displayed strictly on the 5-star scale (`★ X.X/5`).',
    '',
  ];

  const cleanProvinces: Array<{ label: string; count: number }> = [];
  for (const provEntry of rawProvinces) {
    if (!isNonBuiltinRecord(provEntry)) continue;
    const code = ownProp(provEntry, 'code');
    const count = ownProp(provEntry, 'count');
    if (
      typeof code === 'string' &&
      code.trim().length > 0 &&
      typeof count === 'number' &&
      Number.isFinite(count) &&
      count > 0
    ) {
      const normalizedCode = code.trim().toLowerCase();
      const label =
        formatVietnamProvinceLabel(normalizedCode, locale) ?? normalizedCode;
      const escapedLabel = escapeMarkdownText(label, 80);
      if (escapedLabel) {
        cleanProvinces.push({
          label: escapedLabel,
          count: Math.trunc(count),
        });
      }
    }
    if (cleanProvinces.length >= 12) break;
  }

  if (cleanProvinces.length > 0) {
    lines.push(
      '## Province Coverage',
      '',
      '| Province | Branches |',
      '| --- | --- |'
    );
    for (const prov of cleanProvinces) {
      lines.push(
        `| ${prov.label} | ${formatRatingCount(prov.count, locale)} |`
      );
    }
    lines.push('');
  }

  lines.push('## Published Branches', '');
  if (cleanBranches.length === 0) {
    lines.push('No published branches recorded for this chain yet.', '');
  } else {
    const scoredDirBranches = cleanBranches.filter(
      (b) => b.expertRating !== null
    );
    const hasAutoDirBranch = scoredDirBranches.some((b) => b.isAutomated);
    const allAutoDirBranches =
      scoredDirBranches.length > 0 &&
      scoredDirBranches.every((b) => b.isAutomated);
    const autoLabel = formatAutomatedBenchmarkScoreLabel(locale);
    const dirScoreHeader = allAutoDirBranches
      ? autoLabel
      : hasAutoDirBranch
        ? 'Expert / Benchmark Rating'
        : 'Expert Rating';
    lines.push(
      `| Branch | Location | Buyer Rating | ${dirScoreHeader} |`,
      '| --- | --- | --- | --- |'
    );
    for (const branch of cleanBranches) {
      const branchPath = branch.categorySlug
        ? `/${branch.categorySlug}/${encodeURIComponent(branch.slug)}`
        : null;
      const branchLink = branchPath
        ? `[${branch.name}](${safeRateCanonicalUrl(branchPath)})`
        : branch.name;
      const provLabel = branch.provinceCode
        ? (formatVietnamProvinceLabel(branch.provinceCode, locale) ??
          branch.provinceCode)
        : null;
      const distLabel = branch.districtCode
        ? (formatVietnamDistrictLabel(branch.districtCode, locale) ??
          branch.districtCode)
        : null;
      const locationParts = [distLabel, provLabel]
        .filter((part): part is string => Boolean(part))
        .map((part) => escapeMarkdownText(part, 60))
        .filter((part) => part.length > 0);
      const locationText =
        branch.address ||
        (locationParts.length > 0 ? locationParts.join(', ') : '-');
      const userStars = formatMarkdownStars5(branch.userRating, locale);
      const userCell =
        branch.reviewCount > 0 && userStars !== 'N/A'
          ? `${userStars} (${formatRatingCount(branch.reviewCount, locale)})`
          : userStars;
      const expertStars5 =
        branch.expertRating !== null
          ? resolveCompareExpertRating5Shown({
              expert_rating: branch.expertRating,
            })
          : null;
      const expertStars = formatMarkdownStars5(expertStars5, locale);
      const expertCell =
        !allAutoDirBranches && branch.isAutomated && expertStars !== 'N/A'
          ? `${expertStars} (${autoLabel})`
          : expertStars;
      lines.push(
        `| ${branchLink} | ${locationText} | ${userCell} | ${expertCell} |`
      );
    }
    lines.push('');
  }

  lines.push(
    '## Related Links',
    '',
    `- [${chainName} Overview](${canonicalUrl})`,
    `- [All Brand Chains](${CANONICAL_RATE_ORIGIN}/chains)`,
    `- [Categories Directory](${CANONICAL_RATE_ORIGIN}/categories)`,
    `- [Concise AI Guide](${CANONICAL_RATE_ORIGIN}/llms.txt)`,
    ''
  );

  return finalizeMarkdown(lines);
}

export interface RenderRequestsMarkdownInput {
  locale?: string | null;
  observedAt: string;
  sort?: ReviewRequestSort | string | null;
  category?: string | null;
  requests: readonly ReviewRequestItem[];
  totalOpenCount: number;
  topRespondents?: readonly PublicReviewerProfileSummary[];
  schemaReady?: boolean;
  degraded?: boolean;
  primaryReadFailed?: boolean;
}

function formatReviewerProfileKindLabel(raw: unknown): string {
  switch (raw) {
    case 'verified_expert':
      return 'Verified Expert';
    case 'external_expert':
      return 'External Expert Source';
    default:
      return 'Rate Member';
  }
}

function formatReviewerIdentityLabel(raw: unknown): string {
  switch (raw) {
    case 'vneid':
      return 'VNeID Verified (Level 3)';
    case 'phone':
      return 'Phone Verified (Level 2)';
    case 'email':
      return 'Email Verified (Level 1)';
    default:
      return 'Unverified (Level 0)';
  }
}

function formatReviewerTierLabel(raw: unknown): string {
  if (typeof raw !== 'string') return 'Bronze';
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return 'Bronze';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function renderRequestsMarkdown(
  input: RenderRequestsMarkdownInput
): string {
  const safeInput = isNonBuiltinRecord(input) ? input : null;
  const locale = normalizeRateLocale(
    safeInput
      ? (ownProp(safeInput, 'locale') as string | null | undefined)
      : 'vi'
  );
  const observedAt = sanitizeMarkdownPlain(
    safeInput ? ownProp(safeInput, 'observedAt') : '',
    64
  );
  const rawSort = safeInput ? ownProp(safeInput, 'sort') : 'hot';
  const cleanedSort =
    typeof rawSort === 'string' ? rawSort.trim().toLowerCase() : 'hot';
  const sort: ReviewRequestSort = VALID_REQUEST_SORTS.has(
    cleanedSort as ReviewRequestSort
  )
    ? (cleanedSort as ReviewRequestSort)
    : 'hot';

  const rawCategory = safeInput ? ownProp(safeInput, 'category') : null;
  const cleanedCategory =
    typeof rawCategory === 'string' ? rawCategory.trim().toLowerCase() : '';
  const activeCategory = isValidRequestCategorySlug(cleanedCategory)
    ? cleanedCategory
    : null;

  const queryParams = new URLSearchParams();
  if (sort !== 'hot') {
    queryParams.set('sort', sort);
  }
  if (activeCategory) {
    queryParams.set('category', activeCategory);
  }
  const canonicalUrl = safeRateCanonicalUrl(
    `/requests${queryParams.toString() ? `?${queryParams.toString()}` : ''}`
  );

  const rawTotalOpen = safeInput ? ownProp(safeInput, 'totalOpenCount') : 0;
  const totalOpenCount =
    typeof rawTotalOpen === 'number' &&
    Number.isFinite(rawTotalOpen) &&
    rawTotalOpen >= 0
      ? Math.trunc(rawTotalOpen)
      : 0;
  const schemaReady = safeInput
    ? ownProp(safeInput, 'schemaReady') !== false
    : true;
  const degraded = safeInput ? ownProp(safeInput, 'degraded') === true : false;

  const rawRequests = safeDenseArray(
    safeInput ? ownProp(safeInput, 'requests') : undefined,
    25
  );
  const rawRespondents = safeDenseArray(
    safeInput ? ownProp(safeInput, 'topRespondents') : undefined,
    10
  );
  const rawPrimaryReadFailed = safeInput
    ? ownProp(safeInput, 'primaryReadFailed')
    : undefined;
  const primaryReadFailed =
    typeof rawPrimaryReadFailed === 'boolean'
      ? rawPrimaryReadFailed
      : degraded && rawRequests.length === 0;
  const feedUnavailable = !schemaReady || primaryReadFailed;

  const lines: string[] = [
    '# Rate - Community Review Requests',
    '',
    `Canonical URL: ${canonicalUrl}`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    `Active Sort: ${sort}`,
    ...(activeCategory
      ? [`Category Filter: ${escapeMarkdownText(activeCategory, 64)}`]
      : []),
    `Open Requests: ${formatRatingCount(totalOpenCount, locale)}`,
    '',
    'Community members request authentic reviews for products, services, and places with optional RATE bounties. All ratings across Rate are displayed strictly on the 5-star scale (`★ X.X/5`).',
    '',
  ];

  if (feedUnavailable) {
    lines.push(
      'Review requests feed is currently unavailable. Please check back shortly.',
      ''
    );
  }

  lines.push('## Review Requests', '');
  const cleanRequests: Array<{
    title: string;
    category: string | null;
    status: string;
    watchers: number;
    bounty: number;
    rating5: number | null;
    requesterName: string | null;
    requesterSlug: string | null;
    sourceUrl: string | null;
    note: string | null;
  }> = [];

  for (const entry of rawRequests) {
    if (!isNonBuiltinRecord(entry)) continue;
    const title = escapeMarkdownText(ownProp(entry, 'requested_title'), 200);
    if (!title) continue;
    const rawCat = ownProp(entry, 'category_slug');
    const lowerCat =
      typeof rawCat === 'string' ? rawCat.trim().toLowerCase() : '';
    const cleanCat = isValidRequestCategorySlug(lowerCat) ? lowerCat : null;
    const rawStatus = ownProp(entry, 'status');
    const status =
      rawStatus === 'fulfilled' || rawStatus === 'closed' ? rawStatus : 'open';
    const rawWatchers = ownProp(entry, 'watcher_count');
    const watchers =
      typeof rawWatchers === 'number' &&
      Number.isFinite(rawWatchers) &&
      rawWatchers >= 0
        ? Math.trunc(rawWatchers)
        : 0;
    const rawBounty = ownProp(entry, 'bounty_rate');
    const bounty =
      typeof rawBounty === 'number' &&
      Number.isFinite(rawBounty) &&
      rawBounty >= 0
        ? Math.trunc(rawBounty)
        : 0;
    const rawRating = ownProp(entry, 'fulfilled_rating_5');
    const rating5 =
      typeof rawRating === 'number' &&
      Number.isFinite(rawRating) &&
      rawRating > 0 &&
      rawRating <= 5
        ? rawRating
        : null;
    const requesterRec = ownProp(entry, 'requester');
    let requesterName: string | null = null;
    let requesterSlug: string | null = null;
    if (isNonBuiltinRecord(requesterRec)) {
      const cleanName = escapeMarkdownText(
        ownProp(requesterRec, 'display_name'),
        80
      );
      if (cleanName) requesterName = cleanName;
      const rawSlug = ownProp(requesterRec, 'slug');
      if (typeof rawSlug === 'string') {
        const lowerSlug = rawSlug.trim().toLowerCase();
        if (isValidReviewerMarkdownSlug(lowerSlug)) {
          requesterSlug = lowerSlug;
        }
      }
    }
    const sourceUrl = safeMarkdownExternalUrl(ownProp(entry, 'source_url'));
    const note = escapeMarkdownText(ownProp(entry, 'question_note'), 240);
    cleanRequests.push({
      title,
      category: cleanCat,
      status,
      watchers,
      bounty,
      rating5,
      requesterName,
      requesterSlug,
      sourceUrl,
      note: note || null,
    });
  }

  if (cleanRequests.length === 0) {
    lines.push(
      feedUnavailable
        ? 'Review requests feed is temporarily unavailable; please retry shortly.'
        : 'No matching community review requests found.',
      ''
    );
  } else {
    lines.push(
      '| Request | Category | Status | Watchers | Bounty | Rating | Requester |',
      '| --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const req of cleanRequests) {
      const catCell = req.category ? `\`${req.category}\`` : '-';
      const bountyCell =
        req.bounty > 0 ? `${formatRatingCount(req.bounty, locale)} RATE` : '-';
      const ratingCell =
        req.rating5 !== null ? formatMarkdownStars5(req.rating5, locale) : '-';
      const requesterCell =
        req.requesterName && req.requesterSlug
          ? `[${req.requesterName}](${safeRateCanonicalUrl(`/reviewers/${req.requesterSlug}`)})`
          : req.requesterName || '-';
      lines.push(
        `| ${req.title} | ${catCell} | ${req.status} | ${formatRatingCount(req.watchers, locale)} | ${bountyCell} | ${ratingCell} | ${requesterCell} |`
      );
    }
    lines.push('');

    const notedRequests = cleanRequests.filter((r) => r.note || r.sourceUrl);
    if (notedRequests.length > 0) {
      lines.push('### Request Notes & References', '');
      for (const req of notedRequests.slice(0, 10)) {
        const parts: string[] = [];
        if (req.note) parts.push(req.note);
        if (req.sourceUrl) parts.push(`[Reference URL](${req.sourceUrl})`);
        lines.push(`- **${req.title}**: ${parts.join(' - ')}`);
      }
      lines.push('');
    }
  }

  const cleanRespondents: Array<{
    displayName: string;
    slug: string;
    tier: string;
    level: number;
    identity: string;
  }> = [];
  for (const resp of rawRespondents) {
    if (!isNonBuiltinRecord(resp)) continue;
    const rawSlug = ownProp(resp, 'slug');
    const lowerSlug =
      typeof rawSlug === 'string' ? rawSlug.trim().toLowerCase() : '';
    if (!isValidReviewerMarkdownSlug(lowerSlug)) continue;
    const displayName =
      escapeMarkdownText(ownProp(resp, 'display_name'), 80) || lowerSlug;
    const rawLevel = ownProp(resp, 'level');
    const level =
      typeof rawLevel === 'number' && Number.isFinite(rawLevel) && rawLevel > 0
        ? Math.trunc(rawLevel)
        : 1;
    cleanRespondents.push({
      displayName,
      slug: lowerSlug,
      tier: formatReviewerTierLabel(ownProp(resp, 'rank_tier')),
      level,
      identity: formatReviewerIdentityLabel(ownProp(resp, 'identity_level')),
    });
  }

  if (cleanRespondents.length > 0) {
    lines.push(
      '## Top Community Respondents',
      '',
      '| Reviewer | Rank | Identity |',
      '| --- | --- | --- |'
    );
    for (const resp of cleanRespondents) {
      const profileUrl = safeRateCanonicalUrl(`/reviewers/${resp.slug}`);
      lines.push(
        `| [${resp.displayName}](${profileUrl}) | ${escapeMarkdownText(resp.tier, 32)} (Lv.${resp.level}) | ${escapeMarkdownText(resp.identity, 48)} |`
      );
    }
    lines.push('');
  }

  lines.push(
    '## Related Links',
    '',
    `- [Review Requests Feed](${CANONICAL_RATE_ORIGIN}/requests)`,
    `- [Category Leaderboard](${CANONICAL_RATE_ORIGIN}/leaderboard)`,
    `- [Categories Directory](${CANONICAL_RATE_ORIGIN}/categories)`,
    `- [Developer Docs & MCP](${CANONICAL_RATE_ORIGIN}/developers)`,
    `- [Concise AI Guide](${CANONICAL_RATE_ORIGIN}/llms.txt)`,
    ''
  );

  return finalizeMarkdown(lines);
}

function safeRateInternalTableUrl(rawHref: unknown): string | null {
  if (typeof rawHref !== 'string') return null;
  const trimmed = rawHref.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.length > 300 ||
    trimmed.includes('..') ||
    MARKDOWN_URL_DISALLOWED_RE.test(trimmed)
  ) {
    return null;
  }
  return safeRateCanonicalUrl(trimmed);
}

export interface RenderReviewerProfileMarkdownInput {
  locale?: string | null;
  observedAt: string;
  canonicalPath?: string | null;
  profile: PublicReviewerProfile;
}

export function renderReviewerProfileMarkdown(
  input: RenderReviewerProfileMarkdownInput
): string {
  const safeInput = isNonBuiltinRecord(input) ? input : null;
  const locale = normalizeRateLocale(
    safeInput
      ? (ownProp(safeInput, 'locale') as string | null | undefined)
      : 'vi'
  );
  const observedAt = sanitizeMarkdownPlain(
    safeInput ? ownProp(safeInput, 'observedAt') : '',
    64
  );
  const rawProfile = safeInput ? ownProp(safeInput, 'profile') : null;
  const profileRec = isNonBuiltinRecord(rawProfile) ? rawProfile : null;

  const rawSlug = profileRec ? ownProp(profileRec, 'slug') : '';
  const cleanSlug =
    typeof rawSlug === 'string' &&
    isValidReviewerMarkdownSlug(rawSlug.trim().toLowerCase())
      ? rawSlug.trim().toLowerCase()
      : 'reviewer';
  const displayName =
    escapeMarkdownText(
      profileRec ? ownProp(profileRec, 'displayName') : '',
      100
    ) || cleanSlug;

  const rawCanonicalPath = safeInput
    ? ownProp(safeInput, 'canonicalPath')
    : null;
  const canonicalUrl = safeRateCanonicalUrl(
    typeof rawCanonicalPath === 'string' && rawCanonicalPath.startsWith('/')
      ? rawCanonicalPath
      : `/reviewers/${cleanSlug}`
  );

  const rawExpertSource = profileRec
    ? ownProp(profileRec, 'expertSource')
    : null;
  const isAutomatedSourceProfile =
    isNonBuiltinRecord(rawExpertSource) &&
    isAutomatedBenchmarkSource({
      sourceKind: ownProp(rawExpertSource, 'sourceKind') as
        string | null | undefined,
      domain: ownProp(rawExpertSource, 'domain') as string | null | undefined,
      slug: (ownProp(rawExpertSource, 'slug') ?? cleanSlug) as
        string | null | undefined,
    });

  const profileKindRaw = profileRec ? ownProp(profileRec, 'profileKind') : '';
  const profileKindLabel = isAutomatedSourceProfile
    ? formatAutomatedBenchmarkScoreLabel(locale)
    : formatReviewerProfileKindLabel(profileKindRaw);
  const tierLabel = formatReviewerTierLabel(
    profileRec ? ownProp(profileRec, 'rankTier') : 'bronze'
  );
  const rawLevel = profileRec ? ownProp(profileRec, 'level') : 1;
  const level =
    typeof rawLevel === 'number' && Number.isFinite(rawLevel) && rawLevel > 0
      ? Math.trunc(rawLevel)
      : 1;
  const rawTrustXp = profileRec ? ownProp(profileRec, 'trustXp') : 0;
  const trustXp =
    typeof rawTrustXp === 'number' &&
    Number.isFinite(rawTrustXp) &&
    rawTrustXp >= 0
      ? Math.trunc(rawTrustXp)
      : 0;
  const identityLabel = formatReviewerIdentityLabel(
    profileRec ? ownProp(profileRec, 'identityLevelKey') : 'unverified'
  );
  const rawWeightVerified = profileRec
    ? ownProp(profileRec, 'reviewWeightVerified')
    : null;
  const rawWeightStandard = profileRec
    ? ownProp(profileRec, 'reviewWeightStandard')
    : null;
  const weightVerified =
    typeof rawWeightVerified === 'number' &&
    Number.isFinite(rawWeightVerified) &&
    rawWeightVerified > 0
      ? rawWeightVerified.toFixed(1)
      : null;
  const weightStandard =
    typeof rawWeightStandard === 'number' &&
    Number.isFinite(rawWeightStandard) &&
    rawWeightStandard > 0
      ? rawWeightStandard.toFixed(1)
      : null;
  const bio = escapeMarkdownText(
    profileRec ? ownProp(profileRec, 'bio') : '',
    400
  );
  const memberSince = sanitizeMarkdownPlain(
    profileRec ? ownProp(profileRec, 'createdAt') : '',
    32
  );

  const lines: string[] = [
    isAutomatedSourceProfile
      ? `# ${displayName} - ${formatAutomatedBenchmarkScoreLabel(locale)}`
      : `# ${displayName} - Rate Reviewer Profile`,
    '',
    `Canonical URL: ${canonicalUrl}`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    isAutomatedSourceProfile ? '## Benchmark Summary' : '## Reviewer Summary',
    '',
    `- Profile Kind: ${escapeMarkdownText(profileKindLabel, 48)}`,
    `- Rank: ${escapeMarkdownText(tierLabel, 32)} (Level ${level})`,
    `- Trust XP: ${formatRatingCount(trustXp, locale)}`,
    `- Identity Verification: ${escapeMarkdownText(identityLabel, 48)}`,
  ];

  if (weightVerified && weightStandard) {
    lines.push(
      `- Review Weight Multiplier: ${weightVerified}x verified / ${weightStandard}x standard`
    );
  }
  if (memberSince) {
    lines.push(`- Member Since: ${escapeMarkdownText(memberSince, 32)}`);
  }
  if (bio) {
    lines.push(`- Bio: ${bio}`);
  }
  lines.push(
    '',
    'All ratings across Rate are displayed strictly on the 5-star scale (`★ X.X/5`).',
    ''
  );

  const rawMemberStats = profileRec ? ownProp(profileRec, 'memberStats') : null;
  if (isNonBuiltinRecord(rawMemberStats)) {
    const readStat = (key: string): number => {
      const val = ownProp(rawMemberStats, key);
      return typeof val === 'number' && Number.isFinite(val) && val >= 0
        ? Math.trunc(val)
        : 0;
    };
    const realReviews = readStat('realReviews');
    const verifiedOrders = readStat('verifiedOrders');
    const helpfulVotes = readStat('helpfulVotes');
    const extensionPrices = readStat('extensionPrices');
    if (
      profileKindRaw !== 'external_expert' ||
      realReviews > 0 ||
      verifiedOrders > 0 ||
      helpfulVotes > 0 ||
      extensionPrices > 0
    ) {
      lines.push(
        '## Member Activity',
        '',
        `- Published Authentic Reviews: ${formatRatingCount(realReviews, locale)}`,
        `- Verified Purchase Orders: ${formatRatingCount(verifiedOrders, locale)}`,
        `- Helpful Votes Received: ${formatRatingCount(helpfulVotes, locale)}`,
        `- Extension Price Verifications: ${formatRatingCount(extensionPrices, locale)}`,
        ''
      );
    }
  }

  if (isNonBuiltinRecord(rawExpertSource)) {
    const sourceName = escapeMarkdownText(
      ownProp(rawExpertSource, 'name'),
      100
    );
    const sourceDomain = escapeMarkdownText(
      ownProp(rawExpertSource, 'domain'),
      120
    );
    const sourceKind = escapeMarkdownText(
      ownProp(rawExpertSource, 'sourceKind'),
      40
    );
    const rawCitations = ownProp(rawExpertSource, 'citationCount');
    const citationCount =
      typeof rawCitations === 'number' &&
      Number.isFinite(rawCitations) &&
      rawCitations >= 0
        ? Math.trunc(rawCitations)
        : 0;
    const rawLabWeight = ownProp(rawExpertSource, 'labWeightMultiplier');
    const labWeight =
      typeof rawLabWeight === 'number' &&
      Number.isFinite(rawLabWeight) &&
      rawLabWeight > 0
        ? rawLabWeight.toFixed(1)
        : null;
    const rawCatCount = ownProp(rawExpertSource, 'categoryCount');
    const categoryCount =
      typeof rawCatCount === 'number' &&
      Number.isFinite(rawCatCount) &&
      rawCatCount >= 0
        ? Math.trunc(rawCatCount)
        : 0;
    lines.push(
      isAutomatedSourceProfile
        ? '## Automated Benchmark Metadata'
        : '## Expert Publication Metadata',
      ''
    );
    if (sourceName) {
      lines.push(
        isAutomatedSourceProfile
          ? `- Benchmark Model: ${sourceName}`
          : `- Publication: ${sourceName}`
      );
    }
    if (sourceDomain) lines.push(`- Verified Domain: ${sourceDomain}`);
    if (sourceKind) lines.push(`- Source Kind: ${sourceKind}`);
    if (isAutomatedSourceProfile) {
      lines.push(`- Methodology URL: ${AUTOMATED_BENCHMARK_METHODOLOGY_URL}`);
    }
    lines.push(
      isAutomatedSourceProfile
        ? `- Indexed Benchmark Scores: ${formatRatingCount(citationCount, locale)}`
        : `- Indexed Citations: ${formatRatingCount(citationCount, locale)}`
    );
    if (labWeight && !isAutomatedSourceProfile) {
      lines.push(`- Lab Weight Multiplier: ${labWeight}x`);
    }
    if (categoryCount > 0) {
      lines.push(
        `- Categories Covered: ${formatRatingCount(categoryCount, locale)}`
      );
    }
    lines.push('');
  }

  const rawAchievements = safeDenseArray(
    profileRec ? ownProp(profileRec, 'achievements') : undefined,
    24
  );
  const unlockedAchievements: Array<{ title: string; xpBonus: number }> = [];
  for (const ach of rawAchievements) {
    if (!isNonBuiltinRecord(ach)) continue;
    if (ownProp(ach, 'unlocked') !== true) continue;
    const title = escapeMarkdownText(ownProp(ach, 'title'), 80);
    if (!title) continue;
    const rawBonus = ownProp(ach, 'xpBonus');
    const xpBonus =
      typeof rawBonus === 'number' && Number.isFinite(rawBonus) && rawBonus >= 0
        ? Math.trunc(rawBonus)
        : 0;
    unlockedAchievements.push({ title, xpBonus });
    if (unlockedAchievements.length >= 12) break;
  }
  if (unlockedAchievements.length > 0) {
    lines.push('## Unlocked Achievements', '');
    for (const ach of unlockedAchievements) {
      lines.push(
        ach.xpBonus > 0
          ? `- ${ach.title} (+${formatRatingCount(ach.xpBonus, locale)} XP)`
          : `- ${ach.title}`
      );
    }
    lines.push('');
  }

  const rawReviews = safeDenseArray(
    profileRec ? ownProp(profileRec, 'recentReviews') : undefined,
    10
  );
  const cleanReviews: Array<{
    title: string;
    href: string | null;
    ratingText: string;
    verified: string;
    helpful: number;
    excerpt: string;
  }> = [];
  for (const rev of rawReviews) {
    if (!isNonBuiltinRecord(rev)) continue;
    const title = escapeMarkdownText(ownProp(rev, 'targetTitle'), 140);
    if (!title) continue;
    const rawHref = ownProp(rev, 'targetHref');
    const href = safeRateInternalTableUrl(rawHref);
    const rawRating5 = ownProp(rev, 'rating5');
    const ratingText = formatMarkdownStars5(
      typeof rawRating5 === 'number' ? rawRating5 : null,
      locale
    );
    const verifiedPurchase = ownProp(rev, 'verifiedPurchase') === true;
    const verifiedLabel = escapeMarkdownText(ownProp(rev, 'verifiedLabel'), 40);
    const verified = verifiedPurchase
      ? verifiedLabel || 'Verified Purchase'
      : 'Standard';
    const rawHelpful = ownProp(rev, 'helpfulCount');
    const helpful =
      typeof rawHelpful === 'number' &&
      Number.isFinite(rawHelpful) &&
      rawHelpful >= 0
        ? Math.trunc(rawHelpful)
        : 0;
    const excerpt = escapeMarkdownText(ownProp(rev, 'body'), 180);
    cleanReviews.push({
      title,
      href,
      ratingText,
      verified,
      helpful,
      excerpt,
    });
  }

  if (cleanReviews.length > 0) {
    lines.push(
      '## Recent Authentic Reviews',
      '',
      '| Item | Rating | Verification | Helpful | Summary |',
      '| --- | --- | --- | --- | --- |'
    );
    for (const rev of cleanReviews) {
      const itemCell = rev.href ? `[${rev.title}](${rev.href})` : rev.title;
      lines.push(
        `| ${itemCell} | ${rev.ratingText} | ${rev.verified} | ${formatRatingCount(rev.helpful, locale)} | ${rev.excerpt || '-'} |`
      );
    }
    lines.push('');
  }

  const rawExpertScores = safeDenseArray(
    profileRec ? ownProp(profileRec, 'recentExpertScores') : undefined,
    10
  );
  const cleanExpertScores: Array<{
    title: string;
    href: string | null;
    ratingText: string;
    sourceUrl: string | null;
    sourceDomain: string | null;
    variantNote: string | null;
    publishedAt: string | null;
  }> = [];
  for (const entry of rawExpertScores) {
    if (!isNonBuiltinRecord(entry)) continue;
    const title = escapeMarkdownText(ownProp(entry, 'targetTitle'), 140);
    if (!title) continue;
    const rawHref = ownProp(entry, 'targetHref');
    const href = safeRateInternalTableUrl(rawHref);
    const ratingText = formatExpertMarkdownStars(
      ownProp(entry, 'score10'),
      locale
    );
    const sourceUrl = safeMarkdownExternalUrl(ownProp(entry, 'sourceUrl'));
    const sourceDomain =
      escapeMarkdownText(ownProp(entry, 'sourceDomain'), 80) || null;
    const variantNote =
      escapeMarkdownText(ownProp(entry, 'testedVariantNote'), 120) || null;
    const publishedAt =
      escapeMarkdownText(ownProp(entry, 'publishedAt'), 32) || null;
    cleanExpertScores.push({
      title,
      href,
      ratingText,
      sourceUrl,
      sourceDomain,
      variantNote,
      publishedAt,
    });
  }

  if (cleanExpertScores.length > 0) {
    const autoColHeader = formatAutomatedBenchmarkScoreLabel(locale);
    const autoLinkLabel = formatAutomatedBenchmarkMethodologyLabel(locale);
    lines.push(
      isAutomatedSourceProfile
        ? '## Recent Automated Benchmark Scores'
        : '## Recent Expert Evaluations',
      '',
      isAutomatedSourceProfile
        ? `| Item | ${autoColHeader} | Methodology | Variant / Note | Published |`
        : '| Item | Expert Rating | Source | Variant / Note | Published |',
      '| --- | --- | --- | --- | --- |'
    );
    for (const entry of cleanExpertScores) {
      const itemCell = entry.href
        ? `[${entry.title}](${entry.href})`
        : entry.title;
      const sourceCell = isAutomatedSourceProfile
        ? `[${autoLinkLabel}](${AUTOMATED_BENCHMARK_METHODOLOGY_URL})`
        : entry.sourceUrl && entry.sourceDomain
          ? `[${entry.sourceDomain}](${entry.sourceUrl})`
          : entry.sourceUrl
            ? `[Source](${entry.sourceUrl})`
            : entry.sourceDomain || '-';
      lines.push(
        `| ${itemCell} | ${entry.ratingText} | ${sourceCell} | ${entry.variantNote || '-'} | ${entry.publishedAt || '-'} |`
      );
    }
    lines.push('');
  }

  lines.push(
    '## Related Links',
    '',
    `- [${displayName} Profile](${canonicalUrl})`,
    `- [Community Review Requests](${CANONICAL_RATE_ORIGIN}/requests)`,
    `- [Category Leaderboard](${CANONICAL_RATE_ORIGIN}/leaderboard)`,
    `- [Concise AI Guide](${CANONICAL_RATE_ORIGIN}/llms.txt)`,
    ''
  );

  return finalizeMarkdown(lines);
}
