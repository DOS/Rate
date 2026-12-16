import { NextRequest, NextResponse } from 'next/server';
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
} from '@/server/rate/agent-telemetry';
import { parseApiDisplayLocale, withApiDisplayName } from '../display-name';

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
const MAX_QUERY_PARAMS = 64;
const MAX_INSPECT_LIST_ITEMS = 250;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function safeFiniteNumber(value: unknown): number | null {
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

function safeRequestHeaders(request: NextRequest): Headers {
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

function safeDisplayLocale(request: NextRequest) {
  try {
    return parseApiDisplayLocale(request);
  } catch {
    return 'vi' as const;
  }
}

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/inspect?q=<url_or_keyword>
 * Deep URL & Fake Discount Audit API v1 endpoint.
 * Combines getCachedInspectProductOrShopUrl with 5-level evidence-based price verdict
 * and accessory gatekeeper check.
 */
async function handleInspectGet(request: NextRequest): Promise<NextResponse> {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    rateLimitCheck = inspectRateLimiter.check(
      extractClientRateLimitKey(safeRequestHeaders(request))
    );
    if (!rateLimitCheck.allowed) {
      return inspectRateLimitResponse(PUBLIC_API_ERROR_HEADERS, rateLimitCheck);
    }
    const sp = sanitizeSearchParams(request.nextUrl.searchParams);
    const locale = safeDisplayLocale(request);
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
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      );
    }

    const inspection = await getCachedInspectProductOrShopUrl(rawQuery);
    if (!isPlainRecord(inspection)) {
      return jsonApiError(500, 'Failed to inspect URL or query', undefined, {
        ...PUBLIC_API_ERROR_HEADERS,
        ...buildRateLimitHeaders(rateLimitCheck),
      });
    }

    const rawMasterProduct = isPlainRecord(inspection.masterProduct)
      ? inspection.masterProduct
      : null;
    const rawMatchedOffer = isPlainRecord(inspection.matchedOffer)
      ? inspection.matchedOffer
      : null;
    const rawMerchantProfile = isPlainRecord(inspection.merchantProfile)
      ? inspection.merchantProfile
      : null;
    const allOffers = denseArrayItems<(typeof inspection.allOffers)[number]>(
      inspection.allOffers,
      MAX_INSPECT_LIST_ITEMS
    );
    const rawSuggestions = denseArrayItems<
      (typeof inspection.suggestions)[number]
    >(inspection.suggestions, MAX_INSPECT_LIST_ITEMS);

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
      offers: allOffers,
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

    const { gatekeeper, priceVerdict } = evaluateInspectListingVerdict({
      inspection,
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
      ? computeProductRadarSignal(masterProduct, allOffers)
      : null;

    const safeAllOffers: typeof allOffers = [];
    for (let i = 0; i < allOffers.length; i += 1) {
      const offer = allOffers[i];
      if (!isPlainRecord(offer)) continue;
      appendItem(safeAllOffers, offer);
    }
    const publicAllOffers = safeAllOffers.map(withPublicOfferReviewRisk);

    const data: Record<string, unknown> = {};
    const inspectionKeys = safeOwnRecordKeys(inspection);
    for (let i = 0; i < inspectionKeys.length; i += 1) {
      const key = inspectionKeys[i];
      if (key === undefined) continue;
      setOwnProperty(data, key, safeGetOwn(inspection, key));
    }
    setOwnProperty(data, 'masterProduct', masterProduct);
    setOwnProperty(data, 'suggestions', suggestions);
    // A seller with no analysed review has no review risk (#1376).
    setOwnProperty(
      data,
      'matchedOffer',
      rawMatchedOffer ? withPublicOfferReviewRisk(rawMatchedOffer) : null
    );
    setOwnProperty(data, 'allOffers', publicAllOffers);
    setOwnProperty(
      data,
      'merchantProfile',
      rawMerchantProfile ? withPublicReviewRisk(rawMerchantProfile) : null
    );
    setOwnProperty(data, 'canonicalUrl', canonicalUrl);
    setOwnProperty(data, 'gatekeeper', gatekeeper);
    setOwnProperty(data, 'priceVerdict', priceVerdict);
    setOwnProperty(data, 'radarSignal', radarSignal);

    const freshnessCandidates: unknown[] = [];
    if (rawMatchedOffer) appendItem(freshnessCandidates, rawMatchedOffer);
    for (let i = 0; i < safeAllOffers.length; i += 1) {
      appendItem(freshnessCandidates, safeAllOffers[i]);
    }
    if (rawMasterProduct) appendItem(freshnessCandidates, rawMasterProduct);
    if (rawMerchantProfile) appendItem(freshnessCandidates, rawMerchantProfile);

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
          [DATA_FRESHNESS_HEADER]: extractRecordsFreshness(freshnessCandidates),
        },
      }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to inspect URL or query',
      safeIsError(error) ? error : undefined,
      {
        ...PUBLIC_API_ERROR_HEADERS,
        ...(rateLimitCheck
          ? buildRateLimitHeaders(rateLimitCheck)
          : buildPublicPolicyRateLimitHeaders(30, 60)),
      }
    );
  }
}

export async function GET(request: NextRequest) {
  const startedAt = Date.now();
  const userAgent = extractRequestUserAgent(request);
  const response = await handleInspectGet(request);
  if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
    response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  }
  recordPublicApiCallMetric({
    endpoint: '/api/v1/rate/inspect',
    userAgent,
    outcome: classifyHttpOutcome(response.status),
    durationMs: Date.now() - startedAt,
  });
  return response;
}
