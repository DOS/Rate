import 'server-only';
import { createHash } from 'node:crypto';
import { cache } from 'react';
import { sitemapRowsByItem } from '@/lib/item-directory';
import {
  getCachedExpertCitationCountsBatch,
  getPublishedExpertCitationCountsBatch,
  type ExpertCitationCountsBatchParams,
  type ExpertCitationCountsBatchResult,
} from './expert-citation-counts';
import {
  getItemBrandFacets,
  getItemCount,
  getCachedItemLinksForMasters,
  getItemSlugByVariantSlug,
} from './item-directory';
import {
  buildCanonicalMasterHrefs,
  canonicalizeMasterRouteHrefs,
} from '../../lib/item-page';
import { isOfferNonNew } from '../../lib/product-market-stats';
import {
  canonicalizeBranchSiblingHrefs,
  sanitizePlaceBranchGroupKey,
} from '../../lib/place-details';
import { getCachedItemBySlug } from './item-route';
import {
  getCachedItemRelations,
  getCachedCategoryRelationFacets,
  getItemIdsByRelationFilters,
} from '../../lib/item-relations';
import {
  getCachedChainBranchCountsBatch,
  getCachedChainBranches,
  getCachedChainSectorFacets,
  getCachedPlaceLocationFacets,
  getChainBranches,
  getChainItemIdsBySector,
  getChainSectorFacets,
  getPlaceItemIdsByLocation,
  getPlaceLocationFacets,
  resolvePublishedChainItemBySlug,
} from '../../lib/chain-branches';
import {
  getBankItemIdsByType,
  getBankProductCountsBatch,
  getBankTypeFacets,
  getCachedBankProductCountsBatch,
  getCachedBankTypeFacets,
} from '../../lib/bank-directory';
import {
  getCachedHostingProviderTypeFacets,
  getCachedProviderServiceCountsBatch,
  getCachedTelecomProviderTypeFacets,
  getHostingProviderItemIdsByType,
  getHostingProviderTypeFacets,
  getProviderServiceCountsBatch,
  getTelecomProviderItemIdsByType,
  getTelecomProviderTypeFacets,
} from '../../lib/service-provider-directory';
import {
  compareMasterProducts as _compareMasterProducts,
  getCategoryDirectoryFacets as _getCategoryDirectoryFacets,
  getCategoryRouteHref,
  getMasterProductBySlug as _getMasterProductBySlug,
  getMasterProductExpertCitations as _getMasterProductExpertCitations,
  getMasterProductSiblings as _getMasterProductSiblings,
  getMasterPlaceDetail as _getMasterPlaceDetail,
  getPlaceBranchSiblings as _getPlaceBranchSiblings,
  getMasterPlaceDetailsBatch as _getMasterPlaceDetailsBatch,
  masterSiblingKeyPrefix,
  getMasterProductCategorySlug,
  getMasterProductHref,
  getMasterProductOffers as _getMasterProductOffers,
  getMasterProductOffersBatch as _getMasterProductOffersBatch,
  getMasterProductPriceHistory as _getMasterProductPriceHistory,
  getMasterProductReviews as _getMasterProductReviews,
  getMasterProductReviewsPage as _getMasterProductReviewsPage,
  HIDE_FAKE_CURSOR_MAX_BATCHES,
  REVIEWS_PAGE_DEFAULT_LIMIT,
  getMasterProductReviewStarCounts as _getMasterProductReviewStarCounts,
  isPublishedMasterProduct as _isPublishedMasterProduct,
  getPublishedMasterProductCategorySlug as _getPublishedMasterProductCategorySlug,
  getMasterProductReviewSummary as _getMasterProductReviewSummary,
  getMasterProducts as _getMasterProducts,
  attachMerchantDiscountAnalysis as _attachMerchantDiscountAnalysis,
  auditMerchantProfileOffers as _auditMerchantProfileOffers,
  getMerchantProfileBase as _getMerchantProfileBase,
  getMerchantProfileById as _getMerchantProfileById,
  getMerchantsList as _getMerchantsList,
  getRatePlatformStats as _getRatePlatformStats,
  getFilteredReviewCountsByMaster as _getFilteredReviewCountsByMaster,
  getSitemapRows as _getSitemapRows,
  inspectProductOrShopUrl as _inspectProductOrShopUrl,
  isCanonicalCategorySlug,
  extractPersistedBreakdown,
  extractProductKeywordFromUrl,
  parseEcommerceUrlOrQuery,
  resolveProductImageUrl,
  stripEcommerceNoiseTokens,
  getCategorySlugMap,
  getRateClient,
  normalizeMasterProductRow,
  attachMasterProductsExpertScoreOrigins,
  RateDataUnavailableError,
  computeJReviewsWeight,
  filterAndSortMerchants,
  type AttachMerchantDiscountAnalysisOptions,
  type MasterProduct,
  type MasterProductFilterParams,
  type MasterProductReviewsPage,
  type MerchantDiscountAnalysisWindow,
  type MerchantListFilterParams,
  type ReviewKeysetCursor,
  type ReviewStarCounts,
  type ReviewStarTier,
  type SitemapRows,
} from '../../lib/rate-api';
import { categorySlugOnly } from '../../lib/rate-domain-core';

export type {
  CanonicalCategorySlug,
  CategoryDirectoryFacets,
  DiscountVerdictType,
  PlaceBranchSibling,
  PlaceDetail,
  PlaceListingSummary,
  MasterProductFilterParams,
  MasterProductPriceHistorySummary,
  MasterProductReviewsPage,
  MerchantListFilterParams,
  MerchantOffer,
  MerchantProductListing,
  MerchantProfileDetail,
  MerchantRiskBreakdown,
  MerchantSummary,
  OfferDiscountAnalysis,
  ParsedEcommerceUrl,
  PriceHistoryPoint,
  RateCategoryItem,
  RatePlatformStats,
  ReviewAnalysisSummary,
  ReviewFlagCategory,
  ReviewItem,
  ReviewKeysetCursor,
  ReviewReportReason,
  ReviewStarCounts,
  ReviewStarTier,
  UrlInspectionResult,
} from '../../lib/rate-api';

export {
  getCachedExpertCitationCountsBatch,
  getPublishedExpertCitationCountsBatch,
  type ExpertCitationCountsBatchParams,
  type ExpertCitationCountsBatchResult,
  getRateClient,
  computeJReviewsWeight,
  extractPersistedBreakdown,
  extractProductKeywordFromUrl,
  filterAndSortMerchants,
  isCanonicalCategorySlug,
  parseEcommerceUrlOrQuery,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  resolveProductImageUrl,
  stripEcommerceNoiseTokens,
  getCachedItemRelations,
  getCachedItemBySlug,
  getCachedCategoryRelationFacets,
  getItemIdsByRelationFilters,
  getCachedChainBranchCountsBatch,
  getCachedChainBranches,
  getCachedChainSectorFacets,
  getCachedPlaceLocationFacets,
  getChainBranches,
  getChainItemIdsBySector,
  getChainSectorFacets,
  getPlaceItemIdsByLocation,
  getPlaceLocationFacets,
  resolvePublishedChainItemBySlug,
  getBankItemIdsByType,
  getBankProductCountsBatch,
  getBankTypeFacets,
  getCachedBankProductCountsBatch,
  getCachedBankTypeFacets,
  getCachedHostingProviderTypeFacets,
  getCachedProviderServiceCountsBatch,
  getCachedTelecomProviderTypeFacets,
  getHostingProviderItemIdsByType,
  getHostingProviderTypeFacets,
  getProviderServiceCountsBatch,
  getTelecomProviderItemIdsByType,
  getTelecomProviderTypeFacets,
};

import {
  RATE_CACHE_TAGS,
  businessCacheTag,
  canonicalizeCacheParams,
  categoryCacheTag,
  isSafeRevalidationPath,
  masterReviewsCacheTag,
  merchantCacheTag,
  productCacheTag,
  resolveRevalidationTargets,
  withRateDataCache,
  type RateCanonicalCacheTag,
  type RateDataCacheOptions,
  type RevalidationTargetsInput,
} from './cache-tags';
import { computeProductRadarSignal } from './deals';
import {
  isMissingSchemaTableError,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import { createLogger } from '@/lib/logger';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';

const log = createLogger('server.rate');

// Next skips Data Cache entries over 2 MB (it warns on each such write and
// stores nothing; in dev it throws). Specifically, Next 16.4.5 checks
// `JSON.stringify(data).length` (UTF-16 code units) on the double-serialized
// wrapped FETCH entry, where `data.body` is already `JSON.stringify(payload)`
// (so quotes and backslashes are escaped a second time). Measuring
// `Buffer.byteLength(JSON.stringify(payload), 'utf8')` with a 1_500_000 budget
// serves as a conservative bound: UTF-8 bytes over-count multibyte Vietnamese
// text relative to UTF-16 code units, while the 597,152 headroom below
// 2 * 1024 * 1024 absorbs wrapper overhead and quote-escaping expansion.
// The unfiltered merchant directory is one entry shared by /, /merchants and
// the APIs. Warn before it gets there, so the cutover to a split cache is
// planned, not discovered as a full directory scan on every request
// (DOS/Rate#488).
const MERCHANT_CACHE_WARN_BYTES = 1_500_000;

export {
  RATE_CACHE_TAGS,
  businessCacheTag,
  canonicalizeCacheParams,
  categoryCacheTag,
  isSafeRevalidationPath,
  merchantCacheTag,
  productCacheTag,
  resolveRevalidationTargets,
  withRateDataCache,
  type RateCanonicalCacheTag,
  type RateDataCacheOptions,
  type RevalidationTargetsInput,
};

/**
 * Dual-Layer Server Data Cache (Audit C3 & Phase 7.3):
 * 1. `React.cache()` deduplicates identical queries within a single SSR render pass
 *    (e.g., `generateMetadata()` + `Page()`).
 * 2. `withRateDataCache()` (`unstable_cache`) persists results across requests with
 *    deterministic cache tags (`rate:products`, `rate:product:<slug>`, `rate:merchants`, etc.)
 *    so `POST /api/v1/rate/revalidate` can surgically invalidate updated entities.
 */
const _getCachedMasterProductsByKey = cache(
  (serializedParams: string, categorySlugKey: string) =>
    withRateDataCache(
      async (rawParams: string) => {
        const parsed = JSON.parse(rawParams) as MasterProductFilterParams;
        return _getMasterProducts(parsed);
      },
      ['rate-master-products', categorySlugKey],
      {
        revalidate: 3600,
        tags: [
          RATE_CACHE_TAGS.PRODUCTS,
          ...(categorySlugKey !== 'all'
            ? [categoryCacheTag(categorySlugKey)]
            : []),
        ],
      }
    )(serializedParams)
);

const SAFE_PRODUCT_SLUG_REGEX = /^[a-z0-9._-]{1,120}$/;
const DISALLOWED_CACHED_IDENTIFIER_TOKEN_REGEX =
  /^(?:null|undefined|nan|none|infinity|-infinity|true|false|__proto__|constructor|prototype|tostring|valueof|hasownproperty)$/i;
const UNSAFE_OBJECT_KEYS_LOWER = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);
const MAX_SANITIZE_DEPTH = 6;
const MAX_SANITIZE_KEYS = 60;
const MAX_SANITIZE_STRING_LENGTH = 8_192;
const MAX_SANITIZE_ARRAY_ITEMS = 5_000;
const MAX_SANITIZE_COLLECTION_ITEMS = 20_000;
const MAX_COMPARE_SLUGS_SCAN = 64;
const ARRAY_INDEX_REGEX = /^(?:0|[1-9]\d*)$/;

function isUnsafeObjectKey(key: string): boolean {
  return (
    typeof key !== 'string' || UNSAFE_OBJECT_KEYS_LOWER.has(key.toLowerCase())
  );
}

function safeObjectKeys(value: object): string[] {
  try {
    return Object.keys(value);
  } catch {
    return [];
  }
}

function isArrayIndexKey(key: string): boolean {
  if (!ARRAY_INDEX_REGEX.test(key)) return false;
  const idx = Number(key);
  return Number.isSafeInteger(idx) && idx >= 0 && idx < 4_294_967_295;
}

function defineOwnProp(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function stripLoneSurrogates(value: string): string {
  if (value.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += value.slice(chunkStart, i);
      chunkStart = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += value.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return value;
  return out + value.slice(chunkStart);
}

function truncateUtf16Safe(value: string, maxLen: number): string {
  if (maxLen <= 0 || value.length === 0) return '';
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function safeDenseArrayElements(value: unknown, maxItems: number): unknown[] {
  if (!safeIsArray(value) || maxItems <= 0) return [];
  const keys = safeObjectKeys(value);
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i];
    if (key === undefined || !isArrayIndexKey(key)) continue;
    try {
      out.push(value[Number(key)]);
    } catch {
      // Ignore throwing index getters or revoked proxies.
    }
  }
  return out;
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  if (typeof record !== 'object' || record === null || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return undefined;
    }
    return record[key];
  } catch {
    return undefined;
  }
}

function sanitizePlainValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>
): unknown {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : undefined;
  }
  if (typeof value === 'string') {
    return truncateUtf16Safe(
      stripLoneSurrogates(value),
      MAX_SANITIZE_STRING_LENGTH
    );
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value) || depth >= MAX_SANITIZE_DEPTH) {
    return undefined;
  }
  if (safeIsArray(value)) {
    seen.add(value);
    try {
      const elements = safeDenseArrayElements(value, MAX_SANITIZE_ARRAY_ITEMS);
      const out: unknown[] = [];
      for (let i = 0; i < elements.length; i += 1) {
        const sanitizedElem = sanitizePlainValue(elements[i], depth + 1, seen);
        if (sanitizedElem !== undefined) {
          out.push(sanitizedElem);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (!isPlainRecord(value)) {
    return undefined;
  }
  return sanitizePlainObjectCopy(value, depth + 1, seen);
}

function sanitizePlainObjectCopy(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): Record<string, unknown> {
  if (!isPlainRecord(value) || depth > MAX_SANITIZE_DEPTH || seen.has(value)) {
    return {};
  }
  seen.add(value);
  try {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const key of safeObjectKeys(value)) {
      if (count >= MAX_SANITIZE_KEYS) break;
      if (key.length > 128 || isUnsafeObjectKey(key)) {
        continue;
      }
      const propVal = ownProp(value, key);
      if (propVal === undefined) {
        continue;
      }
      const cleanVal = sanitizePlainValue(propVal, depth, seen);
      if (cleanVal !== undefined) {
        defineOwnProp(out, key, cleanVal);
        count += 1;
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function collectSanitizedPlainRecords(
  value: readonly unknown[],
  maxItems: number
): Record<string, unknown>[] {
  const elements = safeDenseArrayElements(value, maxItems);
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < elements.length; i += 1) {
    const entry = elements[i];
    if (isPlainRecord(entry)) {
      out.push(sanitizePlainObjectCopy(entry));
    }
  }
  return out;
}

export function sanitizeCachedEntityId(value: unknown, maxLen = 128): string {
  if (typeof value !== 'string') return '';
  const safeMaxLen =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.min(Math.trunc(maxLen), 128)
      : 128;
  const bounded = truncateUtf16Safe(value, 2048);
  const cleaned = truncateUtf16Safe(
    stripLoneSurrogates(bounded)
      .replace(/\p{Cc}+/gu, '')
      .trim(),
    safeMaxLen
  );
  if (
    !cleaned ||
    !/[a-zA-Z0-9]/.test(cleaned) ||
    /^0+$/.test(cleaned) ||
    cleaned.startsWith('.') ||
    cleaned.endsWith('.') ||
    cleaned.includes('..') ||
    DISALLOWED_CACHED_IDENTIFIER_TOKEN_REGEX.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

export function sanitizeCachedProductSlug(value: unknown): string {
  if (typeof value !== 'string') return '';
  const bounded = truncateUtf16Safe(value, 2048);
  const cleaned = truncateUtf16Safe(
    stripLoneSurrogates(bounded)
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .toLowerCase(),
    120
  );
  if (
    !SAFE_PRODUCT_SLUG_REGEX.test(cleaned) ||
    !/[a-z0-9]/.test(cleaned) ||
    /^0+$/.test(cleaned) ||
    cleaned.startsWith('.') ||
    cleaned.endsWith('.') ||
    cleaned.includes('..') ||
    DISALLOWED_CACHED_IDENTIFIER_TOKEN_REGEX.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

export function sanitizeCachedCompareSlugsCsv(slugsCsv: unknown): string {
  if (typeof slugsCsv !== 'string') return '';
  const bounded = truncateUtf16Safe(slugsCsv, 16_384);
  const seen = new Set<string>();
  let start = 0;
  let scanned = 0;
  while (
    start <= bounded.length &&
    seen.size < 4 &&
    scanned < MAX_COMPARE_SLUGS_SCAN
  ) {
    const commaIdx = bounded.indexOf(',', start);
    const segment =
      commaIdx === -1 ? bounded.slice(start) : bounded.slice(start, commaIdx);
    scanned += 1;
    const cleanSlug = sanitizeCachedProductSlug(segment);
    if (cleanSlug) {
      seen.add(cleanSlug);
    }
    if (commaIdx === -1) break;
    start = commaIdx + 1;
  }
  return Array.from(seen).join(',');
}

export function sanitizeCachedInspectQuery(rawQuery: unknown): string {
  if (typeof rawQuery !== 'string') return '';
  const bounded = truncateUtf16Safe(rawQuery, 16_384);
  const cleaned = truncateUtf16Safe(
    stripLoneSurrogates(bounded)
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    2048
  );
  if (!cleaned || DISALLOWED_CACHED_IDENTIFIER_TOKEN_REGEX.test(cleaned)) {
    return '';
  }
  return cleaned;
}

export function normalizeCachedFacetCategory(
  categorySlug?: string | null
): import('../../lib/rate-api').CanonicalCategorySlug | 'all' {
  if (categorySlug === undefined || categorySlug === null) {
    return 'smartphones';
  }
  const cleaned =
    typeof categorySlug === 'string'
      ? stripLoneSurrogates(truncateUtf16Safe(categorySlug, 256))
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  if (!cleaned) return 'smartphones';
  if (DISALLOWED_CACHED_IDENTIFIER_TOKEN_REGEX.test(cleaned)) return 'all';
  return isCanonicalCategorySlug(cleaned) ? cleaned : 'all';
}

export function getCachedMasterProducts(params?: MasterProductFilterParams) {
  const safeParams = isPlainRecord(params)
    ? sanitizePlainObjectCopy(params)
    : {};
  const rawCategorySlug = ownProp(safeParams, 'categorySlug');
  const rawCat =
    typeof rawCategorySlug === 'string'
      ? rawCategorySlug
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  const cleanCat = rawCat && isCanonicalCategorySlug(rawCat) ? rawCat : 'all';
  return _getCachedMasterProductsByKey(
    canonicalizeCacheParams(safeParams),
    cleanCat
  );
}

function safeReadOwnObjectProp(
  target: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (
    !target ||
    typeof target !== 'object' ||
    safeIsArray(target) ||
    isUnsafeObjectKey(key)
  ) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(target, key);
    return {
      ok: true,
      present,
      value: present ? (target as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function safeReadOwnEnvelopeProp(
  record: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  return safeReadOwnObjectProp(record, key);
}

const MAX_POSTGREST_LIST_ROWS = 50_000;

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

function isReadableEnvelopeError(
  value: unknown
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || safeIsArray(value)) {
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
    Object.getPrototypeOf(value);
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function isNonActionablePostgrestStatus(status: number | null): boolean {
  return (
    status !== null &&
    (status < 200 ||
      status === 204 ||
      status === 205 ||
      (status >= 300 && status < 400) ||
      status === 429 ||
      status >= 500)
  );
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw >= 600
    ) {
      return { ok: false, status: null };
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
      return { ok: false, status: null };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

function validateRatePostgrestListRows(
  rawData: unknown
):
  | { readonly ok: true; readonly data: readonly unknown[] }
  | { readonly ok: false; readonly notArray: boolean } {
  if (!safeIsArray(rawData)) {
    return { ok: false, notArray: true };
  }

  let length: number;
  let ownKeys: string[];
  try {
    if (
      Object.getPrototypeOf(rawData) !== Array.prototype ||
      Object.prototype.hasOwnProperty.call(rawData, '__proto__')
    ) {
      return { ok: false, notArray: false };
    }
    const rawLen = rawData.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > MAX_POSTGREST_LIST_ROWS
    ) {
      return { ok: false, notArray: false };
    }
    length = rawLen;
    ownKeys = Object.getOwnPropertyNames(rawData);
  } catch {
    return { ok: false, notArray: false };
  }

  if (length === 0) {
    return { ok: true, data: [] };
  }

  // Verify every index 0..length-1 is an own array-index property before
  // touching elements so sparse arrays (including huge `new Array(1e7)` or
  // Proxy-backed sparse arrays) fail closed without probing prototype holes.
  let ownIndexCount = 0;
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (key !== undefined && isArrayIndexKey(key)) {
      const idx = Number(key);
      if (idx < length) {
        ownIndexCount += 1;
      }
    }
  }
  if (ownIndexCount !== length) {
    return { ok: false, notArray: false };
  }

  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < length; i += 1) {
    let desc: PropertyDescriptor | undefined;
    let entry: unknown;
    try {
      desc = Object.getOwnPropertyDescriptor(rawData, i);
      if (!desc || !desc.enumerable) {
        return { ok: false, notArray: false };
      }
      entry = rawData[i];
    } catch {
      return { ok: false, notArray: false };
    }
    if (!isSafePlainRecord(entry)) {
      return { ok: false, notArray: false };
    }
    appendItem(rows, entry);
  }

  return { ok: true, data: rows };
}

export type RatePostgrestListEnvelopeValidation =
  | {
      readonly ok: true;
      readonly data: readonly unknown[];
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly status: number | null;
      readonly isServerStatusFailure: boolean;
    };

/**
 * Strict PostgREST list response envelope validator for cached loaders in
 * `server/rate/index.ts`. Rejects non-plain envelopes (including own
 * `__proto__`), throwing getters, revoked or hostile proxies, empty envelopes,
 * invalid HTTP statuses (including `-0`, control characters, and lone UTF-16
 * surrogates), HTTP 0, non-actionable statuses (`1xx`, `204`, `205`, `3xx`,
 * `429`, `>= 500`, including before error-code inspection), non-null `error`,
 * error-less HTTP `>= 400`, and non-array, sparse, non-plain, or proxy-hostile
 * `data` payloads.
 *
 * @internal Exported for unit tests.
 */
export function validateRatePostgrestListEnvelope(
  raw: unknown
): RatePostgrestListEnvelopeValidation {
  if (!isSafePlainRecord(raw)) {
    return {
      ok: false,
      error: new Error('Malformed PostgREST response envelope.'),
      status: null,
      isServerStatusFailure: true,
    };
  }

  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    return {
      ok: false,
      error: new Error('Unreadable PostgREST response envelope.'),
      status: null,
      isServerStatusFailure: true,
    };
  }

  if (!dataProp.present && !errorProp.present) {
    return {
      ok: false,
      error: new Error('Empty PostgREST response envelope.'),
      status: null,
      isServerStatusFailure: true,
    };
  }

  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  if (Object.is(rawStatus, 0)) {
    return {
      ok: false,
      error:
        rawError !== null && rawError !== undefined
          ? rawError
          : new Error('PostgREST transport failure (HTTP 0).'),
      status: 0,
      isServerStatusFailure: true,
    };
  }

  const parsedStatus = parseEnvelopeHttpStatus(rawStatus);
  if (!parsedStatus.ok) {
    return {
      ok: false,
      error: new Error('Invalid PostgREST HTTP status.'),
      status: null,
      isServerStatusFailure: true,
    };
  }

  const status = parsedStatus.status;

  // Reject non-actionable HTTP statuses (1xx, 204, 205, 3xx, 429, 5xx) before
  // inspecting error payloads so transient gateway/proxy/rate-limit outages
  // can never be misclassified as missing-schema or cached as empty, while
  // preserving any original database error cause for diagnostics.
  if (isNonActionablePostgrestStatus(status)) {
    return {
      ok: false,
      error:
        rawError !== null && rawError !== undefined
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      isServerStatusFailure: true,
    };
  }

  if (rawError !== null && rawError !== undefined) {
    let errIsServerStatus = false;
    if (!isReadableEnvelopeError(rawError)) {
      errIsServerStatus = true;
    } else {
      const errStatusProp = safeReadOwnObjectProp(rawError, 'status');
      if (!errStatusProp.ok) {
        errIsServerStatus = true;
      } else if (errStatusProp.present) {
        if (Object.is(errStatusProp.value, 0)) {
          errIsServerStatus = true;
        } else {
          const parsedErrStatus = parseEnvelopeHttpStatus(errStatusProp.value);
          if (
            !parsedErrStatus.ok ||
            isNonActionablePostgrestStatus(parsedErrStatus.status)
          ) {
            errIsServerStatus = true;
          }
        }
      }
    }
    return {
      ok: false,
      error: rawError,
      status,
      isServerStatusFailure: errIsServerStatus,
    };
  }

  if (status !== null && status >= 400) {
    return {
      ok: false,
      error: new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      isServerStatusFailure: true,
    };
  }

  const rawData = dataProp.present ? dataProp.value : undefined;
  const validatedRows = validateRatePostgrestListRows(rawData);
  if (!validatedRows.ok) {
    return {
      ok: false,
      error: new Error(
        validatedRows.notArray
          ? 'PostgREST response data is not an array.'
          : 'Malformed PostgREST response data.'
      ),
      status,
      isServerStatusFailure: true,
    };
  }

  return {
    ok: true,
    data: validatedRows.data,
    status,
  };
}

async function _getHomeExpertMasterProducts(
  limit: number
): Promise<MasterProduct[]> {
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), 100)
      : 24;
  const supabase = getRateClient();
  const categorySlugMapRead = getCategorySlugMap();
  categorySlugMapRead.catch(() => undefined);
  const rawRes: unknown = await supabase
    .from('master_products')
    .select('*')
    .eq('status', 'published')
    .gt('expert_rating', 0)
    .order('rating_score', { ascending: false, nullsFirst: false })
    .order('user_rating_weighted', { ascending: false, nullsFirst: false })
    .order('expert_rating', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .order('id', { ascending: true })
    .limit(safeLimit);

  const parsed = validateRatePostgrestListEnvelope(rawRes);
  if (!parsed.ok) {
    throw new RateDataUnavailableError(
      'home expert master products',
      parsed.error as { message?: string } | null
    );
  }
  const categorySlugById = await categorySlugMapRead;
  const normalized = (
    safeDenseArrayElements(parsed.data, safeLimit) as MasterProduct[]
  ).map((row) => normalizeMasterProductRow(row, null, categorySlugById));
  return attachMasterProductsExpertScoreOrigins(normalized);
}

const _getCachedHomeExpertMasterProductsByLimit = cache((safeLimit: number) =>
  withRateDataCache(
    _getHomeExpertMasterProducts,
    ['rate-home-expert-master-products', String(safeLimit)],
    {
      revalidate: 600,
      tags: [RATE_CACHE_TAGS.PRODUCTS],
    }
  )(safeLimit)
);

/**
 * Lightweight cached query for published master products with expert scores,
 * ordered by buyer rating then expert score so the homepage featured pool
 * always includes dual-rated candidates even when the newest rows lack expert
 * reviews (DOS/Rate#3797).
 */
export function getCachedHomeExpertMasterProducts(limit = 24) {
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), 100)
      : 24;
  return _getCachedHomeExpertMasterProductsByLimit(safeLimit);
}

const _getCachedMasterProductBySlugKey = cache((cleanSlug: string) =>
  withRateDataCache(
    _getMasterProductBySlug,
    ['rate-master-product-by-slug', cleanSlug],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.PRODUCTS, productCacheTag(cleanSlug)],
    }
  )(cleanSlug)
);

export function getCachedMasterProductBySlug(slug: string) {
  const cleanSlug = sanitizeCachedProductSlug(slug);
  if (!cleanSlug) return Promise.resolve(null);
  return _getCachedMasterProductBySlugKey(cleanSlug);
}

const _getCachedMasterProductExpertCitationsByKey = cache(
  (cleanSlug: string, cleanItemId: string, cleanMasterId: string) =>
    withRateDataCache(
      async (itemIdKey: string, masterIdKey: string) =>
        _getMasterProductExpertCitations({
          itemId: itemIdKey || null,
          masterProductId: masterIdKey,
        }),
      [
        'rate-master-product-expert-citations',
        cleanMasterId,
        ...(cleanItemId ? [cleanItemId] : []),
        ...(cleanSlug ? [cleanSlug] : []),
      ],
      {
        revalidate: 1800,
        tags: [
          RATE_CACHE_TAGS.PRODUCTS,
          ...(cleanSlug ? [productCacheTag(cleanSlug)] : []),
        ],
      }
    )(cleanItemId, cleanMasterId)
);

export function getCachedMasterProductExpertCitations(
  slug: string,
  itemId: string | null,
  masterProductId: string
): Promise<import('@/lib/expert-citations').ExpertCitationItem[]> {
  const cleanSlug = sanitizeCachedProductSlug(slug);
  const cleanItemId = sanitizeCachedEntityId(itemId);
  const cleanMasterId = sanitizeCachedEntityId(masterProductId);
  if (!cleanMasterId && !cleanItemId) return Promise.resolve([]);
  return _getCachedMasterProductExpertCitationsByKey(
    cleanSlug,
    cleanItemId,
    cleanMasterId
  );
}

const _getCachedMasterProductSiblingsByPrefix = cache((keyPrefix: string) =>
  withRateDataCache(
    _getMasterProductSiblings,
    ['rate-master-product-siblings', keyPrefix],
    { revalidate: 1800, tags: [RATE_CACHE_TAGS.PRODUCTS] }
  )(keyPrefix)
);

/**
 * The published variants of a master's model, the master itself included,
 * cached per model and bounded (DOS/Rate#1436). Empty for a key with no
 * `brand:model:variant` shape.
 */
export function getCachedMasterProductSiblings(modelKey: string) {
  if (typeof modelKey !== 'string') return Promise.resolve([]);
  const keyPrefix = masterSiblingKeyPrefix(
    stripLoneSurrogates(truncateUtf16Safe(modelKey, 256))
  );
  if (!keyPrefix) return Promise.resolve([]);
  return _getCachedMasterProductSiblingsByPrefix(keyPrefix);
}

const _getCachedMasterPlaceDetailById = cache((masterId: string) =>
  withRateDataCache(
    _getMasterPlaceDetail,
    ['rate-master-place-detail', masterId],
    { revalidate: 1800, tags: [RATE_CACHE_TAGS.PRODUCTS] }
  )(masterId)
);

export function getCachedMasterPlaceDetail(masterId: string) {
  const cleanId = sanitizeCachedEntityId(masterId);
  if (!cleanId) return Promise.resolve(null);
  return _getCachedMasterPlaceDetailById(cleanId);
}

// Branch links go to each branch's Item page; a master slug would only be
// redirected there (DOS/Rate#2380). A failed Item read keeps the master links.
async function _getPlaceBranchSiblingsWithItemHrefs(
  branchGroupKey: string,
  excludeMasterId: string
) {
  const siblings = await _getPlaceBranchSiblings(
    branchGroupKey,
    excludeMasterId
  );
  if (siblings.length === 0) return siblings;
  try {
    const links = await getCachedItemLinksForMasters(
      siblings.map((b) => b.master_id)
    );
    return canonicalizeBranchSiblingHrefs(siblings, links);
  } catch (error) {
    log.warn('branch item link lookup failed, keeping master hrefs', {
      branchGroupKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return siblings;
  }
}

const _getCachedPlaceBranchSiblingsByKey = cache(
  (branchGroupKey: string, excludeMasterId: string) =>
    withRateDataCache(
      _getPlaceBranchSiblingsWithItemHrefs,
      ['rate-place-branch-siblings-v2', branchGroupKey, excludeMasterId],
      { revalidate: 1800, tags: [RATE_CACHE_TAGS.PRODUCTS] }
    )(branchGroupKey, excludeMasterId)
);

export function getCachedPlaceBranchSiblings(
  branchGroupKey: string,
  excludeMasterId: string
) {
  const cleanKey = sanitizePlaceBranchGroupKey(
    typeof branchGroupKey === 'string'
      ? stripLoneSurrogates(truncateUtf16Safe(branchGroupKey, 256))
          .replace(/\p{Cc}+/gu, '')
          .trim()
      : ''
  );
  const cleanExclude = sanitizeCachedEntityId(excludeMasterId);
  if (!cleanKey || !cleanExclude) return Promise.resolve([]);
  return _getCachedPlaceBranchSiblingsByKey(cleanKey, cleanExclude);
}

const _getCachedMasterPlaceDetailsBatchKey = cache((sortedIdsKey: string) =>
  withRateDataCache(
    async (idsCsv: string) => {
      const ids = idsCsv ? idsCsv.split(',').filter(Boolean) : [];
      const map = await _getMasterPlaceDetailsBatch(ids);
      return Array.from(map.entries());
    },
    ['rate-master-place-details-batch', sortedIdsKey],
    { revalidate: 1800, tags: [RATE_CACHE_TAGS.PRODUCTS] }
  )(sortedIdsKey)
);

export async function getCachedMasterPlaceDetailsBatch(
  masterIds: readonly string[]
) {
  if (!safeIsArray(masterIds)) {
    return new Map<string, import('@/lib/rate-api').PlaceListingSummary>();
  }
  const seen = new Set<string>();
  const elements = safeDenseArrayElements(masterIds, 1000);
  for (let i = 0; i < elements.length; i += 1) {
    const cleanId = sanitizeCachedEntityId(elements[i]);
    if (cleanId && !cleanId.includes(',')) {
      seen.add(cleanId);
    }
  }
  const cleanIds = Array.from(seen).sort().slice(0, 200);
  if (cleanIds.length === 0) {
    return new Map<string, import('@/lib/rate-api').PlaceListingSummary>();
  }
  const entries = await _getCachedMasterPlaceDetailsBatchKey(
    cleanIds.join(',')
  );
  return new Map(entries);
}

const _getCachedCategoryDirectoryFacetsByKey = cache(
  (cleanCat: import('../../lib/rate-api').CanonicalCategorySlug | 'all') =>
    withRateDataCache(
      _getCategoryDirectoryFacets,
      ['rate-category-facets', cleanCat],
      {
        revalidate: 600,
        tags: [
          RATE_CACHE_TAGS.CATEGORIES,
          RATE_CACHE_TAGS.PRODUCTS,
          ...(cleanCat !== 'all' ? [categoryCacheTag(cleanCat)] : []),
        ],
      }
    )(cleanCat)
);

/** Facets counted in variants whatever the Item flag (API v1, #1155). */
export function getCachedVariantCategoryDirectoryFacets(categorySlug?: string) {
  return _getCachedCategoryDirectoryFacetsByKey(
    normalizeCachedFacetCategory(categorySlug)
  );
}

export const getCachedCategoryDirectoryFacets = cache(
  async (categorySlug?: string) => {
    const facets = await _getCachedCategoryDirectoryFacetsByKey(
      normalizeCachedFacetCategory(categorySlug)
    );
    // RATE_ITEM_MODEL on: brand counts and the total are Items (#1155).
    const current = facets.currentCategory;
    const itemFacets = current
      ? await getItemBrandFacets(current.id, current.slug)
      : null;
    if (!itemFacets) return facets;
    return {
      ...facets,
      brands: itemFacets.brands,
      totalUnfiltered: itemFacets.brands.reduce(
        (acc, b) =>
          acc + (Number.isFinite(b.count) && b.count > 0 ? b.count : 0),
        0
      ),
    };
  }
);

const _getCachedMasterProductOffersByKey = cache((cleanId: string) =>
  withRateDataCache(
    _getMasterProductOffers,
    ['rate-master-product-offers-v3', cleanId],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.OFFERS, RATE_CACHE_TAGS.DEALS],
    }
  )(cleanId)
);

export function getCachedMasterProductOffers(masterProductId: string) {
  const cleanId = sanitizeCachedEntityId(masterProductId);
  if (!cleanId) return Promise.resolve([]);
  return _getCachedMasterProductOffersByKey(cleanId);
}

const _getCachedMasterProductReviewsByKey = cache((cleanId: string) =>
  withRateDataCache(
    _getMasterProductReviews,
    ['rate-master-product-reviews', cleanId],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.REVIEWS, masterReviewsCacheTag(cleanId)],
    }
  )(cleanId)
);

const _getCachedIsPublishedMasterProductByKey = cache((cleanId: string) =>
  withRateDataCache(
    _isPublishedMasterProduct,
    ['rate-master-product-published', cleanId],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.PRODUCTS],
    }
  )(cleanId)
);

/** Whether the id names a published master product (DOS/Rate#1309). */
export function isCachedPublishedMasterProduct(masterProductId: string) {
  const cleanId = sanitizeCachedEntityId(masterProductId);
  if (!cleanId) return Promise.resolve(false);
  return _getCachedIsPublishedMasterProductByKey(cleanId);
}

const _getCachedPublishedCategoryByKey = cache((cleanId: string) =>
  withRateDataCache(
    _getPublishedMasterProductCategorySlug,
    ['rate-master-product-category', cleanId],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.PRODUCTS],
    }
  )(cleanId)
);

/**
 * The review category of a published master product (its category_id's
 * slug, as the v2 review RPC reads it): what the review API and the write
 * button check criteria against (DOS/Rate#1544).
 */
export function getCachedPublishedMasterProductCategory(
  masterProductId: string
) {
  const cleanId = sanitizeCachedEntityId(masterProductId);
  if (!cleanId)
    return Promise.resolve({
      published: false,
      category: null as string | null,
    });
  return _getCachedPublishedCategoryByKey(cleanId);
}

const _getCachedMasterProductReviewsPageByKey = cache(
  (cleanId: string, limit: number, hideFake: boolean, starKey: string) =>
    withRateDataCache(
      (
        id: string,
        pageLimit: number,
        filterFake: boolean,
        starFilterKey: string
      ) => {
        const starNum = Number(starFilterKey);
        const starTier =
          starFilterKey !== 'all' &&
          Number.isInteger(starNum) &&
          starNum >= 1 &&
          starNum <= 5
            ? (starNum as ReviewStarTier)
            : null;
        return _getMasterProductReviewsPage(id, {
          limit: pageLimit,
          hideFake: filterFake,
          star: starTier,
        });
      },
      [
        'rate-master-product-reviews-page',
        cleanId,
        String(limit),
        hideFake ? '1' : '0',
        `star:${starKey}`,
      ],
      {
        revalidate: 1800,
        tags: [RATE_CACHE_TAGS.REVIEWS, masterReviewsCacheTag(cleanId)],
      }
    )(cleanId, limit, hideFake, starKey)
);

const _getCachedMasterProductReviewStarCountsByKey = cache((cleanId: string) =>
  withRateDataCache(
    (id: string) => _getMasterProductReviewStarCounts(id),
    ['rate-master-product-review-star-counts-eligible-v2', cleanId],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.REVIEWS, masterReviewsCacheTag(cleanId)],
    }
  )(cleanId)
);

export function getCachedMasterProductReviews(masterProductId: string) {
  const cleanId = sanitizeCachedEntityId(masterProductId);
  if (!cleanId) return Promise.resolve([]);
  return _getCachedMasterProductReviewsByKey(cleanId);
}

export async function getCachedMasterProductReviewsPage(
  masterProductId: string,
  options?: {
    limit?: number;
    cursor?: ReviewKeysetCursor | null;
    hideFake?: boolean;
    star?: ReviewStarTier | null;
  }
): Promise<MasterProductReviewsPage> {
  const cleanId = sanitizeCachedEntityId(masterProductId);
  if (!cleanId) {
    return {
      reviews: [],
      nextCursor: null,
      hasMore: false,
      totalCount: 0,
    };
  }
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawLimit = safeOptions ? ownProp(safeOptions, 'limit') : undefined;
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.floor(normalizeZero(rawLimit))))
      : 50;
  const rawHideFake = safeOptions
    ? ownProp(safeOptions, 'hideFake')
    : undefined;
  const hideFake = Boolean(rawHideFake);
  const rawStar = safeOptions ? ownProp(safeOptions, 'star') : undefined;
  const star: ReviewStarTier | null =
    rawStar === 1 ||
    rawStar === 2 ||
    rawStar === 3 ||
    rawStar === 4 ||
    rawStar === 5
      ? rawStar
      : null;
  const starKey = star === null ? 'all' : String(star);
  const rawCursor = safeOptions ? ownProp(safeOptions, 'cursor') : undefined;
  let safeCursor: ReviewKeysetCursor | null = null;
  if (isPlainRecord(rawCursor)) {
    const rawCreatedAt = ownProp(rawCursor, 'createdAt');
    const rawCursorId = ownProp(rawCursor, 'id');
    const cleanCreatedAt =
      typeof rawCreatedAt === 'string'
        ? truncateUtf16Safe(
            stripLoneSurrogates(truncateUtf16Safe(rawCreatedAt, 128))
              .replace(/\p{Cc}+/gu, '')
              .trim(),
            64
          )
        : '';
    const cleanCursorId = sanitizeCachedEntityId(rawCursorId);
    if (cleanCreatedAt && cleanCursorId) {
      safeCursor = {
        createdAt: cleanCreatedAt,
        id: cleanCursorId,
      };
    }
  }
  if (safeCursor) {
    // Cursor pages bypass Next.js Data Cache to prevent unbounded cursor cache keys,
    // while HTTP responses still carry public CDN Cache-Control headers.
    // They stay cheap (DOS/Rate#1961): the total comes from the cached first page
    // of the same filter instead of an exact count per listing chunk, and the
    // `hideFake` scan is capped lower than for a first page.
    const firstPage = await _getCachedMasterProductReviewsPageByKey(
      cleanId,
      REVIEWS_PAGE_DEFAULT_LIMIT,
      hideFake,
      starKey
    );
    return _getMasterProductReviewsPage(cleanId, {
      limit,
      cursor: safeCursor,
      hideFake,
      star,
      totalCountHint: firstPage.totalCount,
      maxHideFakeBatches: HIDE_FAKE_CURSOR_MAX_BATCHES,
    });
  }
  return _getCachedMasterProductReviewsPageByKey(
    cleanId,
    limit,
    hideFake,
    starKey
  );
}

export function getCachedMasterProductReviewStarCounts(
  masterProductId: string
): Promise<ReviewStarCounts> {
  const cleanId = sanitizeCachedEntityId(masterProductId);
  if (!cleanId) {
    return Promise.resolve({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, total: 0 });
  }
  return _getCachedMasterProductReviewStarCountsByKey(cleanId);
}

export const getCachedMasterProductReviewSummary = cache(
  (
    masterProductId: string,
    existingReviews?: import('../../lib/rate-api').ReviewItem[]
  ) => {
    const cleanId = sanitizeCachedEntityId(masterProductId);
    if (!cleanId) {
      return Promise.resolve({
        total_analyzed: 0,
        authentic_pct: 100,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: [],
        cons: [],
        ai_summary: null,
      });
    }
    const safeReviews = safeIsArray(existingReviews)
      ? collectSanitizedPlainRecords(
          existingReviews,
          MAX_SANITIZE_COLLECTION_ITEMS
        )
      : undefined;
    const reviewsKey = safeReviews
      ? `reviews:${safeReviews.length}:${safeReviews
          .slice(0, 20)
          .map((r) => {
            const id = sanitizeCachedEntityId(ownProp(r, 'id'));
            const rawVerdict = ownProp(r, 'verdict');
            const verdict = sanitizeCachedEntityId(
              typeof rawVerdict === 'string' ? rawVerdict : '',
              32
            );
            const includeInRating = ownProp(r, 'include_in_rating') ? 1 : 0;
            return `${id}:${verdict}:${includeInRating}`;
          })
          .join('|')}`
      : 'reviews:auto';
    return withRateDataCache(
      async (id: string) => {
        const reviews =
          (safeReviews as
            import('../../lib/rate-api').ReviewItem[] | undefined) ??
          (await getCachedMasterProductReviews(id));
        return _getMasterProductReviewSummary(id, reviews);
      },
      ['rate-master-product-review-summary', cleanId, reviewsKey],
      {
        revalidate: 1800,
        tags: [RATE_CACHE_TAGS.REVIEWS, masterReviewsCacheTag(cleanId)],
      }
    )(cleanId);
  }
);

export const getCachedMasterProductPriceHistory = cache(
  (
    masterProductId: string,
    existingOffers?: import('../../lib/rate-api').MerchantOffer[]
  ) => {
    const cleanId = sanitizeCachedEntityId(masterProductId);
    if (!cleanId) {
      return Promise.resolve({
        points: [],
        byOffer: {},
        lowestEverPrice: null,
        lowestEverDate: null,
        lowestEverMerchant: null,
        highestEverPrice: null,
        currentMinPrice: null,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
      });
    }
    const safeOffers = safeIsArray(existingOffers)
      ? collectSanitizedPlainRecords(
          existingOffers,
          MAX_SANITIZE_COLLECTION_ITEMS
        )
      : undefined;
    const offersKey = safeOffers
      ? `offers:${safeOffers.length}:${createHash('sha256')
          .update(
            safeOffers
              .map((o) => {
                const rawCurrency = ownProp(o, 'currency');
                const curCurrency =
                  typeof rawCurrency === 'string' &&
                  rawCurrency.trim().toUpperCase() === 'PCT'
                    ? 'PCT'
                    : 'VND';
                const scale = curCurrency === 'PCT' ? 100 : 1;
                const rawCurPrice = ownProp(o, 'price_current');
                const safeCur =
                  typeof rawCurPrice === 'number' &&
                  Number.isFinite(rawCurPrice) &&
                  rawCurPrice > 0
                    ? Math.round(rawCurPrice * scale) / scale
                    : 0;
                const rawOrigPrice = ownProp(o, 'price_original');
                const safeOrig =
                  typeof rawOrigPrice === 'number' &&
                  Number.isFinite(rawOrigPrice) &&
                  rawOrigPrice > 0
                    ? Math.round(rawOrigPrice * scale) / scale
                    : '';
                const rawAvail = ownProp(o, 'availability');
                const safeAvail =
                  rawAvail === 'in_stock' ||
                  rawAvail === 'out_of_stock' ||
                  rawAvail === 'discontinued'
                    ? rawAvail
                    : '';
                const safeNonNew = isOfferNonNew(o) ? '1' : '0';
                return `${sanitizeCachedEntityId(ownProp(o, 'id'))}:${curCurrency}:${safeCur}:${safeOrig}:${safeAvail}:${safeNonNew}`;
              })
              .join('|')
          )
          .digest('hex')}`
      : 'offers:auto';
    return withRateDataCache(
      async (id: string) => {
        const offers =
          (safeOffers as
            import('../../lib/rate-api').MerchantOffer[] | undefined) ??
          (await getCachedMasterProductOffers(id));
        return _getMasterProductPriceHistory(id, offers);
      },
      // v2: exclude non-new/already-activated listing titles from price history (DOS/Rate#4818).
      ['rate-master-product-price-history-v2', cleanId, offersKey],
      {
        revalidate: 1800,
        tags: [RATE_CACHE_TAGS.PRICE_HISTORY, RATE_CACHE_TAGS.OFFERS],
      }
    )(cleanId);
  }
);

const _getCachedCompareMasterProductsByKey = cache(
  (canonicalSlugsCsv: string) =>
    withRateDataCache(
      (csv: string) => _compareMasterProducts(csv ? csv.split(',') : []),
      ['rate-compare-master-products', canonicalSlugsCsv],
      {
        revalidate: 1800,
        tags: [
          RATE_CACHE_TAGS.PRODUCTS,
          ...canonicalSlugsCsv
            .split(',')
            .filter(Boolean)
            .map((s) => productCacheTag(s)),
        ],
      }
    )(canonicalSlugsCsv)
);

export function getCachedCompareMasterProducts(slugsCsv: string) {
  const canonicalSlugsCsv = sanitizeCachedCompareSlugsCsv(slugsCsv);
  if (!canonicalSlugsCsv) return Promise.resolve([]);
  return _getCachedCompareMasterProductsByKey(canonicalSlugsCsv);
}

function scopeInspectionProducts<
  T extends {
    masterProduct: import('../../lib/rate-api').MasterProduct | null;
    suggestions: import('../../lib/rate-api').MasterProduct[];
  },
>(res: T): T {
  return {
    ...res,
    masterProduct: res.masterProduct
      ? applyCategorySpecTemplate(
          getMasterProductCategorySlug(res.masterProduct),
          res.masterProduct
        )
      : null,
    suggestions: res.suggestions.map((p) =>
      applyCategorySpecTemplate(getMasterProductCategorySlug(p), p)
    ),
  };
}

async function inspectProductOrShopUrlWithRadar(rawQuery: string) {
  const safeQuery = sanitizeCachedInspectQuery(rawQuery);
  const res = scopeInspectionProducts(
    await _inspectProductOrShopUrl(safeQuery)
  );
  return {
    ...res,
    radarSignal: res.masterProduct
      ? computeProductRadarSignal(res.masterProduct, res.allOffers)
      : null,
  };
}

const _fetchMerchantsListDataCache = withRateDataCache(
  async (serializedParams: string) => {
    const parsed = JSON.parse(serializedParams) as MerchantListFilterParams;
    const merchants = await _getMerchantsList(parsed);
    const bytes = Buffer.byteLength(JSON.stringify(merchants), 'utf8');
    if (bytes > MERCHANT_CACHE_WARN_BYTES) {
      log.warn('merchant directory cache entry near the 2 MB limit', {
        bytes,
        merchants: merchants.length,
        params: serializedParams,
      });
    }
    return merchants;
  },
  ['rate-merchants-list-v2'],
  {
    revalidate: 3600,
    tags: [RATE_CACHE_TAGS.MERCHANTS],
  }
);

const _getCachedMerchantsListByKey = cache((serializedParams: string) =>
  _fetchMerchantsListDataCache(serializedParams)
);

export async function getCachedMerchantsList(
  params?: MerchantListFilterParams
) {
  const safeParams = isPlainRecord(params)
    ? sanitizePlainObjectCopy(params)
    : {};
  const rawQ = ownProp(safeParams, 'q');
  const rawMinTrust = ownProp(safeParams, 'minTrust');
  const rawSort = ownProp(safeParams, 'sort');
  const rawLimit = ownProp(safeParams, 'limit');

  const q = typeof rawQ === 'string' ? rawQ : undefined;
  const minTrust =
    typeof rawMinTrust === 'number' && Number.isFinite(rawMinTrust)
      ? normalizeZero(rawMinTrust)
      : undefined;
  const sort =
    rawSort === 'trust_desc' ||
    rawSort === 'products_desc' ||
    rawSort === 'seeding_asc' ||
    rawSort === 'followers_desc'
      ? rawSort
      : undefined;
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? normalizeZero(rawLimit)
      : undefined;

  const databaseParams: Record<string, unknown> = {};
  for (const key of safeObjectKeys(safeParams)) {
    if (
      key === 'q' ||
      key === 'minTrust' ||
      key === 'sort' ||
      key === 'limit'
    ) {
      continue;
    }
    const propVal = ownProp(safeParams, key);
    // No-op filters out of the key, so the API (which always sends
    // officialOnly) shares the pages' unfiltered directory entry.
    if (key === 'officialOnly') {
      if (propVal) defineOwnProp(databaseParams, 'officialOnly', propVal);
      continue;
    }
    if (key === 'platform') {
      if (typeof propVal === 'string' && propVal && propVal !== 'all') {
        defineOwnProp(databaseParams, 'platform', propVal);
      }
      continue;
    }
    if (propVal !== undefined) {
      defineOwnProp(databaseParams, key, propVal);
    }
  }
  const all = await _getCachedMerchantsListByKey(
    canonicalizeCacheParams(databaseParams)
  );
  // Search, trust floor, sort, and limit run in memory over the cached list
  // instead of caching per query or per limit parameter (DOS/Rate#457, #584).
  if (
    (q !== undefined && q.trim().length > 0) ||
    minTrust !== undefined ||
    sort !== undefined ||
    limit !== undefined
  ) {
    return filterAndSortMerchants(all, { q, minTrust, sort, limit });
  }
  return all;
}

// The profile entry holds no discount analysis: it is added per request from
// the product pages' cached offers and price history. Read inside the
// profile's unstable_cache those would skip their cache (nested entries do),
// so a cold profile would re-read every master (DOS/Rate#1217).
const _getCachedMerchantProfileBaseByKey = cache((cleanId: string) =>
  withRateDataCache(
    _getMerchantProfileBase,
    ['rate-merchant-profile-base-v4', cleanId],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.MERCHANTS, merchantCacheTag(cleanId)],
    }
  )(cleanId)
);

const CACHED_MASTER_READERS = {
  offers: getCachedMasterProductOffers,
  priceHistory: getCachedMasterProductPriceHistory,
};

const _getCachedMerchantProfileOfferAuditKey = cache(
  async (cleanId: string) => {
    const base = await _getCachedMerchantProfileBaseByKey(cleanId);
    return base
      ? _auditMerchantProfileOffers(base, CACHED_MASTER_READERS)
      : null;
  }
);

/**
 * Full-merchant active-offer & fake-discount audit decoupled from the 10-row
 * SSR display window. Shares the cached profile base and warm per-master
 * caches via React `cache()` with zero nested `unstable_cache` calls.
 */
export function getCachedMerchantProfileOfferAudit(merchantId: string) {
  const cleanId = sanitizeCachedEntityId(merchantId);
  if (!cleanId) return Promise.resolve(null);
  return _getCachedMerchantProfileOfferAuditKey(cleanId);
}

const _getCachedMerchantProfileByIdKey = cache(
  async (
    cleanId: string,
    windowOffset: number | undefined,
    windowLimit: number | undefined
  ) => {
    const base = await _getCachedMerchantProfileBaseByKey(cleanId);
    const options: AttachMerchantDiscountAnalysisOptions | undefined =
      windowLimit !== undefined
        ? {
            window: {
              offset: windowOffset ?? 0,
              limit: windowLimit,
            },
          }
        : undefined;
    return base
      ? _attachMerchantDiscountAnalysis(base, CACHED_MASTER_READERS, options)
      : null;
  }
);

export function getCachedMerchantProfileById(
  merchantId: string,
  options?: AttachMerchantDiscountAnalysisOptions
) {
  const cleanId = sanitizeCachedEntityId(merchantId);
  if (!cleanId) return Promise.resolve(null);
  const rawWindow =
    isPlainRecord(options) && isPlainRecord(ownProp(options, 'window'))
      ? (ownProp(options, 'window') as Record<string, unknown>)
      : null;
  const rawLimit = rawWindow ? ownProp(rawWindow, 'limit') : undefined;
  const windowLimit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0
      ? normalizeZero(Math.floor(rawLimit))
      : undefined;
  const rawOffset =
    windowLimit !== undefined && rawWindow
      ? ownProp(rawWindow, 'offset')
      : undefined;
  const windowOffset =
    windowLimit !== undefined
      ? typeof rawOffset === 'number' &&
        Number.isFinite(rawOffset) &&
        rawOffset >= 0
        ? normalizeZero(Math.floor(rawOffset))
        : 0
      : undefined;
  return _getCachedMerchantProfileByIdKey(cleanId, windowOffset, windowLimit);
}

export const getCachedRatePlatformStats = cache(async () => {
  // Run platform stats and published item count concurrently (DOS/Rate#4513).
  // `getItemCount()` catches all errors internally and returns `null`, so
  // error semantics match the sequential path identically.
  const [stats, itemCount] = await Promise.all([
    withRateDataCache(_getRatePlatformStats, ['rate-platform-stats'], {
      revalidate: 3600,
      tags: [RATE_CACHE_TAGS.STATS],
    })(),
    // RATE_ITEM_MODEL on: "products tracked" counts Items (#1155).
    getItemCount(),
  ]);
  const counted =
    itemCount == null ? stats : { ...stats, masterProductsCount: itemCount };
  // A review's product link goes to the Item page, not to a master slug the
  // site redirects (DOS/Rate#2411). Read outside the 10 minute stats entry;
  // a failed Item read keeps the master links.
  const masterIds = counted.recentReviewsSample
    .map((r) => r.masterId)
    .filter((id): id is string => Boolean(id));
  if (masterIds.length === 0) return counted;
  try {
    const links = await getCachedItemLinksForMasters(masterIds);
    return {
      ...counted,
      recentReviewsSample: canonicalizeMasterRouteHrefs(
        counted.recentReviewsSample,
        links
      ),
    };
  } catch (error) {
    log.warn('review item link lookup failed, keeping master hrefs', {
      error: error instanceof Error ? error.message : String(error),
    });
    return counted;
  }
});

const POPULATED_CATEGORIES_PROBE_CONCURRENCY = 10;
const POPULATED_CATEGORIES_NULL_PAGE_SIZE = 1000;
const POPULATED_CATEGORIES_NULL_MAX_PAGES = 50;

function toPopulatedCategoriesError(
  error: unknown,
  options?: { readonly isServerStatusFailure?: boolean }
): unknown {
  if (!options?.isServerStatusFailure && isMissingSchemaTableError(error)) {
    return error;
  }
  return new RateDataUnavailableError(
    'populated category slugs',
    error as { message?: string } | null
  );
}

async function _fetchPopulatedCategorySlugs(): Promise<string[]> {
  const supabase = getRateClient();
  // Focused lightweight query decoupled from getRatePlatformStats() (which
  // queries reviews, review_flags, price_history, merchants, and item links).
  const rawCatsRes: unknown = await supabase
    .from('categories')
    .select('id, slug, display_order')
    .order('display_order', { ascending: true });
  const catsParsed = validateRatePostgrestListEnvelope(rawCatsRes);
  if (!catsParsed.ok) {
    throw toPopulatedCategoriesError(catsParsed.error, catsParsed);
  }
  const categories = safeDenseArrayElements(catsParsed.data, 500)
    .filter(isPlainRecord)
    .map((row) => ({
      id: sanitizeCachedEntityId(ownProp(row, 'id')),
      slug: sanitizeCachedProductSlug(ownProp(row, 'slug')),
    }))
    .filter((row) => row.id.length > 0 && row.slug.length > 0);
  if (categories.length === 0) return [];

  const catSlugById = new Map<string, string>();
  for (const cat of categories) {
    catSlugById.set(cat.id, cat.slug);
  }

  // Run indexed LIMIT 1 existence probes per category with bounded concurrency
  // alongside the first page of legacy rows with category_id IS NULL (DOS/Rate#4513).
  // PostgREST query builders are lazy thenables that only dispatch HTTP requests
  // once `.then()` is invoked, so wrap with `Promise.resolve(...)` to start the
  // read eagerly and attach a no-op `.catch()` so an early probe failure cannot
  // trigger an unhandled rejection before `firstNullCatRead` is awaited (DOS/Rate#4520).
  const firstNullCatRead = Promise.resolve(
    supabase
      .from('master_products')
      .select('id, slug, name, model, category_id, metadata, specifications')
      .eq('status', 'published')
      .is('category_id', null)
      .order('id', { ascending: true })
      .range(0, POPULATED_CATEGORIES_NULL_PAGE_SIZE - 1)
  );
  firstNullCatRead.catch(() => undefined);

  const populatedSlugs = new Set<string>();
  for (
    let offset = 0;
    offset < categories.length;
    offset += POPULATED_CATEGORIES_PROBE_CONCURRENCY
  ) {
    const batch = categories.slice(
      offset,
      offset + POPULATED_CATEGORIES_PROBE_CONCURRENCY
    );
    const batchResults: unknown[] = await Promise.all(
      batch.map((cat) =>
        supabase
          .from('master_products')
          .select('id')
          .eq('status', 'published')
          .eq('category_id', cat.id)
          .limit(1)
      )
    );
    for (let i = 0; i < batch.length; i += 1) {
      const probeParsed = validateRatePostgrestListEnvelope(batchResults[i]);
      if (!probeParsed.ok) {
        throw toPopulatedCategoriesError(probeParsed.error, probeParsed);
      }
      if (safeDenseArrayElements(probeParsed.data, 1).length > 0) {
        populatedSlugs.add(batch[i]!.slug);
      }
    }
  }

  const rawFirstNullCatRes: unknown = await firstNullCatRead;
  const firstNullParsed = validateRatePostgrestListEnvelope(rawFirstNullCatRes);
  if (!firstNullParsed.ok) {
    throw toPopulatedCategoriesError(firstNullParsed.error, firstNullParsed);
  }

  const collectNullCatRows = (rows: unknown[]): void => {
    for (const row of rows) {
      if (!isPlainRecord(row)) continue;
      const resolvedSlug = getMasterProductCategorySlug(
        row as unknown as MasterProduct,
        catSlugById
      );
      if (resolvedSlug) populatedSlugs.add(resolvedSlug);
    }
  };

  const firstNullRows = safeDenseArrayElements(
    firstNullParsed.data,
    POPULATED_CATEGORIES_NULL_PAGE_SIZE
  );
  collectNullCatRows(firstNullRows);

  // Page through any additional category_id IS NULL rows if a full page came back.
  if (
    firstNullRows.length >= POPULATED_CATEGORIES_NULL_PAGE_SIZE &&
    populatedSlugs.size < categories.length
  ) {
    let hitNullCap = true;
    for (let page = 1; page < POPULATED_CATEGORIES_NULL_MAX_PAGES; page += 1) {
      if (populatedSlugs.size >= categories.length) {
        hitNullCap = false;
        break;
      }
      const from = page * POPULATED_CATEGORIES_NULL_PAGE_SIZE;
      const to = from + POPULATED_CATEGORIES_NULL_PAGE_SIZE - 1;
      const rawNullPageRes: unknown = await supabase
        .from('master_products')
        .select('id, slug, name, model, category_id, metadata, specifications')
        .eq('status', 'published')
        .is('category_id', null)
        .order('id', { ascending: true })
        .range(from, to);
      const nullPageParsed = validateRatePostgrestListEnvelope(rawNullPageRes);
      if (!nullPageParsed.ok) {
        throw toPopulatedCategoriesError(nullPageParsed.error, nullPageParsed);
      }
      const rows = safeDenseArrayElements(
        nullPageParsed.data,
        POPULATED_CATEGORIES_NULL_PAGE_SIZE
      );
      collectNullCatRows(rows);
      if (rows.length < POPULATED_CATEGORIES_NULL_PAGE_SIZE) {
        hitNullCap = false;
        break;
      }
    }
    if (hitNullCap && populatedSlugs.size < categories.length) {
      log.warn(
        'null-category pagination cap reached; returning populated slugs discovered so far',
        {
          discoveredCount: populatedSlugs.size,
          totalCategories: categories.length,
        }
      );
    }
  }

  return categories
    .filter((cat) => populatedSlugs.has(cat.slug))
    .map((cat) => cat.slug);
}

const _getCachedPopulatedCategorySlugsData = cache(() =>
  withRateDataCache(
    _fetchPopulatedCategorySlugs,
    ['rate-populated-category-slugs'],
    {
      revalidate: 3600,
      tags: [
        RATE_CACHE_TAGS.STATS,
        RATE_CACHE_TAGS.CATEGORIES,
        RATE_CACHE_TAGS.PRODUCTS,
      ],
    }
  )()
);

/**
 * Slugs of categories that currently have at least one published product.
 * Fails open (`return []`) so `force-dynamic` routes (`/inspect`, `/compare`,
 * `/deals`) never fail an entire page request on a transient category-nav blip.
 * ISR pages that want fail-closed revalidation should call
 * `getCachedPopulatedCategorySlugsStrict()`.
 */
export async function getCachedPopulatedCategorySlugs(): Promise<string[]> {
  try {
    const slugs = await _getCachedPopulatedCategorySlugsData();
    return safeIsArray(slugs) ? [...slugs] : [];
  } catch {
    return [];
  }
}

/**
 * Strict ISR variant of `getCachedPopulatedCategorySlugs()` that propagates
 * `RateDataUnavailableError` on runtime DB outages (so Next.js ISR retains the
 * last known-good snapshot) while failing open during `next build`, in
 * unconfigured environments, and on pre-rollout missing-schema errors.
 */
export async function getCachedPopulatedCategorySlugsStrict(): Promise<
  string[]
> {
  try {
    const slugs = await _getCachedPopulatedCategorySlugsData();
    return safeIsArray(slugs) ? [...slugs] : [];
  } catch (err) {
    if (
      !isMissingSchemaTableError(err) &&
      shouldRethrowRuntimeRateDataError(err)
    ) {
      throw toRuntimeRateDataUnavailableError('populated category slugs', err);
    }
    return [];
  }
}

/** Stored reviews kept out of the rating, per master id (DOS/Rate#1139). */
export const getCachedFilteredReviewCountsByMaster = cache(() =>
  withRateDataCache(
    _getFilteredReviewCountsByMaster,
    ['rate-filtered-review-counts-by-master'],
    {
      revalidate: 600,
      tags: [RATE_CACHE_TAGS.REVIEWS],
    }
  )()
);

// One Data Cache entry per normalized query for 2 minutes, so repeating a
// query does not rerun its reads (DOS/Rate#1307). The key is a hash: the
// query is up to 2 KB of caller text. A result too large for an entry (Next
// skips entries over 2 MB) is cached as a marker and read uncached. See
// MERCHANT_CACHE_WARN_BYTES for the UTF-8 vs. wrapped-entry UTF-16 budget.
const INSPECT_CACHE_MAX_BYTES = 1_500_000;
const _getCachedInspectionByKey = cache(async (query: string) => {
  const cached = await withRateDataCache(
    async (q: string) => {
      const result = await inspectProductOrShopUrlWithRadar(q);
      return Buffer.byteLength(JSON.stringify(result), 'utf8') >
        INSPECT_CACHE_MAX_BYTES
        ? { tooLarge: true as const }
        : result;
    },
    [
      // v2: masterProduct and suggestions carry the category spec template (#1684).
      'rate-inspect-v2',
      createHash('sha256').update(query).digest('hex').slice(0, 32),
    ],
    {
      revalidate: 120,
      tags: [
        RATE_CACHE_TAGS.PRODUCTS,
        RATE_CACHE_TAGS.OFFERS,
        RATE_CACHE_TAGS.REVIEWS,
        RATE_CACHE_TAGS.MERCHANTS,
      ],
    }
  )(query);
  const isTooLarge =
    Object.prototype.hasOwnProperty.call(cached, 'tooLarge') &&
    (cached as { tooLarge?: unknown }).tooLarge === true;
  return isTooLarge
    ? inspectProductOrShopUrlWithRadar(query)
    : scopeInspectionProducts(
        cached as Awaited<ReturnType<typeof inspectProductOrShopUrlWithRadar>>
      );
});

export async function getCachedInspectProductOrShopUrl(rawQuery: string) {
  const safeQuery = sanitizeCachedInspectQuery(rawQuery);
  if (!safeQuery) {
    return {
      query: '',
      matchedType: 'not_found' as const,
      parsedUrl: parseEcommerceUrlOrQuery(''),
      masterProduct: null,
      matchedOffer: null,
      allOffers: [],
      discountAnalysis: null,
      priceHistory: null,
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [],
      radarSignal: null,
    };
  }
  const inspection = await _getCachedInspectionByKey(safeQuery);
  // The "view specs" button and the suggestion buttons link the Item page
  // directly, not a master slug that redirects to it (DOS/Rate#2384). Read
  // outside the 2 minute inspection entry so it does not change its key; a
  // failed Item read keeps the master links.
  const masters: import('../../lib/rate-api').MasterProduct[] = [];
  if (inspection.masterProduct) {
    masters.push(inspection.masterProduct);
  }
  if (safeIsArray(inspection.suggestions)) {
    const suggestionLimit = Math.min(inspection.suggestions.length, 200);
    for (let i = 0; i < suggestionLimit; i += 1) {
      const suggestion = inspection.suggestions[i];
      if (suggestion) {
        masters.push(suggestion);
      }
    }
  }
  if (masters.length === 0) return inspection;
  try {
    const links = await getCachedItemLinksForMasters(masters.map((m) => m.id));
    const canonicalHrefs = buildCanonicalMasterHrefs(
      masters.map((m) => ({
        id: m.id,
        slug: m.slug,
        categorySlug: getMasterProductCategorySlug(m),
      })),
      links
    );
    return Object.keys(canonicalHrefs).length > 0
      ? { ...inspection, canonicalHrefs }
      : inspection;
  } catch {
    return inspection;
  }
}

// A product URL only needs its category, so only category_slug is kept from
// metadata and specifications: whole spec sheets would push the entry past
// the Data Cache's 2 MB limit as the catalogue grows. The Data Cache stores
// JSON, so the category map travels as entries. See MERCHANT_CACHE_WARN_BYTES
// for the UTF-8 vs. wrapped-entry UTF-16 budget.
const SITEMAP_CACHE_WARN_BYTES = 1_500_000;

// Shared with the category-path redirect (DOS/Rate#1366).
export { categorySlugOnly };

const _getCachedSitemapRowsData = withRateDataCache(
  async () => {
    const rows = await _getSitemapRows();
    const data = {
      products: rows.products.map((product) => {
        const rawMapSlug = product.category_id
          ? rows.categorySlugById.get(product.category_id)
          : undefined;
        const normalizedMapSlug =
          typeof rawMapSlug === 'string'
            ? rawMapSlug
                .replace(/\p{Cc}+/gu, '')
                .trim()
                .toLowerCase()
                .slice(0, 64)
            : undefined;
        const { metadata, specifications, ...baseProduct } = product;
        // Omit redundant metadata/specifications wrappers when category_id
        // already resolves via categorySlugById (DOS/Rate#2690).
        if (isCanonicalCategorySlug(normalizedMapSlug)) {
          return {
            ...baseProduct,
            metadata: null,
          };
        }
        const reducedMetadata = categorySlugOnly(metadata);
        const reducedSpecifications = reducedMetadata
          ? null
          : categorySlugOnly(specifications);
        return {
          ...baseProduct,
          metadata: reducedMetadata,
          ...(reducedSpecifications
            ? { specifications: reducedSpecifications }
            : {}),
        };
      }),
      merchants: rows.merchants,
      categories: [...rows.categorySlugById],
    };
    const bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
    if (bytes > SITEMAP_CACHE_WARN_BYTES) {
      log.warn('sitemap rows near the Data Cache entry limit', { bytes });
    }
    return data;
  },
  ['rate-sitemap-rows'],
  {
    revalidate: 3600,
    tags: [
      RATE_CACHE_TAGS.PRODUCTS,
      RATE_CACHE_TAGS.MERCHANTS,
      RATE_CACHE_TAGS.CATEGORIES,
    ],
  }
);

/**
 * Sitemap rows behind the tags the worker revalidates, so a new or removed
 * product reaches /sitemap.xml without a deploy (DOS/Rate#742).
 */
export const getCachedSitemapRows = cache(async (): Promise<SitemapRows> => {
  const rows = await _getCachedSitemapRowsData();
  // RATE_ITEM_MODEL on: one URL per Item, dated by its newest variant (#1155).
  const itemSlugs = await getItemSlugByVariantSlug();
  return {
    products: itemSlugs
      ? sitemapRowsByItem(rows.products, itemSlugs)
      : rows.products,
    merchants: rows.merchants,
    categorySlugById: new Map(rows.categories),
    itemSlugByVariantSlug: itemSlugs,
  };
});

export {
  _getMasterProducts as getMasterProducts,
  _getMasterProductOffersBatch as getMasterProductOffersBatch,
  _compareMasterProducts as compareMasterProducts,
  _getMerchantsList as getMerchantsList,
  _getMerchantProfileById as getMerchantProfileById,
  _getRatePlatformStats as getRatePlatformStats,
  inspectProductOrShopUrlWithRadar as inspectProductOrShopUrl,
  type AttachMerchantDiscountAnalysisOptions,
  type MerchantDiscountAnalysisWindow,
};

export {
  EXTENSION_CAPABILITY_MATRIX,
  canonicalizeProductUrl,
  detectAccessoryOrJunk,
  detectPlatformFromInput,
  evaluateExtensionPriceVerdict,
  evaluateInspectListingVerdict,
  extractStorageAndAmbiguity,
  ingestExtensionCrowdSignal,
  lookupExtensionProduct,
  resolveExtensionEntityType,
  type ExtensionCrowdIngestInput,
  type ExtensionCrowdIngestResult,
  type ExtensionEntityType,
  type ExtensionLookupParams,
  type ExtensionLookupResponse,
  type ExtensionMatchStatus,
  type ExtensionPriceAssessment,
  type ExtensionPriceVerdict,
  type ExtensionVariantCandidate,
  type PlatformCapability,
  type SupportedEcommercePlatform,
} from './extension';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
} from '@/lib/client-guards';

export {
  buildRateOpenApiSpec,
  type OpenApiOperation,
  type OpenApiParameter,
  type RateOpenApiDocument,
} from './openapi';

export {
  MAX_DEAL_RADAR_CLUSTERS,
  computeCrossPlatformDealRadarFromData,
  computeProductRadarSignal,
  getCrossPlatformDealRadar,
  getCrossPlatformDealRadarWithStatus,
  normalizeDealRadarOptions,
  type CrossPlatformDealRadarItem,
  type CrossPlatformDealRadarResponse,
  type CrossPlatformDealRadarWithStatusResult,
  type CrossPlatformPriceSpreadItem,
  type DealRadarVerdict,
} from './deals';

export {
  getItemCatalogPage,
  groupCatalogRowsByItem,
  groupCatalogRowsByItemWithStatus,
  type CatalogItemGroupingResult,
} from './item-directory';
export type { ItemCatalogRow } from '@/lib/item-directory';

export {
  getCachedMasterProductPoints,
  getMasterProductPoints,
  type MasterProductPointsData,
} from './product-points';
export type { StoredProductPointRow } from '@/lib/product-points-display';
export type {
  ApiExpertCitation,
  ExpertCitationItem,
  ExpertSourceKind,
} from '@/lib/expert-citations';
