import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  getCachedVariantCategoryDirectoryFacets,
  getMasterProductOffersBatch,
  getMasterProducts,
  type MasterProductFilterParams,
} from '@/server/rate';
import { computeProductRadarSignal } from '@/server/rate/deals';
import { radarExportFields } from '@/lib/deal-radar';
import { isOfferCurrent } from '@/lib/product-market-stats';
import {
  getMasterProductCategorySlug,
  productRatingScore5,
} from '@/lib/rate-domain';
import {
  filterExpertCriteriaScoresForOrigin,
  readExpertScoreOrigin,
} from '@/lib/expert-citations';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { listingCountForSaleState, saleStateOfMaster } from '@/lib/sale-state';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  jsonApiError,
  parseBoundedIntParam,
  parseBoundedNumberParam,
  parseBoundedPositiveIntArrayParam,
  parseBoundedStringParam,
  hasCategoryScopedSpecFilter,
  parseCatalogLocationSectorFilters,
  parseProductsFilterBounds,
  productsCatalogRateLimiter,
  rateLimitExceededResponse,
  resolveCatalogLocationSectorItemIds,
  specFiltersOutsideCategory,
  type CatalogLocationSectorFilters,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';
import type { MasterProduct, MerchantOffer } from '@/lib/rate-api';
import { listApiItems } from '@/server/rate/item-api';
import { collectServerTiming, timeStep } from '@/lib/server-timing';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
import { parseApiDisplayLocale, withApiDisplayName } from '../display-name';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_HEADER_VALUE_LENGTH = 256;

function normalizeFiniteOrUndefined(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return normalizeZero(value);
}

function normalizeFiniteOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function normalizeBoundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return normalizeZero(fallback);
  }
  const intVal = Math.trunc(normalizeZero(value));
  if (intVal < min) return normalizeZero(min);
  if (intVal > max) return normalizeZero(max);
  return normalizeZero(intVal);
}

function sanitizeToken(value: string): string {
  return sanitizeLoneSurrogates(value)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
}

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (isUnsafeKey(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !isUnsafeKey(key)) {
      appendItem(out, key);
    }
  }
  return out;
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
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachDenseOwnItem(
  value: unknown,
  visitor: (item: unknown, index: number) => void
): void {
  if (!safeIsArray(value)) return;
  const len = safeArrayLength(value);
  if (len === 0) return;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(value);
  } catch {
    return;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i];
    if (typeof k === 'string' && isArrayIndexKey(k, len)) {
      appendItem(indices, Number.parseInt(k, 10));
    }
  }
  indices.sort((a, b) => a - b);
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      entry = value[idx];
    } catch {
      continue;
    }
    visitor(entry, idx);
  }
}

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  let cur: object | null = obj;
  while (cur !== null && cur !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

type SearchParamsResult =
  { kind: 'ok'; params: URLSearchParams } | { kind: 'invalid_query' };

function isProtocolRelativeUrl(url: string): boolean {
  let i = 0;
  while (i < url.length && url.charCodeAt(i) <= 0x20) {
    i += 1;
  }
  if (i >= url.length) return false;
  const first = url.charCodeAt(i);
  if (first !== 0x2f && first !== 0x5c) return false;
  let j = i + 1;
  while (j < url.length) {
    const code = url.charCodeAt(j);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      j += 1;
      continue;
    }
    return code === 0x2f || code === 0x5c;
  }
  return false;
}

function sanitizeSearchParams(
  rawParams: URLSearchParams | null | undefined
): SearchParamsResult {
  const clean = new URLSearchParams();
  if (!rawParams) {
    return { kind: 'ok', params: clean };
  }
  try {
    if (typeof rawParams.entries !== 'function') {
      return { kind: 'ok', params: clean };
    }
    let count = 0;
    let totalChars = 0;
    for (const [rawKey, rawVal] of rawParams.entries()) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { kind: 'invalid_query' };
      }
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_query' };
      }
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || isUnsafeKey(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return { kind: 'ok', params: clean };
  }
  return { kind: 'ok', params: clean };
}

function safeGetSearchParams(request: NextRequest): SearchParamsResult {
  if (!request || typeof request !== 'object') {
    return { kind: 'ok', params: new URLSearchParams() };
  }
  try {
    if (hasNonObjectProtoProp(request, 'nextUrl')) {
      const nextUrl = request.nextUrl;
      if (nextUrl && typeof nextUrl === 'object') {
        let nextUrlOversized = false;
        try {
          if (hasNonObjectProtoProp(nextUrl, 'href')) {
            const href = (nextUrl as { href?: unknown }).href;
            if (
              typeof href === 'string' &&
              href.length > MAX_REQUEST_URL_LENGTH
            ) {
              nextUrlOversized = true;
            }
          }
        } catch {
          // Continue to searchParams or request.url fallback if href throws.
        }
        if (nextUrlOversized) {
          return { kind: 'invalid_query' };
        }
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const searchParams = nextUrl.searchParams;
          if (searchParams) {
            return sanitizeSearchParams(searchParams);
          }
        }
      }
    }
  } catch {
    // Fallback to request.url below.
  }

  let rawUrl: unknown;
  try {
    if (hasNonObjectProtoProp(request, 'url')) {
      rawUrl = request.url;
    }
  } catch {
    // Preserve safe fallback on throwing url getter or revoked Proxy.
    return { kind: 'ok', params: new URLSearchParams() };
  }

  if (typeof rawUrl === 'string' && rawUrl.length > 0) {
    if (rawUrl.length > MAX_REQUEST_URL_LENGTH) {
      return { kind: 'invalid_query' };
    }
    const cleanedUrl = sanitizeLoneSurrogates(rawUrl);
    if (
      cleanedUrl.length === 0 ||
      cleanedUrl.length > MAX_REQUEST_URL_LENGTH ||
      isProtocolRelativeUrl(cleanedUrl)
    ) {
      return { kind: 'invalid_query' };
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(cleanedUrl, 'https://rate.vn');
    } catch {
      return { kind: 'invalid_query' };
    }
    return sanitizeSearchParams(parsedUrl.searchParams);
  }

  return { kind: 'ok', params: new URLSearchParams() };
}

function safeGetParam(sp: URLSearchParams, key: string): string | null {
  if (isUnsafeKey(key)) return null;
  try {
    const val = sp.get(key);
    return typeof val === 'string' ? sanitizeLoneSurrogates(val) : null;
  } catch {
    return null;
  }
}

function safeParseDisplayLocale(
  request: NextRequest,
  sp: URLSearchParams
): SupportedRateLocale {
  const fromSp = safeGetParam(sp, 'locale');
  if (fromSp !== null) {
    return normalizeRateLocale(fromSp);
  }
  try {
    return parseApiDisplayLocale(request);
  } catch {
    return 'vi';
  }
}

function setHeaderDeduplicated(
  headers: Record<string, string>,
  existingByLower: Map<string, string>,
  key: string,
  value: string
): void {
  const lower = key.toLowerCase();
  const prevKey = existingByLower.get(lower);
  if (prevKey && prevKey !== key) {
    delete headers[prevKey];
  }
  setOwnProperty(headers, key, value);
  existingByLower.set(lower, key);
}

function buildCorsHeaders(
  extra?: Record<string, string>
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  const existingByLower = new Map<string, string>();
  const corsKeys = safeOwnRecordKeys(
    PUBLIC_API_CORS_HEADERS as Record<string, unknown>
  );
  for (let i = 0; i < corsKeys.length; i += 1) {
    const key = corsKeys[i];
    if (key === undefined) continue;
    const val = safeGetOwn(
      PUBLIC_API_CORS_HEADERS as Record<string, unknown>,
      key
    );
    if (typeof val === 'string') {
      setHeaderDeduplicated(
        headers,
        existingByLower,
        key,
        sanitizeLoneSurrogates(val)
      );
    }
  }
  if (extra && isPlainRecord(extra)) {
    const extraKeys = safeOwnRecordKeys(extra);
    for (let i = 0; i < extraKeys.length; i += 1) {
      const key = extraKeys[i];
      if (key === undefined) continue;
      const val = safeGetOwn(extra, key);
      if (typeof val === 'string') {
        const cleanVal = sanitizeToken(val);
        if (cleanVal.length > 0) {
          setHeaderDeduplicated(headers, existingByLower, key, cleanVal);
        }
      }
    }
  }
  setHeaderDeduplicated(
    headers,
    existingByLower,
    'X-Content-Type-Options',
    'nosniff'
  );
  return headers;
}

function buildErrorHeaders(
  rateLimitHeaders: Record<string, string> | undefined
): Record<string, string> {
  const errorHeaders = Object.create(null) as Record<string, string>;
  const freshnessLower = DATA_FRESHNESS_HEADER.toLowerCase();
  if (rateLimitHeaders) {
    const rlKeys = safeOwnRecordKeys(rateLimitHeaders);
    for (let i = 0; i < rlKeys.length; i += 1) {
      const key = rlKeys[i];
      if (key === undefined) continue;
      const lower = key.toLowerCase();
      if (lower === 'cache-control' || lower === freshnessLower) continue;
      const val = safeGetOwn(rateLimitHeaders, key);
      if (typeof val === 'string') {
        setOwnProperty(errorHeaders, key, val);
      }
    }
  }
  setOwnProperty(errorHeaders, 'Cache-Control', 'no-store');
  setOwnProperty(errorHeaders, DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  return buildCorsHeaders(errorHeaders);
}

function isSafeHeaderValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_HEADER_VALUE_LENGTH &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    PRINTABLE_ASCII_HEADER_VALUE_RE.test(value)
  );
}

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

const DEFAULT_PRODUCTS_RATE_LIMIT = 120;
const DEFAULT_PRODUCTS_WINDOW_SECONDS = 60;

function safeBuildPublicPolicyRateLimitHeaders(
  limit: unknown
): Record<string, string> | undefined {
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? limit
      : DEFAULT_PRODUCTS_RATE_LIMIT;
  try {
    const headers = buildPublicPolicyRateLimitHeaders(
      safeLimit,
      DEFAULT_PRODUCTS_WINDOW_SECONDS
    );
    return isPlainRecord(headers)
      ? (headers as Record<string, string>)
      : undefined;
  } catch {
    return undefined;
  }
}

function withActiveRateLimitHeaders(
  rateLimitCheck: RateLimitCheckResult | null
): Record<string, string> | undefined {
  let fallbackLimit: unknown = DEFAULT_PRODUCTS_RATE_LIMIT;
  if (rateLimitCheck) {
    try {
      fallbackLimit = rateLimitCheck.limit ?? DEFAULT_PRODUCTS_RATE_LIMIT;
    } catch {
      fallbackLimit = DEFAULT_PRODUCTS_RATE_LIMIT;
    }
    try {
      const headers = buildRateLimitHeaders(rateLimitCheck);
      if (isPlainRecord(headers)) {
        const out = Object.create(null) as Record<string, string>;
        copySafeOwnProperties(out, headers);
        const limitHeader = safeGetOwn(out, 'RateLimit-Limit');
        if (typeof limitHeader === 'string' && isSafeHeaderValue(limitHeader)) {
          const cleanLimit = limitHeader.trim();
          if (/^[1-9]\d*$/.test(cleanLimit)) {
            setOwnProperty(
              out,
              'RateLimit-Policy',
              `${cleanLimit};w=${DEFAULT_PRODUCTS_WINDOW_SECONDS}`
            );
            return out;
          }
        }
        return safeBuildPublicPolicyRateLimitHeaders(fallbackLimit);
      }
    } catch {
      // Fall back to active limiter policy headers below.
    }
  }
  return safeBuildPublicPolicyRateLimitHeaders(fallbackLimit);
}

function safeExtractRecordsFreshness(
  ...inputs: Parameters<typeof extractRecordsFreshness>
): string {
  try {
    const raw = extractRecordsFreshness(...inputs);
    if (isSafeHeaderValue(raw)) {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  } catch {
    // Freshness extraction failures must never break valid catalog responses.
  }
  return DATA_FRESHNESS_UNKNOWN;
}

function copySafeOwnProperties(
  target: Record<string, unknown>,
  source: unknown
): void {
  if (!isPlainRecord(source)) return;
  const keys = safeOwnRecordKeys(source);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || isUnsafeKey(cleanKey)) continue;
    const val = safeGetOwn(source, key);
    setOwnProperty(target, cleanKey, val);
  }
}

function safeDensePlainOffers(rawOffers: unknown): MerchantOffer[] {
  const out: MerchantOffer[] = [];
  forEachDenseOwnItem(rawOffers, (item) => {
    if (isPlainRecord(item)) {
      appendItem(out, item as unknown as MerchantOffer);
    }
  });
  return out;
}

function safeMapGetOffers(
  offersByMasterId: unknown,
  masterId: string
): MerchantOffer[] {
  if (!masterId) return [];
  try {
    if (offersByMasterId instanceof Map) {
      return safeDensePlainOffers(offersByMasterId.get(masterId));
    }
  } catch {
    return [];
  }
  return [];
}

function safeCountCurrentOffers(offers: readonly MerchantOffer[]): number {
  let count = 0;
  for (let i = 0; i < offers.length; i += 1) {
    const offer = offers[i];
    if (!offer) continue;
    try {
      if (isOfferCurrent(offer)) {
        count += 1;
      }
    } catch {
      // Ignore malformed offer records.
    }
  }
  return count;
}

function safeNormalizePositiveIntArray(values: unknown): number[] | undefined {
  if (!safeIsArray(values)) return undefined;
  const out: number[] = [];
  forEachDenseOwnItem(values, (item) => {
    if (
      typeof item === 'number' &&
      Number.isFinite(item) &&
      Number.isInteger(item) &&
      item > 0
    ) {
      appendItem(out, normalizeZero(item));
    }
  });
  return out.length > 0 ? out : undefined;
}

function safeStringArray(values: unknown): string[] | undefined {
  if (!safeIsArray(values)) return undefined;
  const out: string[] = [];
  forEachDenseOwnItem(values, (item) => {
    if (typeof item === 'string') {
      const cleaned = sanitizeLoneSurrogates(item);
      if (cleaned.length > 0) {
        appendItem(out, cleaned);
      }
    }
  });
  return out.length > 0 ? out : undefined;
}

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: buildCorsHeaders({
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    }),
  });
  try {
    const existing = response.headers.get('X-Content-Type-Options');
    if (
      typeof existing !== 'string' ||
      existing.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Preserve 204 preflight response if header mutation fails.
  }
  return response;
}

export function parseBooleanFlag(raw: string | null): boolean | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = sanitizeToken(raw).toLowerCase();
  return cleaned === '1' || cleaned === 'true' ? true : undefined;
}

const SCOPED_ALL_PAGE_SIZE = 500;
// 20k rows, well above the catalogue; bounds the cost of a deep offset.
const SCOPED_ALL_MAX_PAGES = 40;
/** The deepest offset `category=all` with a spec filter pages to (#1308). */
export const SCOPED_ALL_MAX_OFFSET = 2_000;

/**
 * `category=all` with a spec filter some category lacks: only products whose
 * own category has every requested filter, paged after that cut so pages
 * stay exact (DOS/Rate#1184). Reads the catalogue in pages of 500.
 */
async function getAllCategoryProductsWithSpecFilters(
  filterParams: MasterProductFilterParams
): Promise<MasterProduct[]> {
  const offset = normalizeBoundedInt(filterParams.offset, 0, 0, 100_000);
  const limit = normalizeBoundedInt(filterParams.limit, 24, 1, 100);
  const wanted = offset + limit;
  const kept: MasterProduct[] = [];
  for (let page = 0; page < SCOPED_ALL_MAX_PAGES; page += 1) {
    const rows = await getMasterProducts({
      ...filterParams,
      offset: page * SCOPED_ALL_PAGE_SIZE,
      limit: SCOPED_ALL_PAGE_SIZE,
    });
    let rowCount = 0;
    forEachDenseOwnItem(rows, (entry) => {
      rowCount += 1;
      if (!isPlainRecord(entry)) return;
      const product = entry as unknown as MasterProduct;
      const slug = getMasterProductCategorySlug(product);
      const outside = specFiltersOutsideCategory(slug, filterParams);
      if (safeIsArray(outside) && safeArrayLength(outside) === 0) {
        appendItem(kept, product);
      }
    });
    if (kept.length >= wanted || rowCount < SCOPED_ALL_PAGE_SIZE) break;
  }
  return kept.slice(offset, wanted);
}

const ITEM_GROUP_SORTS = new Set([
  'default',
  'price_asc',
  'price_desc',
  'merchants_desc',
  'newest',
] as const);

/**
 * `group=item`, or null to answer the variant list (flag off, or the Item
 * tables missing). Spec filters and rating sort are per variant until
 * `search_items_v1` (#1155), so they answer 400 here.
 */
async function answerItemGroup(
  categorySlug: string,
  filterParams: MasterProductFilterParams,
  locationFilters: CatalogLocationSectorFilters,
  locale: SupportedRateLocale,
  rateLimitCheck: RateLimitCheckResult
): Promise<NextResponse | null> {
  const locationAndSectorFilters: string[] = [];
  if (isPlainRecord(locationFilters)) {
    if (safeGetOwn(locationFilters, 'provinceCode')) {
      appendItem(locationAndSectorFilters, 'province');
    }
    if (safeGetOwn(locationFilters, 'districtCode')) {
      appendItem(locationAndSectorFilters, 'district');
    }
    if (safeGetOwn(locationFilters, 'sectorSlug')) {
      appendItem(locationAndSectorFilters, 'sector');
    }
    if (safeGetOwn(locationFilters, 'bankType')) {
      appendItem(locationAndSectorFilters, 'bankType');
    }
  }
  const specFilters: string[] = [];
  if (filterParams.minRating !== undefined)
    appendItem(specFilters, 'minRating');
  if (
    safeIsArray(filterParams.ramGb) &&
    safeArrayLength(filterParams.ramGb) > 0
  ) {
    appendItem(specFilters, 'ramGb');
  }
  if (
    safeIsArray(filterParams.storageGb) &&
    safeArrayLength(filterParams.storageGb) > 0
  ) {
    appendItem(specFilters, 'storageGb');
  }
  if (filterParams.minBatteryMah !== undefined) {
    appendItem(specFilters, 'minBatteryMah');
  }
  if (filterParams.minRefreshRateHz !== undefined) {
    appendItem(specFilters, 'minRefreshHz');
  }
  if (filterParams.minFastChargingW !== undefined) {
    appendItem(specFilters, 'minFastChargeW');
  }
  if (filterParams.has5g) appendItem(specFilters, 'has5g');
  if (filterParams.hasNfc) appendItem(specFilters, 'hasNfc');
  if (filterParams.maxScreenSizeInch !== undefined) {
    appendItem(specFilters, 'compactScreen');
  }
  if (filterParams.sort === 'rating_desc') {
    appendItem(specFilters, 'sort=rating_desc');
  }
  if (locationAndSectorFilters.length > 0) {
    const combined: string[] = [];
    for (let i = 0; i < locationAndSectorFilters.length; i += 1) {
      const f = locationAndSectorFilters[i];
      if (f !== undefined) appendItem(combined, f);
    }
    for (let i = 0; i < specFilters.length; i += 1) {
      const f = specFilters[i];
      if (f !== undefined) appendItem(combined, f);
    }
    return jsonApiError(
      400,
      `Filters not available with group=item: ${combined.join(', ')}`,
      undefined,
      buildCorsHeaders(withActiveRateLimitHeaders(rateLimitCheck))
    );
  }
  const sort = filterParams.sort ?? 'default';
  const offset = normalizeBoundedInt(filterParams.offset, 0, 0, 100_000);
  const limit = normalizeBoundedInt(filterParams.limit, 24, 1, 100);
  const rows = await listApiItems(categorySlug, {
    brands: filterParams.brands,
    search: filterParams.search,
    minPrice: filterParams.minPrice,
    maxPrice: filterParams.maxPrice,
    sort: ITEM_GROUP_SORTS.has(sort as never) ? (sort as 'default') : 'default',
    limit,
    offset,
  });
  // Only once the Item tables answered: without them the request is the
  // variant list as before, filters included (DOS/Rate#1158).
  if (rows === null) return null;
  if (specFilters.length > 0) {
    return jsonApiError(
      400,
      `Filters not available with group=item: ${specFilters.join(', ')}`,
      undefined,
      buildCorsHeaders(withActiveRateLimitHeaders(rateLimitCheck))
    );
  }
  const data: unknown[] = [];
  forEachDenseOwnItem(rows, (entry) => {
    if (!isPlainRecord(entry)) return;
    const row = entry as unknown as Parameters<typeof withApiDisplayName>[0];
    const rowCategorySlug =
      categorySlug !== 'all'
        ? categorySlug
        : getMasterProductCategorySlug(
            row as unknown as Parameters<typeof getMasterProductCategorySlug>[0]
          );
    appendItem(
      data,
      withApiDisplayName(row, locale, {
        categorySlug: rowCategorySlug,
      })
    );
  });
  const payload = Object.create(null) as Record<string, unknown>;
  setOwnProperty(payload, 'ok', true);
  setOwnProperty(payload, 'category', categorySlug);
  setOwnProperty(payload, 'group', 'item');
  setOwnProperty(payload, 'count', data.length);
  setOwnProperty(payload, 'offset', offset);
  setOwnProperty(payload, 'data', data);
  return NextResponse.json(payload, {
    status: 200,
    headers: buildCorsHeaders({
      ...safeBuildPublicPolicyRateLimitHeaders(rateLimitCheck.limit),
      'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
      [DATA_FRESHNESS_HEADER]: safeExtractRecordsFreshness(rows),
    }),
  });
}

const VALID_PRODUCT_SORTS = new Set<
  NonNullable<MasterProductFilterParams['sort']>
>([
  'default',
  'price_asc',
  'price_desc',
  'rating_desc',
  'merchants_desc',
  'newest',
]);

/**
 * GET /api/v1/rate/products
 * Structured JSON Backend API for Web Client, Browser Extension MV3, and Partners.
 * Supports 10-Field-Groups multi-criteria filtering, sorting, and optional directory facets.
 * Each product carries its category's spec view, as rate.vn shows it
 * (DOS/Rate#1166). A spec filter the category's template does not have
 * (`has5g` on smartwatches, `ramGb` or `compactScreen` on earbuds) answers
 * 400, so a filter never returns a product whose body contradicts it
 * (DOS/Rate#1184). On `category=all` such a filter keeps only products whose
 * own category has it: `has5g=1` returns 5G phones, tablets and laptops,
 * never watches or earbuds.
 * With `RATE_ITEM_MODEL` on, `group=item` lists Items (one row per product
 * line, with its variants) instead of variants; it takes the category, brand,
 * search, price and sort filters, and answers 400 for spec filters, which
 * stay per variant. Without `group=item`, or with the flag off, the response
 * is the variant list as before (DOS/Rate#1158, Q7).
 */
async function handleProductsGet(request: NextRequest): Promise<NextResponse> {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    let requestHeaders = new Headers();
    try {
      const rawHeaders = request.headers;
      if (rawHeaders && typeof rawHeaders.get === 'function') {
        requestHeaders = rawHeaders;
      }
    } catch {
      // Fall back to empty headers for malformed or revoked request objects.
    }
    rateLimitCheck = productsCatalogRateLimiter.check(
      extractClientRateLimitKey(requestHeaders)
    );
    const liveRateLimitHeaders = withActiveRateLimitHeaders(rateLimitCheck);
    if (!rateLimitCheck.allowed) {
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 120 catalog requests per minute.',
        buildCorsHeaders({
          'Cache-Control': 'no-store',
          [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
        }),
        60,
        { ...rateLimitCheck, windowSeconds: 60 }
      );
    }

    const spResult = safeGetSearchParams(request);
    if (spResult.kind === 'invalid_query') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid request URL or query parameters',
          code: 'INVALID_QUERY',
        },
        {
          status: 400,
          headers: buildErrorHeaders(liveRateLimitHeaders),
        }
      );
    }
    const sp = spResult.params;
    const locale = safeParseDisplayLocale(request, sp);
    const filterBounds = parseProductsFilterBounds(sp);
    if (!filterBounds || !isPlainRecord(filterBounds)) {
      return jsonApiError(
        400,
        'Invalid category slug or price filter range (minPrice must not exceed maxPrice)',
        undefined,
        buildCorsHeaders(liveRateLimitHeaders)
      );
    }
    const rawCategorySlug = safeGetOwn(filterBounds, 'categorySlug');
    if (typeof rawCategorySlug !== 'string' || rawCategorySlug.length === 0) {
      return jsonApiError(
        400,
        'Invalid category slug or price filter range (minPrice must not exceed maxPrice)',
        undefined,
        buildCorsHeaders(liveRateLimitHeaders)
      );
    }
    const categorySlug = sanitizeLoneSurrogates(rawCategorySlug);
    const brands = safeStringArray(safeGetOwn(filterBounds, 'brands'));
    const minPrice = normalizeFiniteOrUndefined(
      safeGetOwn(filterBounds, 'minPrice')
    );
    const maxPrice = normalizeFiniteOrUndefined(
      safeGetOwn(filterBounds, 'maxPrice')
    );
    const locationFilterResult = parseCatalogLocationSectorFilters(
      categorySlug,
      {
        province: safeGetParam(sp, 'province'),
        district: safeGetParam(sp, 'district'),
        sector: safeGetParam(sp, 'sector'),
        bankType: safeGetParam(sp, 'bankType'),
      }
    );
    if (!locationFilterResult.ok) {
      return jsonApiError(
        400,
        sanitizeLoneSurrogates(locationFilterResult.error),
        undefined,
        buildCorsHeaders(liveRateLimitHeaders)
      );
    }
    const locationFilters = locationFilterResult.filters;
    const includeFacets = Boolean(parseBooleanFlag(safeGetParam(sp, 'facets')));

    const rawSort = sanitizeToken(
      safeGetParam(sp, 'sort') ?? ''
    ).toLowerCase() as MasterProductFilterParams['sort'];
    const sort: NonNullable<MasterProductFilterParams['sort']> =
      rawSort && VALID_PRODUCT_SORTS.has(rawSort) ? rawSort : 'default';
    const limit = normalizeBoundedInt(
      parseBoundedIntParam(safeGetParam(sp, 'limit'), 24, 1, 100),
      24,
      1,
      100
    );
    const offset = normalizeBoundedInt(
      parseBoundedIntParam(safeGetParam(sp, 'offset'), 0, 0, 100_000),
      0,
      0,
      100_000
    );

    const compactRaw =
      safeGetParam(sp, 'compactScreen') || safeGetParam(sp, 'compact');
    const maxScreenSizeInch = parseBooleanFlag(compactRaw)
      ? 6.2
      : normalizeFiniteOrUndefined(parseBoundedNumberParam(compactRaw, 1, 30));

    const rawSearch = parseBoundedStringParam(safeGetParam(sp, 'q'), 160);
    const search =
      typeof rawSearch === 'string' && rawSearch.length > 0
        ? sanitizeLoneSurrogates(rawSearch)
        : undefined;

    const filterParams: MasterProductFilterParams = {
      categorySlug,
      brands,
      search,
      minPrice,
      maxPrice,
      minRating: normalizeFiniteOrUndefined(
        parseBoundedNumberParam(
          safeGetParam(sp, 'minRating') || safeGetParam(sp, 'rating'),
          0,
          5
        )
      ),
      ramGb: safeNormalizePositiveIntArray(
        parseBoundedPositiveIntArrayParam(
          safeGetParam(sp, 'ramGb') || safeGetParam(sp, 'ram'),
          2048
        )
      ),
      storageGb: safeNormalizePositiveIntArray(
        parseBoundedPositiveIntArrayParam(
          safeGetParam(sp, 'storageGb') ||
            safeGetParam(sp, 'storage') ||
            safeGetParam(sp, 'rom'),
          65536
        )
      ),
      minBatteryMah: parseBooleanFlag(safeGetParam(sp, 'bigBattery'))
        ? 5000
        : normalizeFiniteOrUndefined(
            parseBoundedNumberParam(
              safeGetParam(sp, 'minBatteryMah') || safeGetParam(sp, 'battery'),
              100,
              100000
            )
          ),
      minRefreshRateHz: parseBooleanFlag(safeGetParam(sp, 'highRefresh'))
        ? 120
        : normalizeFiniteOrUndefined(
            parseBoundedNumberParam(
              safeGetParam(sp, 'minRefreshHz') || safeGetParam(sp, 'hz'),
              30,
              1000
            )
          ),
      minFastChargingW: parseBooleanFlag(safeGetParam(sp, 'fastCharge'))
        ? 45
        : normalizeFiniteOrUndefined(
            parseBoundedNumberParam(
              safeGetParam(sp, 'minFastChargeW') || safeGetParam(sp, 'charge'),
              1,
              500
            )
          ),
      has5g: parseBooleanFlag(
        safeGetParam(sp, 'has5g') || safeGetParam(sp, '5g')
      ),
      hasNfc: parseBooleanFlag(
        safeGetParam(sp, 'hasNfc') || safeGetParam(sp, 'nfc')
      ),
      maxScreenSizeInch,
      sort,
      limit,
      offset,
    };

    if (
      sanitizeToken(safeGetParam(sp, 'group') ?? '').toLowerCase() === 'item'
    ) {
      const itemResponse = await answerItemGroup(
        categorySlug,
        filterParams,
        locationFilters,
        locale,
        rateLimitCheck
      );
      if (itemResponse) return itemResponse;
    }

    const unsupportedFilters = specFiltersOutsideCategory(
      categorySlug,
      filterParams
    );
    if (
      safeIsArray(unsupportedFilters) &&
      safeArrayLength(unsupportedFilters) > 0
    ) {
      const cleanUnsupported: string[] = [];
      forEachDenseOwnItem(unsupportedFilters, (item) => {
        if (typeof item === 'string') {
          appendItem(cleanUnsupported, sanitizeLoneSurrogates(item));
        }
      });
      if (cleanUnsupported.length > 0) {
        return jsonApiError(
          400,
          `Filters not available for category ${categorySlug}: ${cleanUnsupported.join(', ')}`,
          undefined,
          buildCorsHeaders(liveRateLimitHeaders)
        );
      }
    }

    // `category=all` with a spec filter pages through the catalogue in this
    // process, so its offset is capped (DOS/Rate#1308).
    if (
      categorySlug === 'all' &&
      hasCategoryScopedSpecFilter(filterParams) &&
      offset > SCOPED_ALL_MAX_OFFSET
    ) {
      return jsonApiError(
        400,
        `offset above ${SCOPED_ALL_MAX_OFFSET} is not available for category=all with spec filters`,
        undefined,
        buildCorsHeaders(liveRateLimitHeaders)
      );
    }

    // Each database round trip is timed into a Server-Timing header, so a slow
    // answer shows which read took the time (DOS/Rate#1353).
    const {
      result: { products, facets, offersByMasterId },
      header: serverTiming,
    } = await collectServerTiming(async () => {
      const resolvedItemIds = await timeStep('location', () =>
        resolveCatalogLocationSectorItemIds(categorySlug, locationFilters)
      );
      const effectiveFilterParams: MasterProductFilterParams =
        resolvedItemIds !== undefined
          ? { ...filterParams, itemIds: resolvedItemIds }
          : filterParams;

      const [rawProducts, rawFacets] = await Promise.all([
        categorySlug === 'all' &&
        hasCategoryScopedSpecFilter(effectiveFilterParams)
          ? getAllCategoryProductsWithSpecFilters(effectiveFilterParams)
          : getMasterProducts(effectiveFilterParams),
        includeFacets
          ? // Variant counts: API v1 stays per variant until `group=item`
            // (design doc 5.2, task 11).
            timeStep('facets', () =>
              getCachedVariantCategoryDirectoryFacets(categorySlug)
            )
          : Promise.resolve(null),
      ]);
      const denseProducts: MasterProduct[] = [];
      const productIds: string[] = [];
      forEachDenseOwnItem(rawProducts, (entry) => {
        if (!isPlainRecord(entry)) return;
        const prod = entry as unknown as MasterProduct;
        appendItem(denseProducts, prod);
        const id = safeGetOwn(entry, 'id');
        if (typeof id === 'string' && id.length > 0) {
          appendItem(productIds, id);
        }
      });
      const offersMap = await getMasterProductOffersBatch(productIds);
      return {
        products: denseProducts,
        facets: rawFacets,
        offersByMasterId: offersMap,
      };
    });

    const data: unknown[] = [];
    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      if (!p || !isPlainRecord(p)) continue;
      const rawId = safeGetOwn(p as unknown as Record<string, unknown>, 'id');
      const id = typeof rawId === 'string' ? rawId : '';
      const offers = safeMapGetOffers(offersByMasterId, id);
      const pCategorySlug = getMasterProductCategorySlug(p);
      const itemRecord = Object.create(null) as Record<string, unknown>;
      copySafeOwnProperties(
        itemRecord,
        applyCategorySpecTemplate(pCategorySlug, p)
      );
      const resolvedOrigin = readExpertScoreOrigin(p);
      if (resolvedOrigin === 'automated_benchmark') {
        const rawExpertCriteria = safeGetOwn(
          itemRecord,
          'expert_criteria_scores'
        );
        if (rawExpertCriteria !== undefined && rawExpertCriteria !== null) {
          setOwnProperty(
            itemRecord,
            'expert_criteria_scores',
            filterExpertCriteriaScoresForOrigin(
              rawExpertCriteria,
              pCategorySlug,
              resolvedOrigin
            )
          );
        }
      }
      setOwnProperty(
        itemRecord,
        'rating_score_5',
        normalizeFiniteOrNull(productRatingScore5(p))
      );
      copySafeOwnProperties(itemRecord, {
        deal_radar: radarExportFields(computeProductRadarSignal(p, offers)),
      });
      setOwnProperty(
        itemRecord,
        'sale_state',
        saleStateOfMaster(
          p,
          listingCountForSaleState(
            offers.length,
            safeCountCurrentOffers(offers)
          )
        )
      );
      appendItem(
        data,
        withApiDisplayName(
          itemRecord as unknown as Parameters<typeof withApiDisplayName>[0],
          locale,
          { categorySlug: pCategorySlug }
        )
      );
    }

    const body = Object.create(null) as Record<string, unknown>;
    setOwnProperty(body, 'ok', true);
    setOwnProperty(body, 'category', categorySlug);
    setOwnProperty(body, 'count', data.length);
    setOwnProperty(body, 'offset', offset);
    setOwnProperty(body, 'data', data);
    if (facets && isPlainRecord(facets)) {
      setOwnProperty(body, 'facets', facets);
    }

    const extraHeaders = Object.create(null) as Record<string, string>;
    copySafeOwnProperties(
      extraHeaders,
      safeBuildPublicPolicyRateLimitHeaders(rateLimitCheck.limit)
    );
    setOwnProperty(
      extraHeaders,
      'Cache-Control',
      'public, s-maxage=60, stale-while-revalidate=300'
    );
    setOwnProperty(
      extraHeaders,
      DATA_FRESHNESS_HEADER,
      safeExtractRecordsFreshness(products, offersByMasterId)
    );
    if (typeof serverTiming === 'string' && serverTiming.length > 0) {
      const cleanTiming = sanitizeToken(serverTiming);
      if (cleanTiming.length > 0) {
        setOwnProperty(extraHeaders, 'Server-Timing', cleanTiming);
      }
    }

    return NextResponse.json(body, {
      status: 200,
      headers: buildCorsHeaders(extraHeaders),
    });
  } catch (error) {
    const errorHeaders = buildErrorHeaders(
      withActiveRateLimitHeaders(rateLimitCheck)
    );

    if (safeIsRateDataUnavailableError(error)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Products catalog is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        {
          status: 503,
          headers: errorHeaders,
        }
      );
    }

    return jsonApiError(
      500,
      'Failed to fetch products catalog',
      safeIsError(error) ? error : undefined,
      errorHeaders
    );
  }
}

export async function GET(request: NextRequest) {
  const readElapsedMs = startMonotonicTimer();

  let userAgent: string | null = null;
  try {
    const rawUa = extractRequestUserAgent(request);
    userAgent = typeof rawUa === 'string' ? rawUa : null;
  } catch {
    userAgent = null;
  }

  let response: NextResponse;
  try {
    response = await handleProductsGet(request);
  } catch (error) {
    const isOutage = safeIsRateDataUnavailableError(error);
    response = NextResponse.json(
      isOutage
        ? {
            ok: false,
            error: 'Products catalog is temporarily unavailable',
            code: 'SERVICE_UNAVAILABLE',
          }
        : {
            ok: false,
            error: 'Failed to fetch products catalog',
          },
      {
        status: isOutage ? 503 : 500,
        headers: buildCorsHeaders({
          'Cache-Control': 'no-store',
          [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
        }),
      }
    );
  }

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Never let freshness header enforcement reject a built response.
  }

  try {
    const exposeHeaders = response.headers.get('Access-Control-Expose-Headers');
    if (exposeHeaders && !exposeHeaders.includes(DATA_FRESHNESS_HEADER)) {
      response.headers.set(
        'Access-Control-Expose-Headers',
        `${exposeHeaders}, ${DATA_FRESHNESS_HEADER}`
      );
    }
  } catch {
    // Never let CORS expose-header enforcement reject a built response.
  }

  try {
    const existingNosniff = response.headers.get('X-Content-Type-Options');
    if (
      typeof existingNosniff !== 'string' ||
      existingNosniff.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Never let nosniff header enforcement reject a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/products',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
