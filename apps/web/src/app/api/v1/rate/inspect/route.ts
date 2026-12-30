import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  MAX_VALID_VND_PRICE,
  resolveListingPriceCurrency,
} from '@/lib/rate-api';
import {
  getCachedInspectProductOrShopUrl,
  getMasterProductCategorySlug,
} from '@/server/rate';
import { computeProductRadarSignal } from '@/server/rate/deals';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import {
  canonicalizeProductUrl,
  evaluateInspectListingVerdict,
} from '@/server/rate/extension';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  inspectRateLimitResponse,
  inspectRateLimiter,
  jsonApiError,
  type RateLimitCheckResult,
  withPublicReviewRisk,
  parseBoundedStringParam,
  parseOptionalVndPriceParam,
  resolveInspectObservedPrices,
  withPublicOfferReviewRisk,
} from '@/server/rate/api-handler';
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
const OVERRIDDEN_INSPECTION_KEYS: ReadonlySet<string> = new Set([
  'masterProduct',
  'suggestions',
  'matchedOffer',
  'allOffers',
  'merchantProfile',
  'canonicalUrl',
  'gatekeeper',
  'priceVerdict',
  'radarSignal',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_INSPECT_LIST_ITEMS = 250;
const MAX_INSPECT_VERDICT_OFFERS = 20_000;

function safeFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (isUnsafeKey(key) || obj === null || typeof obj !== 'object') {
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

function denseArrayItems<T>(
  input: unknown,
  maxItems: number = MAX_INSPECT_LIST_ITEMS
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

function safeRequestHeaders(request: NextRequest | Request): Headers {
  try {
    const headers = request.headers;
    if (headers && typeof headers.get === 'function') {
      return headers;
    }
  } catch {
    // Fall back to empty headers for malformed/revoked request objects.
  }
  return new Headers();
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

function sanitizeSearchParamsStrict(
  rawParams: URLSearchParams | null | undefined
): URLSearchParams | null {
  if (!rawParams || typeof rawParams.entries !== 'function') {
    return null;
  }
  const clean = new URLSearchParams();
  try {
    let count = 0;
    for (const [rawKey, rawVal] of rawParams.entries()) {
      if (count >= MAX_QUERY_PARAMS) break;
      count += 1;
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || isUnsafeKey(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return null;
  }
  return clean;
}

function sanitizeSearchParams(
  rawParams: URLSearchParams | null | undefined
): URLSearchParams {
  return sanitizeSearchParamsStrict(rawParams) ?? new URLSearchParams();
}

function extractInspectSearchParams(
  request: NextRequest | Request
): URLSearchParams {
  if (request === null || typeof request !== 'object') {
    return new URLSearchParams();
  }
  if (hasNonObjectProtoProp(request, 'nextUrl')) {
    // Intentionally read `request.nextUrl` directly when present on the request
    // or its non-Object prototype so throwing `nextUrl` getters propagate to
    // the route's 500 `Cache-Control: no-store` handler, while standard Request
    // objects or `nextUrl` values with missing/throwing `searchParams` fall
    // back cleanly to `request.url`.
    const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    if (nextUrl !== null && typeof nextUrl === 'object') {
      try {
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const rawSearchParams = (nextUrl as { searchParams?: unknown })
            .searchParams;
          const sanitized = sanitizeSearchParamsStrict(
            rawSearchParams as URLSearchParams | null | undefined
          );
          if (sanitized !== null) {
            return sanitized;
          }
        }
      } catch {
        // Fall back to request.url when nextUrl.searchParams throws.
      }
    }
  }
  let rawUrl: unknown;
  try {
    if (hasNonObjectProtoProp(request, 'url')) {
      rawUrl = (request as { url?: unknown }).url;
    }
  } catch {
    return new URLSearchParams();
  }
  if (
    typeof rawUrl === 'string' &&
    rawUrl.length > 0 &&
    rawUrl.length <= MAX_REQUEST_URL_LENGTH
  ) {
    try {
      const parsed = new URL(sanitizeLoneSurrogates(rawUrl), 'https://rate.vn');
      return sanitizeSearchParams(parsed.searchParams);
    } catch {
      return new URLSearchParams();
    }
  }
  return new URLSearchParams();
}

function safeDisplayLocale(
  request: NextRequest | Request,
  searchParams: URLSearchParams
) {
  try {
    const fromParam = searchParams.get('locale');
    if (fromParam !== null) {
      return parseApiDisplayLocale({
        url: `https://rate.vn/api/v1/rate/inspect?locale=${encodeURIComponent(fromParam)}`,
      } as Request);
    }
    return parseApiDisplayLocale(request);
  } catch {
    return 'vi' as const;
  }
}

function safePublicOfferReviewRisk<
  T extends Parameters<typeof withPublicOfferReviewRisk>[0],
>(offer: T): T | null {
  if (!isPlainRecord(offer)) return null;
  try {
    const sanitized = [offer].map(withPublicOfferReviewRisk)[0];
    return isPlainRecord(sanitized) ? (sanitized as T) : null;
  } catch {
    return null;
  }
}

function safePublicReviewRisk<
  T extends Parameters<typeof withPublicReviewRisk>[0],
>(merchant: T): ReturnType<typeof withPublicReviewRisk<T>> | null {
  if (!isPlainRecord(merchant)) return null;
  try {
    const sanitized = withPublicReviewRisk(merchant);
    return isPlainRecord(sanitized)
      ? (sanitized as ReturnType<typeof withPublicReviewRisk<T>>)
      : null;
  } catch {
    return null;
  }
}

function safeExtractRecordsFreshness(candidates: unknown[]): string {
  try {
    const freshness = extractRecordsFreshness(candidates);
    return typeof freshness === 'string' && freshness.length > 0
      ? freshness
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

const DEFAULT_INSPECT_RATE_LIMIT = 30;
const DEFAULT_INSPECT_WINDOW_SECONDS = 60;

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
};

function withActiveRateLimitHeaders(
  rateLimitCheck: RateLimitCheckResult | null
): Record<string, string> {
  if (rateLimitCheck) {
    const rateLimitHeaders = buildRateLimitHeaders(rateLimitCheck);
    return {
      ...rateLimitHeaders,
      'RateLimit-Policy': `${rateLimitHeaders['RateLimit-Limit']};w=${DEFAULT_INSPECT_WINDOW_SECONDS}`,
    };
  }
  return buildPublicPolicyRateLimitHeaders(
    DEFAULT_INSPECT_RATE_LIMIT,
    DEFAULT_INSPECT_WINDOW_SECONDS
  );
}

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_CORS_HEADERS,
      ...buildPublicPolicyRateLimitHeaders(
        DEFAULT_INSPECT_RATE_LIMIT,
        DEFAULT_INSPECT_WINDOW_SECONDS
      ),
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    },
  });
  try {
    response.headers.set('X-Content-Type-Options', 'nosniff');
  } catch {
    // Preserve 204 preflight response if header mutation fails.
  }
  return response;
}

/**
 * GET /api/v1/rate/inspect?q=<url_or_keyword>
 * Deep URL & Fake Discount Audit API v1 endpoint.
 * Combines getCachedInspectProductOrShopUrl with 6-level evidence-based price verdict
 * and accessory gatekeeper check.
 */
async function handleInspectGet(
  request: NextRequest | Request
): Promise<NextResponse> {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    rateLimitCheck = inspectRateLimiter.check(
      extractClientRateLimitKey(safeRequestHeaders(request))
    );
    if (!rateLimitCheck.allowed) {
      return inspectRateLimitResponse(PUBLIC_API_ERROR_HEADERS, rateLimitCheck);
    }
    const sp = extractInspectSearchParams(request);
    const locale = safeDisplayLocale(request, sp);
    const rawQuery = parseBoundedStringParam(
      sp.get('q') || sp.get('url'),
      1024
    );

    if (!rawQuery) {
      return jsonApiError(
        400,
        'Missing query parameter ?q= or ?url=',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...withActiveRateLimitHeaders(rateLimitCheck),
        },
        'INVALID_QUERY'
      );
    }

    const inspection = await getCachedInspectProductOrShopUrl(rawQuery);
    if (!isPlainRecord(inspection)) {
      return jsonApiError(
        500,
        'Failed to inspect URL or query',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...withActiveRateLimitHeaders(rateLimitCheck),
        },
        'INTERNAL_ERROR'
      );
    }

    const masterProductProp = safeGetOwn(inspection, 'masterProduct');
    const matchedOfferProp = safeGetOwn(inspection, 'matchedOffer');
    const merchantProfileProp = safeGetOwn(inspection, 'merchantProfile');
    const allOffersProp = safeGetOwn(inspection, 'allOffers');
    const suggestionsProp = safeGetOwn(inspection, 'suggestions');

    const rawMasterProduct = isPlainRecord(masterProductProp)
      ? (masterProductProp as unknown as NonNullable<
          typeof inspection.masterProduct
        >)
      : null;
    const rawMatchedOffer = isPlainRecord(matchedOfferProp)
      ? (matchedOfferProp as unknown as NonNullable<
          typeof inspection.matchedOffer
        >)
      : null;
    const rawMerchantProfile = isPlainRecord(merchantProfileProp)
      ? (merchantProfileProp as unknown as NonNullable<
          typeof inspection.merchantProfile
        >)
      : null;
    const allOffers = denseArrayItems<(typeof inspection.allOffers)[number]>(
      allOffersProp,
      MAX_INSPECT_VERDICT_OFFERS
    );
    const safeAllOffers: typeof allOffers = [];
    for (let i = 0; i < allOffers.length; i += 1) {
      const offer = allOffers[i];
      if (!isPlainRecord(offer)) continue;
      appendItem(safeAllOffers, offer);
    }
    const rawSuggestions = denseArrayItems<
      (typeof inspection.suggestions)[number]
    >(suggestionsProp, MAX_INSPECT_LIST_ITEMS);

    const masterCategorySlug = rawMasterProduct
      ? getMasterProductCategorySlug(rawMasterProduct)
      : undefined;
    const masterProduct = rawMasterProduct
      ? withApiDisplayName(
          applyCategorySpecTemplate(masterCategorySlug!, rawMasterProduct),
          locale,
          { categorySlug: masterCategorySlug }
        )
      : null;

    const matchedOfferCurrency = rawMatchedOffer
      ? safeGetOwn(rawMatchedOffer, 'currency')
      : undefined;
    const inspectCurrency = resolveListingPriceCurrency({
      categorySlug: masterCategorySlug,
      currency:
        sp.get('currency') ??
        (typeof matchedOfferCurrency === 'string'
          ? sanitizeLoneSurrogates(matchedOfferCurrency)
          : undefined),
      master: masterProduct ?? undefined,
      offers: safeAllOffers,
    });
    const rawQueryPrice = parseOptionalVndPriceParam(
      sp.get('price'),
      undefined,
      inspectCurrency
    );
    const queryPrice = safeFiniteNumber(rawQueryPrice);
    const rawQueryOriginalPrice = parseOptionalVndPriceParam(
      sp.get('originalPrice'),
      undefined,
      inspectCurrency
    );
    const queryOriginalPrice = safeFiniteNumber(rawQueryOriginalPrice);

    const suggestions: Array<
      ReturnType<typeof withApiDisplayName<(typeof rawSuggestions)[number]>>
    > = [];
    for (let i = 0; i < rawSuggestions.length; i += 1) {
      const p = rawSuggestions[i];
      if (!isPlainRecord(p)) continue;
      const categorySlug = getMasterProductCategorySlug(p);
      appendItem(
        suggestions,
        withApiDisplayName(applyCategorySpecTemplate(categorySlug, p), locale, {
          categorySlug,
        })
      );
    }

    const rawCanonicalUrl = canonicalizeProductUrl(rawQuery);
    const canonicalUrl =
      typeof rawCanonicalUrl === 'string'
        ? sanitizeLoneSurrogates(rawCanonicalUrl)
        : rawCanonicalUrl;
    const { observedPrice, observedOriginalPrice } =
      resolveInspectObservedPrices({
        queryPrice,
        queryOriginalPrice,
        matchedOfferPriceCurrent: safeFiniteNumber(
          rawMatchedOffer ? safeGetOwn(rawMatchedOffer, 'price_current') : null
        ),
        matchedOfferPriceOriginal: safeFiniteNumber(
          rawMatchedOffer ? safeGetOwn(rawMatchedOffer, 'price_original') : null
        ),
        masterMinPrice: safeFiniteNumber(
          masterProduct ? safeGetOwn(masterProduct, 'min_price') : null
        ),
        currency: inspectCurrency,
        categorySlug: masterCategorySlug,
        maxVnd: MAX_VALID_VND_PRICE,
      });

    const safeInspectionForVerdict: Pick<
      typeof inspection,
      'matchedType' | 'matchedOffer' | 'allOffers' | 'priceHistory'
    > = {
      matchedType: safeGetOwn(
        inspection,
        'matchedType'
      ) as typeof inspection.matchedType,
      matchedOffer: rawMatchedOffer,
      allOffers: safeAllOffers,
      priceHistory: safeGetOwn(
        inspection,
        'priceHistory'
      ) as typeof inspection.priceHistory,
    };

    const { gatekeeper, priceVerdict } = evaluateInspectListingVerdict({
      inspection: safeInspectionForVerdict,
      masterProduct,
      categorySlug: masterCategorySlug,
      currency: inspectCurrency,
      url: canonicalUrl || rawQuery,
      fallbackTitle: rawQuery,
      queryPrice,
      observedPrice,
      observedOriginalPrice,
    });
    const radarSignal = masterProduct
      ? computeProductRadarSignal(masterProduct, safeAllOffers)
      : null;

    const publicAllOffers: typeof safeAllOffers = [];
    for (
      let i = 0;
      i < safeAllOffers.length &&
      publicAllOffers.length < MAX_INSPECT_LIST_ITEMS;
      i += 1
    ) {
      const offer = safeAllOffers[i];
      if (!offer) continue;
      const sanitizedOffer = safePublicOfferReviewRisk(offer);
      if (sanitizedOffer !== null) {
        appendItem(publicAllOffers, sanitizedOffer);
      }
    }
    const publicMatchedOffer = rawMatchedOffer
      ? safePublicOfferReviewRisk(rawMatchedOffer)
      : null;
    const publicMerchantProfile = rawMerchantProfile
      ? safePublicReviewRisk(rawMerchantProfile)
      : null;

    const data: Record<string, unknown> = {};
    const inspectionKeys = safeOwnRecordKeys(inspection);
    for (let i = 0; i < inspectionKeys.length; i += 1) {
      const key = inspectionKeys[i];
      if (key === undefined || OVERRIDDEN_INSPECTION_KEYS.has(key)) continue;
      setOwnProperty(data, key, safeGetOwn(inspection, key));
    }
    setOwnProperty(data, 'masterProduct', masterProduct);
    setOwnProperty(data, 'suggestions', suggestions);
    // A seller with no analysed review has no review risk (#1376).
    setOwnProperty(data, 'matchedOffer', publicMatchedOffer);
    setOwnProperty(data, 'allOffers', publicAllOffers);
    setOwnProperty(data, 'merchantProfile', publicMerchantProfile);
    setOwnProperty(data, 'canonicalUrl', canonicalUrl);
    setOwnProperty(data, 'gatekeeper', gatekeeper);
    setOwnProperty(data, 'priceVerdict', priceVerdict);
    setOwnProperty(data, 'radarSignal', radarSignal);

    const freshnessCandidates: unknown[] = [];
    if (rawMasterProduct) appendItem(freshnessCandidates, rawMasterProduct);
    if (publicMerchantProfile) {
      appendItem(freshnessCandidates, publicMerchantProfile);
    }
    if (publicMatchedOffer) appendItem(freshnessCandidates, publicMatchedOffer);
    for (let i = 0; i < publicAllOffers.length; i += 1) {
      appendItem(freshnessCandidates, publicAllOffers[i]);
    }

    return NextResponse.json(
      {
        ok: true,
        data,
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          ...buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60),
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
          'X-Content-Type-Options': 'nosniff',
          [DATA_FRESHNESS_HEADER]:
            safeExtractRecordsFreshness(freshnessCandidates),
        },
      }
    );
  } catch (error) {
    let isUnavailable = false;
    try {
      isUnavailable = isRateDataUnavailableError(error) === true;
    } catch {
      isUnavailable = false;
    }
    let rateLimitHeaders: Record<string, string>;
    try {
      rateLimitHeaders = withActiveRateLimitHeaders(rateLimitCheck);
    } catch {
      rateLimitHeaders = buildPublicPolicyRateLimitHeaders(
        DEFAULT_INSPECT_RATE_LIMIT,
        DEFAULT_INSPECT_WINDOW_SECONDS
      );
    }
    if (isUnavailable) {
      return jsonApiError(
        503,
        'Rate inspection service is temporarily unavailable',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...rateLimitHeaders,
        },
        'SERVICE_UNAVAILABLE'
      );
    }
    return jsonApiError(
      500,
      'Failed to inspect URL or query',
      safeIsError(error) ? error : undefined,
      {
        ...PUBLIC_API_ERROR_HEADERS,
        ...rateLimitHeaders,
      },
      'INTERNAL_ERROR'
    );
  }
}

export async function GET(request: NextRequest | Request) {
  const readElapsedMs = startMonotonicTimer();

  let userAgent: string | null = null;
  try {
    userAgent = extractRequestUserAgent(request);
  } catch {
    userAgent = null;
  }

  const response = await handleInspectGet(request);

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Never let freshness header enforcement reject a built response.
  }

  try {
    if (!response.headers.has('X-Content-Type-Options')) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Never let nosniff header enforcement reject a built response.
  }

  try {
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/inspect',
      userAgent,
      outcome: classifyHttpOutcome(response.status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
