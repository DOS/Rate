import { NextRequest, NextResponse } from 'next/server';
import {
  applyCategorySpecTemplate,
  plausibleOffers,
} from '@repo/shared-data/rules';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  computeProductRadarSignal,
  getCachedFilteredReviewCountsByMaster,
  getCachedMasterProducts,
  getMasterProductCategorySlug,
  getMasterProductOffersBatch,
} from '@/server/rate';
import { EMPTY_RADAR_SIGNAL, radarExportFields } from '@/lib/deal-radar';
import { isOfferCurrent, isOfferNonNew } from '@/lib/product-market-stats';
import type { MasterProduct, MerchantOffer } from '@/lib/rate-api';
import { isNonRetailCategoryOrEntity } from '@/lib/rate-domain';
import { readExpertScoreOrigin } from '@/lib/expert-citations';
import { getCategoryFilterSchema } from '@/lib/category-filters';
import {
  categoryCriteriaForSlug,
  displayedScore5,
  normalizeLeaderboardCategory,
  normalizeLeaderboardCriterion,
  normalizeLeaderboardPriceSegment,
  rankMasterProductsForLeaderboard,
} from '@/lib/leaderboard-engine';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
} from '@/server/rate/agent-telemetry';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseBoundedIntParam,
  parseBoundedStringParam,
} from '@/server/rate/api-handler';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import type { SupportedRateLocale } from '@/lib/rate-i18n';
import { parseApiDisplayLocale } from '../display-name';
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
  sliceUtf16Safe,
} from '@/lib/client-guards';

export const revalidate = 300;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_LOCALE_PARAM_LENGTH = 64;
const MAX_LEADERBOARD_ITEMS = 500;
const MAX_LEADERBOARD_RADAR_OFFERS = 20_000;
const MAX_KEY_SPEC_DEPTH = 4;
const MAX_KEY_SPEC_KEYS = 64;
const MAX_KEY_SPEC_ARRAY_ITEMS = 64;

type ExtractedSearchParams =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'error'; readonly error: unknown };

function safeFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (UNSAFE_KEYS.has(key) || obj === null || typeof obj !== 'object') {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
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
    if (typeof key === 'string' && !UNSAFE_KEYS.has(key)) {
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

function denseArrayItems<T>(
  input: unknown,
  maxItems: number = MAX_LEADERBOARD_ITEMS
): T[] {
  const out: T[] = [];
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
    const k = ownKeys[i];
    if (typeof k === 'string' && isArrayIndexKey(k, len)) {
      appendItem(indices, Number.parseInt(k, 10));
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      appendItem(out, entry as T);
    }
  }
  return out;
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_KEY_SPEC_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;
  if (safeIsArray(value)) {
    const dense = denseArrayItems<unknown>(value, MAX_KEY_SPEC_ARRAY_ITEMS);
    const out: unknown[] = [];
    for (let i = 0; i < dense.length; i += 1) {
      appendItem(out, sanitizeJsonValue(dense[i], depth + 1));
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const keys = safeOwnRecordKeys(value);
    const out: Record<string, unknown> = {};
    const limit = Math.min(keys.length, MAX_KEY_SPEC_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
      const prop = safeGetOwn(value, key);
      if (prop === undefined) continue;
      setOwnProperty(out, cleanKey, sanitizeJsonValue(prop, depth + 1));
    }
    return out;
  }
  return undefined;
}

function sanitizeFilteredReviewCounts(
  rawCounts: unknown
): Record<string, number> {
  const out = Object.create(null) as Record<string, number>;
  if (!isPlainRecord(rawCounts)) return out;
  const keys = safeOwnRecordKeys(rawCounts);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
    const val = safeFiniteNumber(safeGetOwn(rawCounts, key));
    if (val !== null && val >= 0) {
      setOwnProperty(out, cleanKey, val);
    }
  }
  return out;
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

function copyBoundedSearchParams(
  rawParams: unknown
):
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'unreadable' } {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return { kind: 'unreadable' };
  }
  let hasEntries = false;
  try {
    hasEntries = hasNonObjectProtoProp(rawParams, 'entries');
  } catch {
    return { kind: 'unreadable' };
  }
  if (!hasEntries) {
    return { kind: 'unreadable' };
  }
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return { kind: 'unreadable' };
  }
  if (typeof entriesFn !== 'function') {
    return { kind: 'unreadable' };
  }

  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    const iterator = (entriesFn as (this: unknown) => Iterable<unknown>).call(
      rawParams
    );
    if (
      iterator === null ||
      iterator === undefined ||
      typeof (iterator as { [Symbol.iterator]?: unknown })[Symbol.iterator] !==
        'function'
    ) {
      return { kind: 'unreadable' };
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { kind: 'invalid_url' };
      }
      if (!safeIsArray(entry) || entry.length < 2) {
        return { kind: 'unreadable' };
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return { kind: 'unreadable' };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || UNSAFE_KEYS.has(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function isMalformedRawUrl(rawUrl: string): boolean {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return true;
  }
  const trimmedUrl = rawUrl.trim();
  return (
    trimmedUrl.length === 0 ||
    trimmedUrl.startsWith('//') ||
    trimmedUrl.startsWith('/\\') ||
    trimmedUrl.startsWith('\\')
  );
}

function parseValidatedRawUrl(rawUrl: string): URL | null {
  if (isMalformedRawUrl(rawUrl)) {
    return null;
  }
  const trimmedUrl = rawUrl.trim();
  try {
    const isRelative = trimmedUrl.startsWith('/');
    const parsed = isRelative
      ? new URL(trimmedUrl, 'https://rate.vn')
      : new URL(trimmedUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (isRelative && parsed.origin !== 'https://rate.vn') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function extractBoundedSearchParams(request: unknown): ExtractedSearchParams {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { kind: 'error', error: new TypeError('Invalid request object') };
  }

  let hasNextUrl = false;
  try {
    hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');
  } catch (error) {
    return { kind: 'error', error };
  }

  let nextUrlParams: URLSearchParams | null = null;
  if (hasNextUrl) {
    let nextUrl: unknown;
    try {
      nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    } catch (error) {
      return { kind: 'error', error };
    }

    if (
      nextUrl !== null &&
      typeof nextUrl === 'object' &&
      !safeIsArray(nextUrl)
    ) {
      try {
        if (hasNonObjectProtoProp(nextUrl, 'href')) {
          const href = (nextUrl as { href?: unknown }).href;
          if (
            href !== undefined &&
            (typeof href !== 'string' || parseValidatedRawUrl(href) === null)
          ) {
            return { kind: 'invalid_url' };
          }
        }
      } catch {
        // Fall back to searchParams or request.url if nextUrl.href throws.
      }

      try {
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const sp = (nextUrl as { searchParams?: unknown }).searchParams;
          const copied = copyBoundedSearchParams(sp);
          if (copied.kind === 'invalid_url') {
            return copied;
          }
          if (copied.kind === 'ok') {
            nextUrlParams = copied.params;
          }
        }
      } catch {
        // Fall back to request.url when nextUrl.searchParams throws.
      }
    }
  }

  let hasUrl = false;
  try {
    hasUrl = hasNonObjectProtoProp(request, 'url');
  } catch (error) {
    return { kind: 'error', error };
  }

  if (hasUrl) {
    let rawUrl: unknown;
    try {
      rawUrl = (request as { url?: unknown }).url;
    } catch (error) {
      return { kind: 'error', error };
    }
    if (rawUrl !== undefined) {
      if (typeof rawUrl !== 'string') {
        return { kind: 'invalid_url' };
      }
      const parsed = parseValidatedRawUrl(rawUrl);
      if (parsed === null) {
        return { kind: 'invalid_url' };
      }
      if (nextUrlParams !== null) {
        return { kind: 'ok', params: nextUrlParams };
      }
      const copied = copyBoundedSearchParams(parsed.searchParams);
      if (copied.kind === 'ok') {
        return copied;
      }
      return { kind: 'invalid_url' };
    }
  }

  if (nextUrlParams !== null) {
    return { kind: 'ok', params: nextUrlParams };
  }

  return { kind: 'ok', params: new URLSearchParams() };
}

function safeSearchParam(sp: URLSearchParams, key: string): string | null {
  try {
    const raw = URLSearchParams.prototype.get.call(sp, key);
    return typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : null;
  } catch {
    return null;
  }
}

function safeDisplayLocale(searchParams: URLSearchParams): SupportedRateLocale {
  try {
    const fromParam = safeSearchParam(searchParams, 'locale');
    if (fromParam === null) {
      return 'vi';
    }
    const bounded = sliceUtf16Safe(fromParam, MAX_LOCALE_PARAM_LENGTH);
    const synthetic = Object.create(null) as { url: string };
    synthetic.url = `https://rate.vn/api/v1/rate/leaderboard?locale=${encodeURIComponent(bounded)}`;
    return parseApiDisplayLocale(synthetic as unknown as Request);
  } catch {
    return 'vi';
  }
}

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

function safeScopeProduct(product: MasterProduct): MasterProduct {
  try {
    const categorySlug = getMasterProductCategorySlug(product);
    const scoped = applyCategorySpecTemplate(categorySlug, product);
    return isPlainRecord(scoped) ? (scoped as MasterProduct) : product;
  } catch {
    return product;
  }
}

function safeIsNonRetail(
  categorySlug: unknown,
  product: Record<string, unknown>
): boolean {
  try {
    const rawEntityType = safeGetOwn(product, 'entity_type');
    return isNonRetailCategoryOrEntity(
      typeof categorySlug === 'string' ? categorySlug : '',
      typeof rawEntityType === 'string' ? rawEntityType : null
    );
  } catch {
    return false;
  }
}

function safeComputeRadarSignal(
  product: MasterProduct,
  offers: MerchantOffer[]
) {
  try {
    const signal = computeProductRadarSignal(product, offers);
    return isPlainRecord(signal) ? signal : EMPTY_RADAR_SIGNAL;
  } catch {
    return EMPTY_RADAR_SIGNAL;
  }
}

function safeFormatDisplayName(
  product: MasterProduct,
  locale: SupportedRateLocale,
  categorySlug: string,
  fallbackName: string
): string {
  try {
    const formatted = formatProductDisplayTitle(product, locale, {
      categorySlug,
    });
    if (typeof formatted === 'string' && formatted.length > 0) {
      return sanitizeLoneSurrogates(formatted);
    }
  } catch {
    // Fall back to sanitized raw name when display title formatting throws.
  }
  return sanitizeLoneSurrogates(fallbackName);
}

function safeReadExpertScoreOrigin(
  existingOrigin: unknown,
  product: MasterProduct
) {
  if (existingOrigin !== undefined && existingOrigin !== null) {
    return existingOrigin;
  }
  try {
    return readExpertScoreOrigin(product);
  } catch {
    return null;
  }
}

function safeDisplayedScore5(score: number): number | null {
  try {
    const displayed = displayedScore5(score);
    return typeof displayed === 'number' && Number.isFinite(displayed)
      ? normalizeZero(displayed)
      : null;
  } catch {
    return null;
  }
}

function safeDirectorySlug(category: string): string {
  try {
    const schema = getCategoryFilterSchema(category);
    if (schema && typeof schema.directorySlug === 'string') {
      return sanitizeLoneSurrogates(schema.directorySlug);
    }
  } catch {
    // Fall back to canonical category slug if filter schema lookup throws.
  }
  return sanitizeLoneSurrogates(category);
}

function safeMapGetOffers(
  offersMap: unknown,
  masterId: string
): MerchantOffer[] {
  try {
    if (offersMap instanceof Map) {
      return denseArrayItems<MerchantOffer>(
        offersMap.get(masterId),
        MAX_LEADERBOARD_RADAR_OFFERS
      );
    }
  } catch {
    // Fall back to empty offers list if map access throws.
  }
  return [];
}

function safeCriteriaKeys(slug: string): string[] {
  try {
    const raw = categoryCriteriaForSlug(slug);
    const dense = denseArrayItems<string>(raw, 32);
    const out: string[] = [];
    for (let i = 0; i < dense.length; i += 1) {
      const key = dense[i];
      if (typeof key === 'string' && !UNSAFE_KEYS.has(key)) {
        appendItem(out, sanitizeLoneSurrogates(key));
      }
    }
    return out;
  } catch {
    return [];
  }
}

const PUBLIC_API_NOSNIFF_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Content-Type-Options': 'nosniff',
};

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_NOSNIFF_HEADERS,
  });
}

function startMonotonicTimer(): () => number {
  try {
    if (typeof globalThis.performance?.now === 'function') {
      const start = globalThis.performance.now();
      if (typeof start === 'number' && Number.isFinite(start)) {
        return () => {
          try {
            const end = globalThis.performance.now();
            if (typeof end === 'number' && Number.isFinite(end)) {
              const delta = end - start;
              return delta > 0 ? normalizeZero(delta) : 0;
            }
          } catch {
            // Ignore clock read failure.
          }
          return 0;
        };
      }
    }
  } catch {
    // Fall through to Date.now fallback.
  }
  try {
    const start = Date.now();
    if (typeof start === 'number' && Number.isFinite(start)) {
      return () => {
        try {
          const end = Date.now();
          if (typeof end === 'number' && Number.isFinite(end)) {
            const delta = end - start;
            return delta > 0 ? normalizeZero(delta) : 0;
          }
        } catch {
          // Ignore clock read failure.
        }
        return 0;
      };
    }
  } catch {
    // Ignore clock read failure.
  }
  return () => 0;
}

function safeFilterPlausibleCurrentOffers(offers: unknown): MerchantOffer[] {
  const dense = denseArrayItems<MerchantOffer>(
    offers,
    MAX_LEADERBOARD_RADAR_OFFERS
  );
  if (dense.length === 0) return [];
  const currentNew: MerchantOffer[] = [];
  for (let i = 0; i < dense.length; i += 1) {
    const offer = dense[i];
    if (!isPlainRecord(offer)) continue;
    try {
      // Touch offer fields inside the guard because isOfferCurrent/isOfferNonNew
      // swallow getter throws instead of rejecting malformed offers.
      void offer.availability;
      void offer.observed_at;
      void offer.platform;
      void (offer as { title?: unknown }).title;
      void offer.price_current;
      if (isOfferCurrent(offer) && !isOfferNonNew(offer)) {
        appendItem(currentNew, offer);
      }
    } catch {
      // Skip malformed offers whose getters throw during freshness or condition checks.
    }
  }
  if (currentNew.length === 0) return [];
  try {
    const plausible = plausibleOffers(currentNew);
    return denseArrayItems<MerchantOffer>(
      plausible,
      MAX_LEADERBOARD_RADAR_OFFERS
    );
  } catch {
    return [];
  }
}

function buildFreshnessOffersByMasterId(
  masterIds: readonly string[],
  offersByMasterId: unknown
): Map<string, MerchantOffer[]> {
  const filtered = new Map<string, MerchantOffer[]>();
  if (
    !offersByMasterId ||
    typeof offersByMasterId !== 'object' ||
    !(offersByMasterId instanceof Map)
  ) {
    return filtered;
  }
  const seen = new Set<string>();
  for (let i = 0; i < masterIds.length; i += 1) {
    const masterId = masterIds[i];
    if (typeof masterId !== 'string' || !masterId || seen.has(masterId)) {
      continue;
    }
    seen.add(masterId);
    let rawOffers: unknown;
    try {
      rawOffers = offersByMasterId.get(masterId);
    } catch {
      continue;
    }
    const plausibleCurrent = safeFilterPlausibleCurrentOffers(rawOffers);
    if (plausibleCurrent.length > 0) {
      filtered.set(masterId, plausibleCurrent);
    }
  }
  return filtered;
}

function safeExtractRecordsFreshness(
  records: unknown,
  offersByMasterId?: unknown
): string {
  try {
    const freshness = extractRecordsFreshness(records, offersByMasterId);
    return typeof freshness === 'string' && freshness.length > 0
      ? freshness
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

async function handleLeaderboardGet(req: NextRequest) {
  try {
    const extracted = extractBoundedSearchParams(req);
    if (extracted.kind === 'error') {
      return jsonApiError(
        500,
        'Failed to compute Rate leaderboard ranking',
        safeIsError(extracted.error) ? extracted.error : undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
    if (extracted.kind === 'invalid_url') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid request URL',
          code: 'INVALID_QUERY',
        },
        {
          status: 400,
          headers: PUBLIC_API_ERROR_HEADERS,
        }
      );
    }

    const searchParams = extracted.params;
    const locale = safeDisplayLocale(searchParams);
    const rawCat = (
      parseBoundedStringParam(
        safeSearchParam(searchParams, 'category') ||
          safeSearchParam(searchParams, 'cat'),
        32
      ) || 'smartphones'
    )
      .toLowerCase()
      .trim();
    const category =
      rawCat === 'all' ? 'all' : normalizeLeaderboardCategory(rawCat);
    const criterion = normalizeLeaderboardCriterion(
      safeSearchParam(searchParams, 'criterion')
    );
    const priceSegment = normalizeLeaderboardPriceSegment(
      safeSearchParam(searchParams, 'price')
    );
    const brand =
      parseBoundedStringParam(safeSearchParam(searchParams, 'brand'), 64) ||
      'all';
    const query =
      parseBoundedStringParam(safeSearchParam(searchParams, 'q'), 160) || '';
    const limit = normalizeZero(
      parseBoundedIntParam(safeSearchParam(searchParams, 'limit'), 20, 1, 50)
    );

    // Brand, price segment, query and the criterion ranking all run on this
    // list, so it must be the whole category, not its 100 best-rated models
    // (DOS/Rate#473). 500 is getMasterProducts' cap.
    let filteredCountsDegraded = false;
    const [rawProducts, rawFilteredReviewCounts] = await Promise.all([
      getCachedMasterProducts({
        categorySlug: category,
        limit: 500,
        sort: 'rating_desc',
      }),
      // A failed count read shows no blocked count (still true) instead of
      // failing the whole ranking (DOS/Rate#1139), but must not cache publicly
      // with s-maxage (DOS/Rate#4895).
      Promise.resolve()
        .then(() => getCachedFilteredReviewCountsByMaster())
        .catch(() => {
          filteredCountsDegraded = true;
          return {} as Record<string, number>;
        }),
    ]);

    const allProducts = denseArrayItems<(typeof rawProducts)[number]>(
      rawProducts,
      MAX_LEADERBOARD_ITEMS
    );
    const filteredReviewCounts = sanitizeFilteredReviewCounts(
      rawFilteredReviewCounts
    );

    const scopedProducts: typeof allProducts = [];
    for (let i = 0; i < allProducts.length; i += 1) {
      const p = allProducts[i];
      if (!isPlainRecord(p)) continue;
      appendItem(scopedProducts, safeScopeProduct(p));
    }

    const rawRanked = rankMasterProductsForLeaderboard(scopedProducts, {
      category,
      criterion,
      priceSegment,
      brand,
      query,
      filteredReviewCounts,
    });
    const ranked = denseArrayItems<(typeof rawRanked)[number]>(
      rawRanked,
      MAX_LEADERBOARD_ITEMS
    );

    const pageCount = Math.min(ranked.length, limit);
    const pageRanked: typeof ranked = [];
    for (let i = 0; i < pageCount; i += 1) {
      const entry = ranked[i];
      if (entry) appendItem(pageRanked, entry);
    }

    const retailMasterIds: string[] = [];
    for (let i = 0; i < pageRanked.length; i += 1) {
      const r = pageRanked[i];
      if (!r || !isPlainRecord(r.product)) continue;
      if (
        safeIsNonRetail(
          r.categorySlug,
          r.product as unknown as Record<string, unknown>
        )
      ) {
        continue;
      }
      const id = safeGetOwn(r.product, 'id');
      if (typeof id === 'string' && id.length > 0) {
        appendItem(retailMasterIds, id);
      }
    }

    const offersByMasterId =
      retailMasterIds.length > 0
        ? await getMasterProductOffersBatch(retailMasterIds)
        : new Map<string, MerchantOffer[]>();

    const items: Array<Record<string, unknown>> = [];
    for (let i = 0; i < pageRanked.length; i += 1) {
      const r = pageRanked[i];
      if (!r || !isPlainRecord(r.product)) continue;
      try {
        const isNonRetail = safeIsNonRetail(
          r.categorySlug,
          r.product as unknown as Record<string, unknown>
        );
        const productId = safeGetOwn(r.product, 'id');
        const offers =
          isNonRetail || typeof productId !== 'string' || productId.length === 0
            ? []
            : safeMapGetOffers(offersByMasterId, productId);
        const rawSignal = isNonRetail
          ? EMPTY_RADAR_SIGNAL
          : safeComputeRadarSignal(r.product, offers);
        const rawKeySpecs = safeGetOwn(r.product, 'key_specs');
        const keySpecs = isPlainRecord(rawKeySpecs)
          ? (sanitizeJsonValue(rawKeySpecs) as Record<string, unknown>)
          : {};
        const ratingScore = safeDisplayedScore5(r.userScore5);
        const rawName = typeof r.name === 'string' ? r.name : '';
        const categorySlug =
          typeof r.categorySlug === 'string' ? r.categorySlug : '';
        const item = {
          rank: normalizeZero(r.rank),
          slug:
            typeof r.slug === 'string' ? sanitizeLoneSurrogates(r.slug) : '',
          name: sanitizeLoneSurrogates(rawName),
          display_name: safeFormatDisplayName(
            r.product,
            locale,
            categorySlug,
            rawName
          ),
          brand:
            typeof r.brand === 'string' ? sanitizeLoneSurrogates(r.brand) : '',
          model:
            typeof r.model === 'string' ? sanitizeLoneSurrogates(r.model) : '',
          category: sanitizeLoneSurrogates(categorySlug),
          product_url:
            typeof r.productHref === 'string'
              ? sanitizeLoneSurrogates(r.productHref)
              : '',
          thumbnail:
            typeof r.thumbnail === 'string'
              ? sanitizeLoneSurrogates(r.thumbnail)
              : r.thumbnail,
          active_criterion: criterion,
          active_score_5: normalizeZero(r.activeScore5),
          active_score_10: normalizeZero(r.activeScore10),
          combined_score_5: normalizeZero(r.combinedScore5),
          user_score_5: normalizeZero(r.userScore5),
          rating_score_5: ratingScore,
          expert_score_10:
            typeof r.expertScore10 === 'number' &&
            Number.isFinite(r.expertScore10)
              ? normalizeZero(r.expertScore10)
              : r.expertScore10,
          expert_score_origin: safeReadExpertScoreOrigin(
            r.expertScoreOrigin,
            r.product
          ),
          authentic_review_count: normalizeZero(r.authenticReviewCount),
          filtered_noise_review_count: normalizeZero(
            r.filteredNoiseReviewCount
          ),
          criteria_scores: r.criteria,
          category_criteria_scores: r.categoryCriteria,
          category_criteria_keys: safeCriteriaKeys(categorySlug),
          min_price:
            typeof r.minPrice === 'number' && Number.isFinite(r.minPrice)
              ? normalizeZero(r.minPrice)
              : r.minPrice,
          max_price:
            typeof r.maxPrice === 'number' && Number.isFinite(r.maxPrice)
              ? normalizeZero(r.maxPrice)
              : r.maxPrice,
          merchant_count: normalizeZero(r.merchantCount),
          key_specs: keySpecs,
          deal_radar: radarExportFields(rawSignal),
          radar_signal: radarExportFields(rawSignal),
        };
        appendItem(items, item);
      } catch {
        // Isolate malformed ranked row failures so remaining leaderboard items still render.
      }
    }

    const firstCategory =
      items.length > 0 && typeof items[0]?.category === 'string'
        ? items[0].category
        : undefined;
    const compareCategory =
      category === 'all' ? firstCategory || 'smartphones' : category;
    const seenCompareItemIds = new Set<string>();
    const top3Slugs: string[] = [];
    const top3Limit = Math.min(pageRanked.length, 3);
    for (let i = 0; i < top3Limit; i += 1) {
      const r = pageRanked[i];
      if (!r || !isPlainRecord(r.product)) continue;
      if (category === 'all' && r.categorySlug !== compareCategory) {
        continue;
      }
      const rawItemId = safeGetOwn(r.product, 'item_id');
      const itemId =
        typeof rawItemId === 'string'
          ? sanitizeLoneSurrogates(rawItemId).trim()
          : '';
      if (itemId) {
        if (seenCompareItemIds.has(itemId)) continue;
        seenCompareItemIds.add(itemId);
      }
      const cleanSlug =
        typeof r.slug === 'string' ? sanitizeLoneSurrogates(r.slug) : '';
      if (cleanSlug) {
        appendItem(top3Slugs, cleanSlug);
      }
    }

    const encodedTop3Slugs: string[] = [];
    for (let i = 0; i < top3Slugs.length; i += 1) {
      const slug = top3Slugs[i];
      if (slug) appendItem(encodedTop3Slugs, encodeURIComponent(slug));
    }
    const compareTop3Url =
      encodedTop3Slugs.length >= 2
        ? `/compare?cat=${encodeURIComponent(compareCategory)}&slugs=${encodedTop3Slugs.join(',')}`
        : null;

    const directory = category === 'all' ? 'all' : safeDirectorySlug(category);

    const podiumTop3: Array<Record<string, unknown>> = [];
    const podiumLimit = Math.min(items.length, 3);
    for (let i = 0; i < podiumLimit; i += 1) {
      const item = items[i];
      if (item) appendItem(podiumTop3, item);
    }

    const payload = {
      directory,
      category,
      criterion,
      price_segment: priceSegment,
      brand,
      category_criteria_keys:
        category === 'all' ? null : safeCriteriaKeys(category),
      total_matched: normalizeZero(ranked.length),
      returned_count: normalizeZero(items.length),
      compare_top_3_url: compareTop3Url,
      podium_top_3: podiumTop3,
      items,
    };

    const pageProducts: MasterProduct[] = [];
    for (let i = 0; i < pageRanked.length; i += 1) {
      const entry = pageRanked[i];
      if (entry && isPlainRecord(entry.product)) {
        appendItem(pageProducts, entry.product);
      }
    }
    const freshnessOffersByMasterId = buildFreshnessOffersByMasterId(
      retailMasterIds,
      offersByMasterId
    );

    return NextResponse.json(
      {
        ok: true,
        ...payload,
        data: payload,
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_NOSNIFF_HEADERS,
          [DATA_FRESHNESS_HEADER]: safeExtractRecordsFreshness(
            pageProducts,
            freshnessOffersByMasterId
          ),
          'Cache-Control': filteredCountsDegraded
            ? 'no-store'
            : 'public, s-maxage=300, stale-while-revalidate=600',
        },
      }
    );
  } catch (err) {
    if (safeIsRateDataUnavailableError(err)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Leaderboard data is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        {
          status: 503,
          headers: PUBLIC_API_ERROR_HEADERS,
        }
      );
    }
    return jsonApiError(
      500,
      'Failed to compute Rate leaderboard ranking',
      safeIsError(err) ? err : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}

export async function GET(req: NextRequest) {
  const readElapsedMs = startMonotonicTimer();

  let userAgent: string | null = null;
  try {
    const rawUa = extractRequestUserAgent(req);
    userAgent = typeof rawUa === 'string' ? rawUa : null;
  } catch {
    userAgent = null;
  }

  let response: NextResponse;
  try {
    response = await handleLeaderboardGet(req);
  } catch (err) {
    if (safeIsRateDataUnavailableError(err)) {
      response = NextResponse.json(
        {
          ok: false,
          error: 'Leaderboard data is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        {
          status: 503,
          headers: PUBLIC_API_ERROR_HEADERS,
        }
      );
    } else {
      response = jsonApiError(
        500,
        'Failed to compute Rate leaderboard ranking',
        safeIsError(err) ? err : undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
  }

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Never let freshness header enforcement break a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/leaderboard',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
