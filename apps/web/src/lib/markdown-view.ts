import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getRatingCriteria, plausibleOffers } from '@repo/shared-data/rules';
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
  formatProductDisplayTitle,
  localizedDealProductName,
} from '@/lib/product-display-title';
import { isOfferCurrent } from '@/lib/product-market-stats';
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
  resolveListingPriceCurrency,
} from '@/lib/rate-domain-core';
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
import { computeBusinessAggregateRating } from '@/lib/business-seo';
import { safeExternalHttpUrl, type AggregateRatingJsonLdNode } from '@/lib/seo';
import { listingCountForSaleState, saleStateOfMaster } from '@/lib/sale-state';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
} from '@/server/rate/deals';

export const CANONICAL_RATE_ORIGIN = 'https://rate.vn';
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

/**
 * RFC 9110 media-type `q` parser returning `true` ONLY when `text/markdown` is
 * explicitly present with `q > 0` and strictly greater than explicit `text/html`
 * quality. Wildcards (`*\/*`, `text\/*`) never match `text/markdown`.
 */
export function prefersMarkdownAccept(acceptHeader: string | null): boolean {
  if (typeof acceptHeader !== 'string' || acceptHeader.length === 0) {
    return false;
  }
  if (!acceptHeader.toLowerCase().includes('text/markdown')) {
    return false;
  }

  let markdownQ = -1;
  let htmlQ: number | null = null;

  for (const rawRange of acceptHeader.slice(0, 2048).split(',')) {
    const trimmed = rawRange.trim();
    if (!trimmed) continue;
    const [rawType, ...params] = trimmed.split(';');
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

const SUPPORTED_MARKDOWN_LOCALES = new Set<SupportedRateLocale>([
  'vi',
  'en',
  'cs',
]);

/**
 * RFC 9110 `Accept-Language` q-weight parser used ONLY for `Accept: text/markdown`
 * negotiation when no `NEXT_LOCALE` cookie is set. Matches primary subtags
 * (e.g. `en-US` -> `'en'`, `cs-CZ` -> `'cs'`, `vi-VN` -> `'vi'`), ignores `q=0`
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

const STATIC_NEGOTIABLE_PATHS = new Set([
  '/',
  '/businesses',
  '/categories',
  '/deals',
  '/inspect',
  '/leaderboard',
  '/merchants',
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
  '/chains',
  '/forgot-password',
  '/login',
  '/privacy',
  '/register',
  '/requests',
  '/rewards',
  '/terms-of-service',
  '/terms-of-services',
  '/two-factor-auth',
  '/watchlist',
]);

const KNOWN_HTML_ONLY_DYNAMIC_PREFIXES = new Set(['reviewers', 'chains']);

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
 * `/merchants`, `/merchants/{slug}`, `/compare`, `/compare/{versus}`,
 * `/developers`, `/faq`, `/about-us`, `/privacy-policy`, `/terms`, `/contact-us`,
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

const MARKDOWN_UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const MARKDOWN_ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MARKDOWN_URL_DISALLOWED_RE = /[\s\p{Cc}\p{Cf}<>[\]()\\`|*]/u;
const MARKDOWN_UNSAFE_FORMAT_CHAR_RE = /(?!\u200D)\p{Cf}/gu;
const MAX_MARKDOWN_EXTERNAL_URL_LENGTH = 500;
const IPV4_QUAD_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const MAX_PLACE_CUSTOM_FIELD_ROWS = 16;
const MAX_PLACE_RELATIONS = 8;
const MAX_PLACE_RELATIONS_PER_ROLE = 4;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    // Touch getPrototypeOf so revoked Proxies fail closed without throwing.
    Object.getPrototypeOf(value);
    return true;
  } catch {
    return false;
  }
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

function safeMarkdownExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_MARKDOWN_EXTERNAL_URL_LENGTH ||
    stripLoneUtf16Surrogates(trimmed) !== trimmed ||
    MARKDOWN_URL_DISALLOWED_RE.test(trimmed) ||
    trimmed.includes('~~')
  ) {
    return null;
  }
  let fullSerialized: string;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (isNonGlobalIpv4Host(host)) {
      return null;
    }
    fullSerialized = parsed.toString();
  } catch {
    return null;
  }
  if (
    !fullSerialized ||
    fullSerialized.length > MAX_MARKDOWN_EXTERNAL_URL_LENGTH ||
    stripLoneUtf16Surrogates(fullSerialized) !== fullSerialized ||
    MARKDOWN_URL_DISALLOWED_RE.test(fullSerialized) ||
    fullSerialized.includes('~~')
  ) {
    return null;
  }
  const safe = safeExternalHttpUrl(trimmed);
  if (!safe || safe !== fullSerialized) {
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
  } else if (isPlainRecord(rawRelations)) {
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
    if (!isPlainRecord(rel)) continue;
    const rawRelType = ownProp(rel, 'relation_type');
    if (
      typeof rawRelType !== 'string' ||
      !Object.prototype.hasOwnProperty.call(PLACE_RELATION_LABELS, rawRelType)
    ) {
      continue;
    }
    const label = PLACE_RELATION_LABELS[rawRelType]!;
    const rawItem = ownProp(rel, 'item');
    if (!isPlainRecord(rawItem)) continue;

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
  const safePlaceDetail = isPlainRecord(options.placeDetail)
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
  const rawCustomFields = isPlainRecord(rawSpecs)
    ? ownProp(rawSpecs, 'custom_fields')
    : undefined;
  let customFallbackStarRating: number | null = null;
  if (facts.safeStarRating === null && isPlainRecord(rawCustomFields)) {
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

  if (isPlainRecord(rawCustomFields)) {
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

export function safeRateCanonicalUrl(pathOrUrl: string): string {
  const clean = sanitizeMarkdownPlain(pathOrUrl, 300).replace(/[\s<>()]/g, '');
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
    '# Rate.vn - Verified Price Truth & 6-Axis Review Trust Platform',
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
      const stars = formatExpertMarkdownStars(deal.jreviewsScore10, locale);
      lines.push(
        `- [${title}](${url}) - ${priceStr} (${escapeMarkdownText(deal.merchantName, 80)}, ${escapeMarkdownText(deal.platform, 32)}, Expert: ${stars})`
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
    `- MCP Server (Streamable HTTP): ${CANONICAL_RATE_ORIGIN}/api/mcp`,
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
}

export function renderDealsMarkdown(input: RenderDealsMarkdownInput): string {
  const locale = normalizeRateLocale(input.locale);
  const { radar } = input;
  const observedAt = sanitizeMarkdownPlain(
    input.observedAt || radar.generatedAt,
    64
  );

  const lines: string[] = [
    '# Rate.vn - Cross-Platform Deal Radar',
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/deals`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Radar Summary',
    '',
    `- Category Filter: ${escapeMarkdownText(radar.categoryFilter, 64)}`,
    `- Platform Filter: ${escapeMarkdownText(radar.platformFilter, 64)}`,
    `- Product Clusters Analyzed: ${formatRatingCount(radar.totalClustersAnalyzed, locale)}`,
    `- Offers Audited: ${formatRatingCount(radar.totalOffersAnalyzed, locale)}`,
    `- Merchants Audited: ${formatRatingCount(radar.totalMerchantsAnalyzed, locale)}`,
    `- Genuine Deals Found: ${radar.genuineDeals.length}`,
    `- Fake Sale Traps Flagged: ${radar.fakeSaleTraps.length}`,
    '',
  ];

  const deals = radar.genuineDeals.slice(0, 15);
  lines.push('## Genuine Deals', '');
  if (deals.length === 0) {
    lines.push('No genuine deals matched the current filters.', '');
  } else {
    lines.push(
      '| Product | Platform | Seller | Current Price | Market Median | Savings | Expert Rating |',
      '| --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const deal of deals) {
      const title = escapeMarkdownText(
        localizedDealProductName(deal, locale),
        100
      );
      const url = safeRateCanonicalUrl(deal.productHref);
      const seller = `${escapeMarkdownText(deal.merchantName, 60)}${deal.isOfficialMall ? ' (Official)' : ''}`;
      const price = formatListingPrice(deal.priceCurrent, 'VND', locale, {
        categorySlug: deal.categorySlug,
      });
      const median = formatListingPrice(deal.marketMedianPrice, 'VND', locale, {
        categorySlug: deal.categorySlug,
      });
      const savings = `${formatPlainPercent(Math.round(deal.savingsVsMedianPct * 10) / 10, locale)}%`;
      const stars = formatExpertMarkdownStars(deal.jreviewsScore10, locale);
      lines.push(
        `| [${title}](${url}) | ${escapeMarkdownText(deal.platform, 32)} | ${seller} | ${price} | ${median} | ${savings} | ${stars} |`
      );
    }
    lines.push('');
  }

  const traps = radar.fakeSaleTraps.slice(0, 5);
  if (traps.length > 0) {
    lines.push('## Fake Sale Traps Flagged', '');
    for (const trap of traps) {
      const title = escapeMarkdownText(
        localizedDealProductName(trap, locale),
        120
      );
      const url = safeRateCanonicalUrl(trap.productHref);
      const currentPrice = formatListingPrice(
        trap.priceCurrent,
        'VND',
        locale,
        {
          categorySlug: trap.categorySlug,
        }
      );
      const medianPrice = formatListingPrice(
        trap.marketMedianPrice,
        'VND',
        locale,
        { categorySlug: trap.categorySlug }
      );
      lines.push(
        `- [${title}](${url}) on ${escapeMarkdownText(trap.platform, 32)} (${escapeMarkdownText(trap.merchantName, 60)}): ${currentPrice} vs market median ${medianPrice} (claimed ${Math.round(trap.claimedDiscountPct)}% off)`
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
    `# Rate.vn Leaderboard - ${escapeMarkdownText(category, 64)}`,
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
    lines.push(
      '| Rank | Item | User Rating | Expert Rating | Floor Price | Sellers |',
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
        `| ${row.rank} | [${displayName}](${url}) | ${userStars} | ${expertStars} | ${priceText} | ${row.merchantCount} |`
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
  } else if (isPlainRecord(itemSlugs)) {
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
  const locale = normalizeRateLocale(input.locale);
  const observedAt = sanitizeMarkdownPlain(input.observedAt, 64);
  const category = input.categorySlug;

  const dedupedItems: Array<{ product: ItemCatalogRow; targetSlug: string }> =
    [];
  const seenCanonicalTargets = new Set<string>();
  for (const product of input.products) {
    const catSlug = getMasterProductCategorySlug(product);
    const rowItemSlug = readSafeMarkdownItemSlug(product.item_slug);
    const mappedItemSlug =
      rowItemSlug ?? readMappedItemSlug(product.slug, input.itemSlugs);
    const targetSlug =
      mappedItemSlug ?? readSafeMarkdownItemSlug(product.slug) ?? '';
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
    `# Rate.vn Category - ${escapeMarkdownText(category, 64)}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/${category}`,
    `Category: ${category}`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(typeof input.totalCount === 'number'
      ? [
          `Total Published Items: ${formatRatingCount(input.totalCount, locale)}`,
        ]
      : []),
    '',
    '## Published Items',
    '',
  ];

  if (dedupedItems.length === 0) {
    lines.push('No published items in this category yet.', '');
  } else {
    lines.push(
      '| Item | Brand | User Rating | Expert Rating | Floor Price | Sellers |',
      '| --- | --- | --- | --- | --- | --- |'
    );
    for (const { product, targetSlug } of dedupedItems) {
      const catSlug = getMasterProductCategorySlug(product);
      const displayName = escapeMarkdownText(
        formatProductDisplayTitle(product, locale, { categorySlug: catSlug }),
        110
      );
      const url = safeRateCanonicalUrl(
        getMasterProductHref({ ...product, slug: targetSlug })
      );
      const userVal = resolveCompareEffectiveUserRating(product);
      const userStars = formatMarkdownStars5(userVal, locale);
      const expertStars = formatExpertMarkdownStars(
        product.expert_rating,
        locale
      );
      const currency = resolveListingPriceCurrency({
        master: product,
        categorySlug: catSlug,
      });
      const minPrice = Number(product.min_price);
      const priceText =
        Number.isFinite(minPrice) && minPrice > 0
          ? formatListingPrice(minPrice, currency, locale, {
              categorySlug: catSlug,
            })
          : 'N/A';
      lines.push(
        `| [${displayName}](${url}) | ${escapeMarkdownText(product.brand, 48) || '-'} | ${userStars} | ${expertStars} | ${priceText} | ${product.merchant_count ?? 0} |`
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
  variants?: ReadonlyArray<{
    slug: string;
    variantKey?: string | null;
    label: string;
    minPrice?: number | null;
  }>;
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
  const currentOffers = denseOffers.filter((o) => isOfferCurrent(o));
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

  lines.push(
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    '',
    '## Ratings (5-Star Scale)',
    '',
    `- Buyer Rating (Bayesian): ${userStars} (${formatRatingCount(authenticReviews, locale)} reviews)`,
    `- Expert Rating: ${expertStars}`
  );

  const criteriaObj: unknown = ownProp(product, 'criteria_scores');
  if (isPlainRecord(criteriaObj)) {
    const criterionMeta = new Map(
      getRatingCriteria(categorySlug).map((c) => [c.key, c.label[locale]])
    );
    const activeKeys = categoryCriteriaForSlug(categorySlug);
    for (const key of activeKeys) {
      const entry = ownProp(criteriaObj, key);
      let rawScore = NaN;
      if (typeof entry === 'number') {
        rawScore = entry;
      } else if (isPlainRecord(entry)) {
        const ownScore = ownProp(entry, 'score');
        rawScore =
          typeof ownScore === 'number'
            ? ownScore
            : typeof ownScore === 'string' && ownScore.trim()
              ? Number(ownScore)
              : NaN;
      }
      if (Number.isFinite(rawScore) && rawScore > 0 && rawScore <= 5) {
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

  const hasLowestEverPrice =
    input.priceHistory?.lowestEverPrice != null &&
    input.priceHistory.lowestEverPrice > 0;
  const hasActiveRadarVerdict = Boolean(
    input.radarSignal && input.radarSignal.verdict !== 'none'
  );
  const showPriceTruthSection =
    !isPlace ||
    sortedOffers.length > 0 ||
    hasLowestEverPrice ||
    hasActiveRadarVerdict;

  if (showPriceTruthSection) {
    lines.push('## Price Truth & Verified Offers', '');
    const floorPrice =
      sortedOffers[0]?.price_current ??
      (Number(product.min_price) > 0 ? Number(product.min_price) : null);
    const ceilingPrice =
      sortedOffers.length > 0
        ? sortedOffers[sortedOffers.length - 1]!.price_current
        : Number(product.max_price) > 0
          ? Number(product.max_price)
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
      if (!isPlainRecord(v)) continue;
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
  if (isPlainRecord(keySpecs)) {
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
    `| Expert Rating | ${formatExpertMarkdownStars(scoreA.expertScore10, locale)} | ${formatExpertMarkdownStars(scoreB.expertScore10, locale)} |`,
    `| Combined Score | ${formatMarkdownStars5(scoreA.combinedScore5, locale)} | ${formatMarkdownStars5(scoreB.combinedScore5, locale)} |`,
    `| Verified Floor Price | ${priceA} | ${priceB} |`,
    `| Verified Sellers | ${scoreA.merchantCount} | ${scoreB.merchantCount} |`,
    `| Authentic Reviews | ${formatRatingCount(scoreA.authenticReviewCount, locale)} | ${formatRatingCount(scoreB.authenticReviewCount, locale)} |`,
  ];

  const criteriaMeta = new Map(
    getRatingCriteria(categorySlug).map((c) => [c.key, c.label[locale]])
  );
  for (const key of categoryCriteriaForSlug(categorySlug)) {
    const valA = scoreA.categoryCriteria[key] ?? null;
    const valB = scoreB.categoryCriteria[key] ?? null;
    if (valA !== null || valB !== null) {
      const label = escapeMarkdownText(criteriaMeta.get(key) ?? key, 48);
      lines.push(
        `| ${label} | ${formatMarkdownStars5(valA, locale)} | ${formatMarkdownStars5(valB, locale)} |`
      );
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
    '# Rate.vn - Verified Merchants Directory',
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
  const title = escapeMarkdownText(options.title, 200) || 'Rate.vn Developers';
  const subtitle = escapeMarkdownText(options.subtitle, 600);

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/developers`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(subtitle ? ['', subtitle] : []),
    '',
    '## Public APIs & AI Discovery (Rate.vn API & Rate.vn MCP Server)',
    '',
    `- Rate.vn API (REST v1 Base): ${CANONICAL_RATE_ORIGIN}/api/v1/rate`,
    `- OpenAPI 3.1.0 Specification: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
    `- API Catalog (RFC 9727): ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
    `- Rate.vn MCP Server (Streamable HTTP): ${CANONICAL_RATE_ORIGIN}/api/mcp`,
    `- MCP Server Card: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Full AI Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
    '',
    '## Content Negotiation & Localization',
    '',
    '- HTTP Content Negotiation (`Accept: text/markdown`): Negotiable public routes (`/`, `/businesses`, `/businesses/{slug}`, `/deals`, `/inspect`, `/leaderboard`, `/merchants`, `/merchants/{slug}`, `/compare`, `/compare/{versus}`, `/developers`, `/faq`, `/about-us`, `/privacy-policy`, `/contact-us`, `/{category}`, `/{category}/{slug}`) serve `text/markdown; charset=utf-8` with `Vary: Accept, Accept-Language`, `Content-Signal`, `X-Markdown-Tokens`, and canonical `Link` headers (direct `/api/v1/rate/markdown` requests retain `X-Robots-Tag: noindex`). Nonexistent paths requested with `Accept: text/markdown` return HTTP 404 `text/markdown; charset=utf-8` with discovery links.',
    `- Direct Markdown Endpoint: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/markdown?path={route}&locale=vi|en|cs`,
    '- Supported Locales: `?locale=vi|en|cs` (`vi` default, `en`, `cs`).',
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
    'Rate.vn Product & Service Comparison Hub';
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
    `- MCP Tool (\`compare_devices_by_use_case\`): POST ${CANONICAL_RATE_ORIGIN}/api/mcp`,
    `- MCP Server Card: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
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
    `- OpenAPI 3.1.0 Specification: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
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
    'Rate.vn URL & Fake-Discount Inspector';
  const subtitle = escapeMarkdownText(options.subtitle, 600);

  const lines: string[] = [
    `# ${title}`,
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/inspect`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    ...(subtitle ? ['', subtitle] : []),
    '',
    '## Programmatic URL Inspection for AI Agents',
    '',
    `- REST URL Audit Endpoint: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/inspect?url=<encoded_listing_url>`,
    `- MCP Tool (\`audit_listing_url\`): POST ${CANONICAL_RATE_ORIGIN}/api/mcp`,
    `- MCP Server Card: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
    `- Direct Markdown Endpoint: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/markdown?path=/inspect&locale=${locale}`,
    '',
    '## Price Truth, Fake-Discount & 5-Star Rating Policy',
    '',
    '- Audits listing URLs across 22 supported Vietnamese marketplaces and retail chains by comparing live selling prices against recorded historical medians and all-time lows rather than seller-declared strikethrough prices.',
    '- Flags inflated original list prices, accessory bait listings, DOSafe seller scam risk, and 6-axis Review Trust Model v2 noise filtering.',
    '- All user-facing ratings (buyer, expert, criteria, and combined scores) are strictly normalized and displayed on the 5-star scale (`1-5` stars, formatted as `★ X.X/5`).',
    '',
    '## AI Discovery & APIs',
    '',
    `- OpenAPI 3.1.0 Specification: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
    `- API Catalog (RFC 9727): ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Full AI Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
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
  const title = escapeMarkdownText(options.title, 200) || 'Rate.vn FAQ';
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
    `- [About Rate.vn](${CANONICAL_RATE_ORIGIN}/about-us)`,
    `- [Developers & REST API v1](${CANONICAL_RATE_ORIGIN}/developers)`,
    `- [Rate.vn Home](${CANONICAL_RATE_ORIGIN}/)`,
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
  const title = escapeMarkdownText(options.title, 200) || 'About Rate.vn';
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
    `- [FAQ](${CANONICAL_RATE_ORIGIN}/faq)`,
    `- [Developers & REST API v1](${CANONICAL_RATE_ORIGIN}/developers)`,
    `- [Verified Merchants Directory](${CANONICAL_RATE_ORIGIN}/merchants)`,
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
    `- [About Rate.vn](${CANONICAL_RATE_ORIGIN}/about-us)`,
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
    `- [About Rate.vn](${CANONICAL_RATE_ORIGIN}/about-us)`,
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
      'The requested Rate.vn page or entity could not be found. It may have moved, been removed, or never existed.',
    '',
    '## AI Discovery & Canonical Endpoints',
    '',
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Full AI Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
    `- XML Sitemap: ${CANONICAL_RATE_ORIGIN}/sitemap.xml`,
    `- Rate.vn API & MCP Developers Portal: ${CANONICAL_RATE_ORIGIN}/developers`,
    `- OpenAPI 3.1.0 Specification: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
    `- MCP Server Card: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
    `- API Catalog (RFC 9727): ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
    `- Verified Businesses Directory: ${CANONICAL_RATE_ORIGIN}/businesses`,
    `- Verified Merchants Directory: ${CANONICAL_RATE_ORIGIN}/merchants`,
    `- Rate.vn Home: ${CANONICAL_RATE_ORIGIN}/`,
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
    '# Rate.vn - Verified Businesses Directory',
    '',
    `Canonical URL: ${CANONICAL_RATE_ORIGIN}/businesses`,
    `Locale: ${locale}`,
    `Observed At: ${observedAt}`,
    `Published Businesses: ${formatRatingCount(totalCount, locale)}`,
    '',
    'Verified brands, retailers, service providers, and organizations on Rate.vn with domain-checked identities and approved catalog listings. All ratings across Rate.vn are displayed strictly on the 5-star scale (`★ X.X/5`).',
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
    `- OpenAPI 3.1.0 Specification: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    ''
  );

  return finalizeMarkdown(lines);
}

function formatBusinessListingStars5(
  listing: PublicBusinessListing,
  locale: SupportedRateLocale
): string {
  const authenticCount =
    typeof listing.authentic_review_count === 'number' &&
    Number.isFinite(listing.authentic_review_count) &&
    listing.authentic_review_count > 0
      ? Math.trunc(listing.authentic_review_count)
      : 0;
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
      const authenticReviewCount =
        typeof listing.authentic_review_count === 'number' &&
        Number.isFinite(listing.authentic_review_count) &&
        listing.authentic_review_count > 0
          ? Math.trunc(listing.authentic_review_count)
          : 0;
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
    `- [Rate.vn Developers & API](${CANONICAL_RATE_ORIGIN}/developers)`,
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
  const safeInput = isPlainRecord(input) ? input : null;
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
    ) || 'Rate.vn - Categories Directory';
  const subtitle =
    escapeMarkdownText(
      safeInput ? ownProp(safeInput, 'subtitle') : undefined,
      500
    ) ||
    'All active product, service, and place review categories tracked on Rate.vn with 5-star ratings and verified price history.';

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
    if (!isPlainRecord(item)) continue;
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
    'All ratings across Rate.vn are displayed strictly on the 5-star scale (`★ X.X/5`).',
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
