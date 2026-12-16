import { NextRequest, NextResponse } from 'next/server';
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
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const MAX_QUERY_PARAMS = 64;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function normalizeFiniteOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sanitizeHeaderValue(value: string): string {
  return sanitizeLoneSurrogates(value)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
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

function sanitizeSearchParams(
  rawParams: URLSearchParams | null | undefined
): URLSearchParams {
  const clean = new URLSearchParams();
  if (!rawParams || typeof rawParams.entries !== 'function') {
    return clean;
  }
  try {
    let count = 0;
    for (const [rawKey, rawVal] of rawParams.entries()) {
      if (count >= MAX_QUERY_PARAMS) break;
      count += 1;
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || UNSAFE_KEYS.has(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return clean;
  }
  return clean;
}

function safeGetSearchParams(request: NextRequest): URLSearchParams {
  try {
    const nextUrl = request.nextUrl;
    if (nextUrl && nextUrl.searchParams) {
      return sanitizeSearchParams(nextUrl.searchParams);
    }
  } catch {
    // Fallback to request.url below.
  }
  try {
    if (typeof request.url === 'string' && request.url.length > 0) {
      return sanitizeSearchParams(new URL(request.url).searchParams);
    }
  } catch {
    // Return empty params on malformed URL or revoked Proxy.
  }
  return new URLSearchParams();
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

function buildCorsHeaders(
  extra?: Record<string, string>
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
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
      setOwnProperty(headers, key, sanitizeLoneSurrogates(val));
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
          setOwnProperty(headers, key, cleanVal);
        }
      }
    }
  }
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

function safeDensePlainArray<T>(raw: unknown): T[] {
  const out: T[] = [];
  forEachDenseOwnItem(raw, (item) => {
    if (isPlainRecord(item)) {
      appendItem(out, item as unknown as T);
    }
  });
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
  return new NextResponse(null, {
    status: 204,
    headers: buildCorsHeaders(),
  });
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
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const sp = safeGetSearchParams(request);
    const locale = safeParseDisplayLocale(request, sp);
    const cleanSlug = await safeResolveSlugParam(context);
    if (!cleanSlug) {
      return jsonApiError(
        400,
        'Invalid product slug',
        undefined,
        buildCorsHeaders()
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

    const publicOffers = offers.map(withPublicOfferReviewRisk);

    const publicCitations: unknown[] = [];
    for (let i = 0; i < expertCitations.length; i += 1) {
      const citation = expertCitations[i];
      if (!citation) continue;
      appendItem(publicCitations, toApiExpertCitation(citation));
    }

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

    if (itemFields && isPlainRecord(itemFields)) {
      copySafeOwnProperties(dataObj, itemFields);
      const rawUnknownOffers = safeGetOwn(
        itemFields as unknown as Record<string, unknown>,
        'unknown_variant_offers'
      );
      const unknownOffers =
        safeDensePlainArray<MerchantOffer>(rawUnknownOffers);
      const publicUnknownOffers: unknown[] = [];
      for (let i = 0; i < unknownOffers.length; i += 1) {
        const offer = unknownOffers[i];
        if (!offer) continue;
        appendItem(publicUnknownOffers, withPublicOfferReviewRisk(offer));
      }
      setOwnProperty(dataObj, 'unknown_variant_offers', publicUnknownOffers);
    }

    const responseBody = Object.create(null) as Record<string, unknown>;
    setOwnProperty(responseBody, 'ok', true);
    setOwnProperty(responseBody, 'data', dataObj);

    return NextResponse.json(responseBody, {
      status: 200,
      headers: buildCorsHeaders({
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
      }),
    });
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to fetch product detail',
      safeIsError(error) ? error : undefined,
      buildCorsHeaders()
    );
  }
}
