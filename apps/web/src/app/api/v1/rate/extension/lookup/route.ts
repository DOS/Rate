import { NextRequest, NextResponse } from 'next/server';
import {
  productRatingScore5,
  resolveListingPriceCurrency,
  resolveStoredRatingScore,
} from '@/lib/rate-domain';
import {
  EXTENSION_CAPABILITY_MATRIX,
  lookupExtensionProduct,
} from '@/server/rate';
import {
  BoundedSlidingWindowRateLimiter,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  jsonApiError,
  parseBoundedStringParam,
  parseOptionalVndPriceParam,
  type RateLimitCheckResult,
  withPublicReviewRisk,
  withPublicOfferReviewRisk,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale, withApiDisplayName } from '../../display-name';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Rate-Extension-Version',
  'Access-Control-Expose-Headers':
    'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
  ...buildPublicPolicyRateLimitHeaders(60, 60),
};

const ERROR_HEADERS = {
  ...CORS_HEADERS,
  'Cache-Control': 'no-store',
};

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_OFFER_ARRAY_ITEMS = 500;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function normalizeOptionalFiniteNumber(
  value: number | null | undefined
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return normalizeZero(value);
}

function normalizeNullableFiniteNumber(
  value: number | null | undefined
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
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

function extractDenseOfferRecords<T>(value: unknown): T[] {
  if (!safeIsArray(value)) return [];
  const len = safeArrayLength(value);
  const out: T[] = [];
  if (len === 0) return out;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(value);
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
  const limit = Math.min(indices.length, MAX_OFFER_ARRAY_ITEMS);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      entry = value[idx];
    } catch {
      continue;
    }
    if (!isPlainRecord(entry)) continue;
    appendItem(out, entry as T);
  }
  return out;
}

function copySafeOwnRecord(
  obj: Record<string, unknown>,
  skipKeys?: ReadonlySet<string>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = safeOwnRecordKeys(obj);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined || skipKeys?.has(key)) continue;
    let prop: unknown;
    try {
      prop = obj[key];
    } catch {
      continue;
    }
    setOwnProperty(out, key, prop);
  }
  return out;
}

function safeExtractSearchParams(request: NextRequest): URLSearchParams {
  try {
    const nextUrl = request.nextUrl;
    if (nextUrl && nextUrl.searchParams instanceof URLSearchParams) {
      return nextUrl.searchParams;
    }
  } catch {
    // Fall through to request.url fallback
  }
  try {
    const urlStr = request.url;
    if (typeof urlStr === 'string' && urlStr.length > 0) {
      return new URL(sanitizeLoneSurrogates(urlStr)).searchParams;
    }
  } catch {
    // Throw below so revoked/broken requests fail cleanly with 500
  }
  throw new Error('Invalid request URL');
}

function safeQueryParam(sp: URLSearchParams, key: string): string | null {
  try {
    const raw = sp.get(key);
    return typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : null;
  } catch {
    return null;
  }
}

function safeExtractClientIp(request: NextRequest): string {
  let headers: Headers;
  try {
    headers = request.headers;
  } catch {
    throw new Error('Invalid request headers');
  }
  const rawKey = extractClientRateLimitKey(headers);
  return typeof rawKey === 'string'
    ? sanitizeLoneSurrogates(rawKey)
    : 'unknown';
}

function toSafeError(error: unknown): unknown {
  if (safeIsError(error)) return error;
  if (typeof error === 'string') return sanitizeLoneSurrogates(error);
  return new Error('Unexpected extension lookup error');
}

const LOOKUP_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'masterProduct',
  'item',
  'matchedOffer',
  'allOffers',
  'topCheaperOffers',
  'merchantProfile',
]);

const lookupRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 2_000,
});

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/extension/lookup
 * Fast-Path Read-Only Lookup for Rate Browser Extension MV3 (Two-Speed Hybrid Architecture v2).
 * Query parameters:
 * - platform: shopee | lazada | tiki | tiktok | cellphones | tgdd | fptshop | hoangha | didongviet | phongvu | dienmayxanh | topzone | gearvn | nguyenkim | shopdunk | hacom | clickbuy | viettelstore | pico | mediamart | memoryzone | anphatpc
 * - externalId: platform item ID or shopId_itemId
 * - shopId: platform shop ID
 * - url: product URL (automatically canonicalized, stripping tracking params)
 * - title: product title on page
 * - selectedVariant: selected SKU / storage tier label on DOM (e.g. "256GB")
 * - price: observed current price in VND
 * - originalPrice: observed strikethrough price in VND
 * - mode: 'pill' (lightweight summary for Shadow DOM badge) | 'full' (complete history & reviews for Side Panel)
 */
export async function GET(request: NextRequest) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const clientIp = safeExtractClientIp(request);
    rateLimitCheck = lookupRateLimiter.check(clientIp);
    if (!rateLimitCheck.allowed) {
      // The same 429 as /lookup and /inspect (DOS/Rate#1377).
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 lookup requests per minute.',
        ERROR_HEADERS,
        60,
        rateLimitCheck
      );
    }

    const sp = safeExtractSearchParams(request);
    const localeParam = safeQueryParam(sp, 'locale');
    const locale = parseApiDisplayLocale(
      localeParam !== null
        ? ({
            nextUrl: {
              searchParams: new URLSearchParams([['locale', localeParam]]),
            },
          } as unknown as NextRequest)
        : request
    );
    const platform = parseBoundedStringParam(
      safeQueryParam(sp, 'platform'),
      32
    );
    const externalId = parseBoundedStringParam(
      safeQueryParam(sp, 'externalId'),
      128
    );
    const shopId = parseBoundedStringParam(safeQueryParam(sp, 'shopId'), 120);
    const url = parseBoundedStringParam(safeQueryParam(sp, 'url'), 1024);
    const title = parseBoundedStringParam(safeQueryParam(sp, 'title'), 320);
    const selectedVariant = parseBoundedStringParam(
      safeQueryParam(sp, 'selectedVariant') ?? safeQueryParam(sp, 'skuText'),
      160
    );
    const mode = safeQueryParam(sp, 'mode') === 'pill' ? 'pill' : 'full';

    if (!url && !title && !externalId) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'At least one of ?url=, ?title=, or ?externalId= must be provided.',
          capabilities: EXTENSION_CAPABILITY_MATRIX,
        },
        {
          status: 400,
          headers: {
            ...ERROR_HEADERS,
            ...buildRateLimitHeaders(rateLimitCheck),
          },
        }
      );
    }

    const categoryParam = parseBoundedStringParam(
      safeQueryParam(sp, 'category') ?? safeQueryParam(sp, 'categorySlug'),
      64
    );
    const currencyParam = parseBoundedStringParam(
      safeQueryParam(sp, 'currency'),
      16
    );
    const resolvedParamCurrency = resolveListingPriceCurrency({
      categorySlug: categoryParam,
      currency: currencyParam,
    });
    const price = normalizeOptionalFiniteNumber(
      parseOptionalVndPriceParam(
        safeQueryParam(sp, 'price'),
        undefined,
        resolvedParamCurrency
      )
    );
    const originalPrice = normalizeOptionalFiniteNumber(
      parseOptionalVndPriceParam(
        safeQueryParam(sp, 'originalPrice'),
        undefined,
        resolvedParamCurrency
      )
    );

    const rawResult = await lookupExtensionProduct({
      platform,
      externalId,
      shopId,
      url,
      title,
      selectedVariant,
      categorySlug: categoryParam,
      currency: currencyParam,
      price,
      originalPrice,
      mode,
    });

    if (!isPlainRecord(rawResult)) {
      throw new Error('Invalid extension lookup result');
    }

    const rawCategorySlug = safeGetOwn(rawResult, 'categorySlug');
    const safeCategorySlug =
      typeof rawCategorySlug === 'string'
        ? sanitizeLoneSurrogates(rawCategorySlug)
        : null;
    const rawMasterProduct = safeGetOwn(rawResult, 'masterProduct');
    const rawItem = safeGetOwn(rawResult, 'item');
    const rawMatchedOffer = safeGetOwn(rawResult, 'matchedOffer');
    const rawAllOffers = safeGetOwn(rawResult, 'allOffers');
    const rawTopCheaperOffers = safeGetOwn(rawResult, 'topCheaperOffers');
    const rawMerchantProfile = safeGetOwn(rawResult, 'merchantProfile');

    const safeBase = copySafeOwnRecord(rawResult, LOOKUP_OVERRIDE_KEYS);
    const result = {
      allOffers:
        extractDenseOfferRecords<
          Parameters<typeof withPublicOfferReviewRisk>[0]
        >(rawAllOffers),
      topCheaperOffers:
        extractDenseOfferRecords<
          Parameters<typeof withPublicOfferReviewRisk>[0]
        >(rawTopCheaperOffers),
    };

    const masterProduct = isPlainRecord(rawMasterProduct)
      ? withApiDisplayName(
          {
            ...copySafeOwnRecord(rawMasterProduct),
            rating_score:
              normalizeNullableFiniteNumber(
                resolveStoredRatingScore(
                  rawMasterProduct as Parameters<
                    typeof resolveStoredRatingScore
                  >[0]
                )
              ) || null,
            rating_score_5: normalizeNullableFiniteNumber(
              productRatingScore5(
                rawMasterProduct as Parameters<typeof productRatingScore5>[0]
              )
            ),
          } as unknown as Parameters<typeof withApiDisplayName>[0],
          locale,
          { categorySlug: safeCategorySlug }
        )
      : null;

    const itemPayload = isPlainRecord(rawItem)
      ? {
          item: withApiDisplayName(
            copySafeOwnRecord(rawItem) as unknown as Parameters<
              typeof withApiDisplayName
            >[0],
            locale,
            { categorySlug: safeCategorySlug }
          ),
        }
      : {};

    return NextResponse.json(
      {
        ok: true,
        data: {
          ...safeBase,
          masterProduct,
          ...itemPayload,
          // A seller with no analysed review has no review risk (#1258,
          // #1376), on the store card and on every offer alike.
          matchedOffer: isPlainRecord(rawMatchedOffer)
            ? withPublicOfferReviewRisk(
                rawMatchedOffer as Parameters<
                  typeof withPublicOfferReviewRisk
                >[0]
              )
            : null,
          allOffers: result.allOffers.map(withPublicOfferReviewRisk),
          topCheaperOffers: result.topCheaperOffers.map(
            withPublicOfferReviewRisk
          ),
          merchantProfile: isPlainRecord(rawMerchantProfile)
            ? withPublicReviewRisk(
                rawMerchantProfile as Parameters<typeof withPublicReviewRisk>[0]
              )
            : null,
        },
      },
      {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          ...buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60),
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
        },
      }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to lookup extension product',
      toSafeError(error),
      {
        ...ERROR_HEADERS,
        ...(rateLimitCheck
          ? buildRateLimitHeaders(rateLimitCheck)
          : buildPublicPolicyRateLimitHeaders(60, 60)),
      }
    );
  }
}
