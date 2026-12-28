import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  getCachedMasterProductBySlug,
  getCachedMasterProductExpertCitations,
  getCachedMasterProductOffers,
  getCachedMasterProductPriceHistory,
  getCachedMasterProductReviews,
  getCachedMasterProductReviewSummary,
} from '@/server/rate';
import { computeProductRadarSignal } from '@/server/rate/deals';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import { isOfferCurrent } from '@/lib/product-market-stats';
import {
  readRawExpertCriteriaScores,
  type MasterProductPriceHistorySummary,
  type MerchantOffer,
} from '@/lib/rate-api';
import {
  getMasterProductCategorySlug,
  isNonRetailCategoryOrEntity,
  productRatingScore5,
  resolveCompareExpertRating10,
} from '@/lib/rate-domain';
import {
  filterExpertCriteriaScoresForOrigin,
  mergeExpertScoreOrigins,
  readExpertScoreOrigin,
  resolveExpertScoreOrigin,
  toApiExpertCitation,
} from '@/lib/expert-citations';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { listingCountForSaleState, saleStateOfMaster } from '@/lib/sale-state';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  resolveNewestFreshnessIso,
} from '@/server/rate/agent-telemetry';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  withPublicOfferReviewRisk,
} from '@/server/rate/api-handler';
import {
  buildApiItemFields,
  resolveApiItemContext,
} from '@/server/rate/item-api';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import { parseApiDisplayLocale, withApiDisplayName } from '../../display-name';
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

type RouteContext = {
  params: Promise<{ slug: string }>;
};

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const PRODUCT_SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_LOCALE_PARAM_LENGTH = 64;

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function normalizeFiniteOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function sanitizeHeaderValue(value: string): string {
  return sanitizeLoneSurrogates(value)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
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

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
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

function isMalformedRawUrl(rawUrl: string): boolean {
  return (
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  );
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
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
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

function safeGetSearchParams(request: NextRequest): SearchParamsResult {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { kind: 'ok', params: new URLSearchParams() };
  }

  try {
    if (hasNonObjectProtoProp(request, 'nextUrl')) {
      const nextUrl = request.nextUrl;
      if (
        nextUrl !== null &&
        typeof nextUrl === 'object' &&
        !safeIsArray(nextUrl)
      ) {
        try {
          if (hasNonObjectProtoProp(nextUrl, 'href')) {
            const href = (nextUrl as { href?: unknown }).href;
            if (typeof href === 'string' && isMalformedRawUrl(href)) {
              return { kind: 'invalid_url' };
            }
          }
        } catch {
          // Continue to searchParams or request.url fallback if href throws.
        }
        try {
          if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
            const copied = copyBoundedSearchParams(nextUrl.searchParams);
            if (copied.kind === 'ok' || copied.kind === 'invalid_url') {
              return copied;
            }
          }
        } catch {
          // Fall back to request.url below.
        }
      }
    }
  } catch {
    // Fallback to request.url below (e.g. revoked Proxy or throwing getter).
  }

  try {
    if (hasNonObjectProtoProp(request, 'url')) {
      const rawUrl = request.url;
      if (typeof rawUrl === 'string' && rawUrl.length > 0) {
        if (isMalformedRawUrl(rawUrl)) {
          return { kind: 'invalid_url' };
        }
        let parsed: URL;
        try {
          parsed = rawUrl.startsWith('/')
            ? new URL(rawUrl, 'https://rate.vn')
            : new URL(rawUrl);
        } catch {
          return { kind: 'invalid_url' };
        }
        if (
          (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
          (rawUrl.startsWith('/') && parsed.origin !== 'https://rate.vn')
        ) {
          return { kind: 'invalid_url' };
        }
        const copied = copyBoundedSearchParams(parsed.searchParams);
        if (copied.kind === 'ok') {
          return copied;
        }
        return { kind: 'invalid_url' };
      }
    }
  } catch {
    // Return empty params on revoked Proxy or throwing request.url getter.
  }

  return { kind: 'ok', params: new URLSearchParams() };
}

function safeGetParam(sp: URLSearchParams, key: string): string | null {
  if (UNSAFE_KEYS.has(key)) return null;
  try {
    const val = sp.get(key);
    return typeof val === 'string' ? sanitizeLoneSurrogates(val) : null;
  } catch {
    return null;
  }
}

function safeParseDisplayLocale(sp: URLSearchParams): SupportedRateLocale {
  const fromSp = safeGetParam(sp, 'locale');
  if (fromSp === null) {
    return 'vi';
  }
  try {
    const bounded = sliceUtf16Safe(fromSp, MAX_LOCALE_PARAM_LENGTH);
    const synthetic = Object.create(null) as { url: string };
    synthetic.url = `https://rate.vn/api/v1/rate/products?locale=${encodeURIComponent(bounded)}`;
    return parseApiDisplayLocale(synthetic as unknown as NextRequest);
  } catch {
    return normalizeRateLocale(fromSp);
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
        const cleanVal = sanitizeHeaderValue(val);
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
    if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
    const val = safeGetOwn(source, key);
    setOwnProperty(target, cleanKey, val);
  }
}

async function safeResolveSlugParam(
  context: RouteContext
): Promise<string | null> {
  if (!isPlainRecord(context)) return null;
  const paramsPromise = safeGetOwn(context, 'params');
  if (!paramsPromise) return null;
  let resolved: unknown;
  try {
    resolved = await (paramsPromise as Promise<unknown>);
  } catch {
    return null;
  }
  if (!isPlainRecord(resolved)) return null;
  const rawSlug = safeGetOwn(resolved, 'slug');
  if (typeof rawSlug !== 'string') return null;
  const cleanSlug = sanitizeLoneSurrogates(rawSlug).trim();
  if (
    !cleanSlug ||
    cleanSlug.length > 120 ||
    !PRODUCT_SLUG_RE.test(cleanSlug)
  ) {
    return null;
  }
  return cleanSlug;
}

function cloneOwnPlainRecordStrict(
  record: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined || UNSAFE_KEYS.has(key)) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
    // Read own enumerable values without an inner catch so a throwing getter
    // skips the malformed record instead of crashing downstream serialization.
    const val = record[key];
    setOwnProperty(out, cleanKey, val);
  }
  return out;
}

function safeDensePlainArray<T>(raw: unknown): T[] {
  const out: T[] = [];
  forEachDenseOwnItem(raw, (item) => {
    if (!isPlainRecord(item)) return;
    try {
      appendItem(out, cloneOwnPlainRecordStrict(item) as unknown as T);
    } catch {
      // Skip malformed records with throwing getters.
    }
  });
  return out;
}

function safeMapPublicOffers(offers: readonly MerchantOffer[]): unknown[] {
  try {
    const mapped = offers.map(withPublicOfferReviewRisk);
    const out: unknown[] = [];
    for (let i = 0; i < mapped.length; i += 1) {
      const item = mapped[i];
      if (!isPlainRecord(item)) {
        throw new TypeError('Malformed public offer');
      }
      appendItem(out, cloneOwnPlainRecordStrict(item));
    }
    return out;
  } catch {
    const out: unknown[] = [];
    for (let i = 0; i < offers.length; i += 1) {
      const offer = offers[i];
      if (!offer || !isPlainRecord(offer)) continue;
      try {
        const mapped = withPublicOfferReviewRisk(offer);
        if (!isPlainRecord(mapped)) continue;
        appendItem(out, cloneOwnPlainRecordStrict(mapped));
      } catch {
        // Skip malformed offer records or throwing getters.
      }
    }
    return out;
  }
}

function safeMapPublicCitations(
  expertCitations: readonly Awaited<
    ReturnType<typeof getCachedMasterProductExpertCitations>
  >[number][]
): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < expertCitations.length; i += 1) {
    const citation = expertCitations[i];
    if (!citation || !isPlainRecord(citation)) continue;
    try {
      const snapshot = cloneOwnPlainRecordStrict(
        citation as unknown as Record<string, unknown>
      ) as unknown as Parameters<typeof toApiExpertCitation>[0];
      appendItem(out, toApiExpertCitation(snapshot));
    } catch {
      // Skip malformed expert citation records or throwing getters.
    }
  }
  return out;
}

function safeFilterCurrentOffers(
  offers: readonly MerchantOffer[]
): MerchantOffer[] {
  try {
    return offers.filter((o) => isOfferCurrent(o));
  } catch {
    const out: MerchantOffer[] = [];
    for (let i = 0; i < offers.length; i += 1) {
      const offer = offers[i];
      if (!offer) continue;
      try {
        if (isOfferCurrent(offer)) {
          appendItem(out, offer);
        }
      } catch {
        // Ignore malformed offer records with throwing getters.
      }
    }
    return out;
  }
}

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: buildCorsHeaders(),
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

/**
 * GET /api/v1/rate/products/[slug]
 * Returns canonical Master Product (10 Field Groups), cross-platform merchant offers,
 * time-series Price History + Fake Discount Detection, and JReviews Dual-Rating & AI Review Summary.
 * Designed for Rate Web UI, Rate Browser Extension (MV3), and ecosystem consumers.
 * The product carries the category's spec view, as rate.vn shows it: no
 * screen, RAM, storage or camera for earbuds and no 5G for a watch
 * (DOS/Rate#1166).
 * With `RATE_ITEM_MODEL` on, the slug may be an Item's or an old variant's;
 * `product` is the selected variant (`?v=`, the slug's own, else the Item's
 * default) and the response adds `item`, `variants`, `selected_variant` and
 * `unknown_variant_offers` (DOS/Rate#1158). With the flag off the response
 * is unchanged.
 */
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

function collectChunkedFreshness(
  items: readonly unknown[],
  target: string[]
): void {
  for (let i = 0; i < items.length; i += 200) {
    const chunkFreshness = extractRecordsFreshness(items.slice(i, i + 200));
    if (
      typeof chunkFreshness === 'string' &&
      chunkFreshness.length > 0 &&
      chunkFreshness !== DATA_FRESHNESS_UNKNOWN
    ) {
      appendItem(target, chunkFreshness);
    }
  }
}

function safeExtractProductDetailFreshness(
  productRecord: Record<string, unknown>,
  offers: readonly unknown[],
  unknownOffers: readonly unknown[]
): string {
  try {
    const candidates: string[] = [];
    const productFreshness = extractRecordsFreshness(productRecord);
    if (
      typeof productFreshness === 'string' &&
      productFreshness.length > 0 &&
      productFreshness !== DATA_FRESHNESS_UNKNOWN
    ) {
      appendItem(candidates, productFreshness);
    }
    if (offers.length > 0) {
      collectChunkedFreshness(offers, candidates);
    }
    if (unknownOffers.length > 0) {
      collectChunkedFreshness(unknownOffers, candidates);
    }
    return candidates.length > 0
      ? resolveNewestFreshnessIso(candidates)
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

async function handleProductDetailGet(
  request: NextRequest,
  context: RouteContext
) {
  try {
    const searchParamsResult = safeGetSearchParams(request);
    if (searchParamsResult.kind === 'invalid_url') {
      const invalidQueryBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(invalidQueryBody, 'ok', false);
      setOwnProperty(invalidQueryBody, 'error', 'Invalid request query');
      setOwnProperty(invalidQueryBody, 'code', 'INVALID_QUERY');
      return NextResponse.json(invalidQueryBody, {
        status: 400,
        headers: buildCorsHeaders({
          'Cache-Control': 'no-store',
        }),
      });
    }
    const sp = searchParamsResult.params;
    const locale = safeParseDisplayLocale(sp);
    const cleanSlug = await safeResolveSlugParam(context);
    if (!cleanSlug) {
      return jsonApiError(
        400,
        'Invalid product slug',
        undefined,
        buildCorsHeaders({
          'Cache-Control': 'no-store',
        })
      );
    }

    const variantParam = safeGetParam(sp, 'v');
    let itemContext = await resolveApiItemContext(cleanSlug, variantParam);
    // Read before the product, so missing Item columns fall back to the
    // whole response as before, not only to fewer fields.
    const itemFields =
      itemContext && isPlainRecord(itemContext)
        ? await buildApiItemFields(itemContext)
        : null;
    if (!itemFields || !isPlainRecord(itemFields)) itemContext = null;

    let selectedSlug = cleanSlug;
    if (itemContext && isPlainRecord(itemContext)) {
      const selected = safeGetOwn(
        itemContext as unknown as Record<string, unknown>,
        'selected'
      );
      if (isPlainRecord(selected)) {
        const candidateSlug = safeGetOwn(selected, 'slug');
        if (typeof candidateSlug === 'string' && candidateSlug.length > 0) {
          selectedSlug = sanitizeLoneSurrogates(candidateSlug);
        }
      }
    }

    const storedProduct = await getCachedMasterProductBySlug(selectedSlug);

    if (!storedProduct || !isPlainRecord(storedProduct)) {
      const notFoundBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(notFoundBody, 'ok', false);
      setOwnProperty(notFoundBody, 'error', 'Product not found');
      setOwnProperty(notFoundBody, 'code', 'NOT_FOUND');
      return NextResponse.json(notFoundBody, {
        status: 404,
        headers: buildCorsHeaders({
          'Cache-Control': 'no-store',
        }),
      });
    }

    const categorySlug = getMasterProductCategorySlug(storedProduct);
    const product = applyCategorySpecTemplate(categorySlug, storedProduct);
    const rawEntityType = safeGetOwn(
      storedProduct as unknown as Record<string, unknown>,
      'entity_type'
    );
    const isNonRetail = isNonRetailCategoryOrEntity(
      categorySlug,
      typeof rawEntityType === 'string' ? rawEntityType : undefined
    );

    let citationItemId: string | null = null;
    if (itemContext && isPlainRecord(itemContext)) {
      const itemObj = safeGetOwn(
        itemContext as unknown as Record<string, unknown>,
        'item'
      );
      if (isPlainRecord(itemObj)) {
        const itemIdVal = safeGetOwn(itemObj, 'id');
        if (typeof itemIdVal === 'string' && itemIdVal.length > 0) {
          citationItemId = sanitizeLoneSurrogates(itemIdVal);
        }
      }
    }
    if (citationItemId === null) {
      const storedItemId = safeGetOwn(
        storedProduct as unknown as Record<string, unknown>,
        'item_id'
      );
      if (typeof storedItemId === 'string' && storedItemId.length > 0) {
        citationItemId = sanitizeLoneSurrogates(storedItemId);
      }
    }

    const rawProductId = safeGetOwn(
      product as unknown as Record<string, unknown>,
      'id'
    );
    const productId = typeof rawProductId === 'string' ? rawProductId : '';
    const rawProductSlug = safeGetOwn(
      product as unknown as Record<string, unknown>,
      'slug'
    );
    const productSlug =
      typeof rawProductSlug === 'string' ? rawProductSlug : cleanSlug;

    const [rawOffers, rawReviews, rawExpertCitations] = await Promise.all([
      isNonRetail
        ? Promise.resolve<MerchantOffer[]>([])
        : getCachedMasterProductOffers(productId),
      getCachedMasterProductReviews(productId),
      getCachedMasterProductExpertCitations(
        productSlug,
        citationItemId,
        productId
      ),
    ]);

    const offers = safeDensePlainArray<MerchantOffer>(rawOffers);
    const reviews =
      safeDensePlainArray<
        Awaited<ReturnType<typeof getCachedMasterProductReviews>>[number]
      >(rawReviews);
    const expertCitations =
      safeDensePlainArray<
        Awaited<
          ReturnType<typeof getCachedMasterProductExpertCitations>
        >[number]
      >(rawExpertCitations);

    const [reviewSummary, priceHistory] = await Promise.all([
      getCachedMasterProductReviewSummary(productId, reviews),
      isNonRetail
        ? Promise.resolve<MasterProductPriceHistorySummary>({
            points: [],
            byOffer: {},
            lowestEverPrice: null,
            lowestEverDate: null,
            lowestEverMerchant: null,
            highestEverPrice: null,
            currentMinPrice: null,
            fakeDiscountCount: 0,
            genuineDealCount: 0,
          })
        : getCachedMasterProductPriceHistory(productId, offers),
    ]);

    const currentOffers = safeFilterCurrentOffers(offers);
    // A sold-out listing's last price is no deal (DOS/Rate#1141).
    const radarSignal = isNonRetail
      ? EMPTY_RADAR_SIGNAL
      : computeProductRadarSignal(product, currentOffers);

    const resolvedScoreOrigin = mergeExpertScoreOrigins(
      resolveExpertScoreOrigin(expertCitations),
      mergeExpertScoreOrigins(
        readExpertScoreOrigin(storedProduct),
        readExpertScoreOrigin(product)
      )
    );

    const productRecord = Object.create(null) as Record<string, unknown>;
    copySafeOwnProperties(productRecord, product);
    setOwnProperty(productRecord, 'expert_score_origin', resolvedScoreOrigin);
    const rawStoredExpertCriteria =
      readRawExpertCriteriaScores(storedProduct) ??
      safeGetOwn(productRecord, 'expert_criteria_scores');
    if (
      rawStoredExpertCriteria !== undefined &&
      rawStoredExpertCriteria !== null
    ) {
      setOwnProperty(
        productRecord,
        'expert_criteria_scores',
        filterExpertCriteriaScoresForOrigin(
          rawStoredExpertCriteria,
          categorySlug,
          resolvedScoreOrigin
        )
      );
    }
    setOwnProperty(
      productRecord,
      'rating_score_5',
      normalizeFiniteOrNull(productRatingScore5(product))
    );
    setOwnProperty(
      productRecord,
      'sale_state',
      saleStateOfMaster(
        product,
        listingCountForSaleState(offers.length, currentOffers.length)
      )
    );

    const publicOffers = safeMapPublicOffers(offers);
    const publicCitations = safeMapPublicCitations(expertCitations);

    const dataObj = Object.create(null) as Record<string, unknown>;
    // Why there is no price, when there is none (DOS/Rate#1188).
    setOwnProperty(
      dataObj,
      'product',
      withApiDisplayName(
        productRecord as unknown as Parameters<typeof withApiDisplayName>[0],
        locale,
        { categorySlug }
      )
    );
    // A seller with no analysed review has no review risk (#1376).
    setOwnProperty(dataObj, 'offers', publicOffers);
    setOwnProperty(dataObj, 'priceHistory', priceHistory);
    setOwnProperty(dataObj, 'reviewSummary', reviewSummary);
    setOwnProperty(dataObj, 'reviews', reviews);
    setOwnProperty(dataObj, 'radarSignal', radarSignal);
    setOwnProperty(
      dataObj,
      'expert_score_10',
      normalizeFiniteOrNull(resolveCompareExpertRating10(product))
    );
    setOwnProperty(dataObj, 'expert_score_origin', resolvedScoreOrigin);
    setOwnProperty(dataObj, 'expert_citations', publicCitations);

    let unknownOffersForFreshness: MerchantOffer[] = [];
    if (itemFields && isPlainRecord(itemFields)) {
      copySafeOwnProperties(dataObj, itemFields);
      const rawUnknownOffers = safeGetOwn(
        itemFields as unknown as Record<string, unknown>,
        'unknown_variant_offers'
      );
      const unknownOffers =
        safeDensePlainArray<MerchantOffer>(rawUnknownOffers);
      unknownOffersForFreshness = unknownOffers;
      setOwnProperty(
        dataObj,
        'unknown_variant_offers',
        safeMapPublicOffers(unknownOffers)
      );
    }

    const responseBody = Object.create(null) as Record<string, unknown>;
    setOwnProperty(responseBody, 'ok', true);
    setOwnProperty(responseBody, 'data', dataObj);

    return NextResponse.json(responseBody, {
      status: 200,
      headers: buildCorsHeaders({
        [DATA_FRESHNESS_HEADER]: safeExtractProductDetailFreshness(
          productRecord,
          offers,
          unknownOffersForFreshness
        ),
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
      }),
    });
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      const outageBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(outageBody, 'ok', false);
      setOwnProperty(
        outageBody,
        'error',
        'Product detail is temporarily unavailable'
      );
      setOwnProperty(outageBody, 'code', 'SERVICE_UNAVAILABLE');
      return NextResponse.json(outageBody, {
        status: 503,
        headers: buildCorsHeaders({
          'Cache-Control': 'no-store',
        }),
      });
    }
    return jsonApiError(
      500,
      'Failed to fetch product detail',
      safeIsError(error) ? error : undefined,
      buildCorsHeaders({
        'Cache-Control': 'no-store',
      })
    );
  }
}

export async function GET(request: NextRequest, context: RouteContext) {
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
    response = await handleProductDetailGet(request, context);
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      const outageBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(outageBody, 'ok', false);
      setOwnProperty(
        outageBody,
        'error',
        'Product detail is temporarily unavailable'
      );
      setOwnProperty(outageBody, 'code', 'SERVICE_UNAVAILABLE');
      response = NextResponse.json(outageBody, {
        status: 503,
        headers: buildCorsHeaders({
          'Cache-Control': 'no-store',
        }),
      });
    } else {
      response = jsonApiError(
        500,
        'Failed to fetch product detail',
        safeIsError(error) ? error : undefined,
        buildCorsHeaders({
          'Cache-Control': 'no-store',
        })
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
      endpoint: '/api/v1/rate/products/[slug]',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
