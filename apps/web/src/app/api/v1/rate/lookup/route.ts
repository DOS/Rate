import { NextRequest, NextResponse } from 'next/server';
import {
  computeProductRadarSignal,
  getCachedInspectProductOrShopUrl,
  getMasterProductCategorySlug,
  getMasterProductHref,
} from '@/server/rate';
import { resolveCompareEffectiveUserRating } from '@/lib/rate-domain-core';
import { resolveCompareExpertRating5Shown } from '@/lib/rate-domain';
import { isRecordAutomatedBenchmarkOnly } from '@/lib/expert-citations';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatRatingValue,
} from '@/lib/rating-display';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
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
  withPublicOfferReviewRisk,
} from '@/server/rate/api-handler';
import type { SupportedRateLocale } from '@/lib/rate-i18n';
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
const MAX_LOOKUP_LIST_ITEMS = 250;
const MAX_OPENSEARCH_SUGGESTIONS = 10;
const CANONICAL_RATE_ORIGIN = 'https://rate.vn';
const OPENSEARCH_CONTENT_TYPE = 'application/x-suggestions+json; charset=utf-8';
const OPENSEARCH_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const OPENSEARCH_UNSAFE_FORMAT_CHARS_RE = /(?!\u200D)\p{Cf}/gu;
const SAFE_MERCHANT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/;
const RESERVED_MERCHANT_IDS: ReadonlySet<string> = new Set([
  'null',
  'undefined',
  'nan',
  'infinity',
  'true',
  'false',
  '__proto__',
  'constructor',
  'prototype',
]);
const SAFE_OPENSEARCH_PRODUCT_HREF_RE = /^\/[a-z0-9-]{1,64}\/[^/\s\\]{1,256}$/;

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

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
  maxItems: number = MAX_LOOKUP_LIST_ITEMS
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
    // Fall back to empty headers for malformed or revoked request objects.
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

function safeDisplayLocale(request: NextRequest): SupportedRateLocale {
  try {
    return parseApiDisplayLocale(request);
  } catch {
    return 'vi';
  }
}

function truncateUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeOpenSearchText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = sanitizeLoneSurrogates(value)
    .replace(OPENSEARCH_UNSAFE_FORMAT_CHARS_RE, '')
    .replace(OPENSEARCH_CONTROL_CHARS_RE, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return truncateUtf16Safe(cleaned, maxLen).trim();
}

/**
 * Sanitizes the OpenSearch tuple[0] query correlation echo without collapsing
 * repeated internal spaces (Firefox SearchSuggestionController requires exact
 * correlation with the submitted query string).
 */
function sanitizeOpenSearchQueryEcho(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = sanitizeLoneSurrogates(value)
    .replace(OPENSEARCH_UNSAFE_FORMAT_CHARS_RE, '')
    .replace(OPENSEARCH_CONTROL_CHARS_RE, ' ')
    .replace(/[\u2013\u2014]/g, '-');
  if (!cleaned.trim()) return '';
  return truncateUtf16Safe(cleaned, maxLen);
}

function isSafeOpenSearchProductHref(href: string): boolean {
  if (
    !href ||
    href.startsWith('//') ||
    href.includes('..') ||
    href.includes('\\') ||
    HAS_LONE_SURROGATE_RE.test(href) ||
    /\p{Cc}/u.test(href) ||
    /(?!\u200D)\p{Cf}/u.test(href)
  ) {
    return false;
  }
  return SAFE_OPENSEARCH_PRODUCT_HREF_RE.test(href);
}

function isSafeOpenSearchMerchantId(merchantId: string): boolean {
  if (
    !SAFE_MERCHANT_ID_RE.test(merchantId) ||
    merchantId.includes('..') ||
    merchantId.endsWith('.')
  ) {
    return false;
  }
  const lower = merchantId.toLowerCase();
  if (
    UNSAFE_KEYS.has(merchantId) ||
    UNSAFE_KEYS.has(lower) ||
    RESERVED_MERCHANT_IDS.has(lower) ||
    merchantId in Object.prototype ||
    lower in Object.prototype
  ) {
    return false;
  }
  return true;
}

function parsePositiveFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function buildOpenSearchProductDescription(
  product: Record<string, unknown>,
  locale: SupportedRateLocale
): string {
  const parts: string[] = [];
  const brand = sanitizeOpenSearchText(safeGetOwn(product, 'brand'), 60);
  if (brand) {
    appendItem(parts, brand);
  }

  let buyerStars = 0;
  try {
    buyerStars = resolveCompareEffectiveUserRating(
      product as Parameters<typeof resolveCompareEffectiveUserRating>[0]
    );
  } catch {
    buyerStars = 0;
  }

  if (buyerStars > 0) {
    const shown = displayedScore5(Math.min(5, buyerStars));
    if (shown > 0) {
      const reviewCount = parsePositiveFiniteNumber(
        safeGetOwn(product, 'authentic_review_count') ??
          safeGetOwn(product, 'total_reviews')
      );
      const countText =
        reviewCount !== null && Math.round(reviewCount) > 0
          ? ` (${Math.round(reviewCount)})`
          : '';
      appendItem(
        parts,
        `★ ${formatRatingValue(shown, locale, 1)}/5${countText}`
      );
    }
  } else {
    let expertStars: number | null = null;
    try {
      expertStars = resolveCompareExpertRating5Shown(
        product as Parameters<typeof resolveCompareExpertRating5Shown>[0]
      );
    } catch {
      expertStars = null;
    }
    if (expertStars === null) {
      const rawExpert =
        safeGetOwn(product, 'expert_rating_10') ??
        safeGetOwn(product, 'expert_score_10');
      expertStars = expertScore10ToStars5(rawExpert);
    }
    if (expertStars !== null && expertStars > 0) {
      const scoreLabel = isRecordAutomatedBenchmarkOnly(product)
        ? locale === 'vi'
          ? 'Điểm benchmark tự động'
          : locale === 'cs'
            ? 'Automatické benchmarkové skóre'
            : 'Automated benchmark score'
        : locale === 'vi'
          ? 'Chuyên gia'
          : locale === 'cs'
            ? 'Experti'
            : 'Expert';
      appendItem(
        parts,
        `${scoreLabel} ★ ${formatRatingValue(expertStars, locale, 1)}/5`
      );
    }
  }

  if (parts.length === 0) {
    const categorySlug = sanitizeOpenSearchText(
      getMasterProductCategorySlug(
        product as Parameters<typeof getMasterProductCategorySlug>[0]
      ),
      40
    );
    return categorySlug ? `${categorySlug} - Rate.vn` : 'Rate.vn';
  }
  return sanitizeOpenSearchText(parts.join(' - '), 180);
}

function buildOpenSearchSuggestionsTuple(
  rawQuery: string,
  masterProduct: Record<string, unknown> | null,
  suggestions: readonly Record<string, unknown>[],
  merchantProfile: Record<string, unknown> | null,
  canonicalHrefs: Record<string, unknown> | null,
  locale: SupportedRateLocale
): readonly [string, string[], string[], string[]] {
  const safeQuery = sanitizeOpenSearchQueryEcho(rawQuery, 256);
  const completions: string[] = [];
  const descriptions: string[] = [];
  const urls: string[] = [];
  const seenUrls = new Set<string>();

  const pushEntry = (
    completion: string,
    description: string,
    url: string
  ): void => {
    if (completions.length >= MAX_OPENSEARCH_SUGGESTIONS) return;
    if (!completion || !url || seenUrls.has(url)) return;
    seenUrls.add(url);
    appendItem(completions, completion);
    appendItem(descriptions, description);
    appendItem(urls, url);
  };

  const productCandidates: Record<string, unknown>[] = [];
  if (masterProduct && isPlainRecord(masterProduct)) {
    appendItem(productCandidates, masterProduct);
  }
  for (let i = 0; i < suggestions.length; i += 1) {
    const candidate = suggestions[i];
    if (isPlainRecord(candidate)) {
      appendItem(productCandidates, candidate);
    }
  }

  for (let i = 0; i < productCandidates.length; i += 1) {
    if (completions.length >= MAX_OPENSEARCH_SUGGESTIONS) break;
    const product = productCandidates[i];
    if (!product) continue;
    const completion = sanitizeOpenSearchText(
      safeGetOwn(product, 'display_name') ?? safeGetOwn(product, 'name'),
      160
    );
    if (!completion) continue;
    const rawProductId = safeGetOwn(product, 'id');
    const canonicalFromMap =
      canonicalHrefs &&
      typeof rawProductId === 'string' &&
      rawProductId.length > 0
        ? safeGetOwn(canonicalHrefs, rawProductId)
        : undefined;
    let href =
      typeof canonicalFromMap === 'string' &&
      isSafeOpenSearchProductHref(canonicalFromMap.trim())
        ? canonicalFromMap.trim()
        : '';
    if (!href) {
      try {
        href = getMasterProductHref(
          product as Parameters<typeof getMasterProductHref>[0]
        );
      } catch {
        href = '';
      }
    }
    if (!isSafeOpenSearchProductHref(href)) continue;
    const url = `${CANONICAL_RATE_ORIGIN}${href}`;
    const description = buildOpenSearchProductDescription(product, locale);
    pushEntry(completion, description, url);
  }

  if (
    merchantProfile &&
    isPlainRecord(merchantProfile) &&
    completions.length < MAX_OPENSEARCH_SUGGESTIONS
  ) {
    const rawMerchantId =
      safeGetOwn(merchantProfile, 'id') ?? safeGetOwn(merchantProfile, 'slug');
    const merchantId =
      typeof rawMerchantId === 'string' ? rawMerchantId.trim() : '';
    const merchantLabel = sanitizeOpenSearchText(
      safeGetOwn(merchantProfile, 'shop_name') ??
        safeGetOwn(merchantProfile, 'name'),
      160
    );
    if (merchantLabel && isSafeOpenSearchMerchantId(merchantId)) {
      const descParts: string[] = ['Merchant'];
      const platform = sanitizeOpenSearchText(
        safeGetOwn(merchantProfile, 'platform'),
        40
      );
      if (platform) {
        appendItem(descParts, platform);
      }
      const rawRating = parsePositiveFiniteNumber(
        safeGetOwn(merchantProfile, 'rating_star') ??
          safeGetOwn(merchantProfile, 'shop_rating') ??
          safeGetOwn(merchantProfile, 'rating_score') ??
          safeGetOwn(merchantProfile, 'average_rating')
      );
      if (rawRating !== null) {
        const shown = displayedScore5(Math.min(5, rawRating));
        if (shown > 0) {
          appendItem(descParts, `★ ${formatRatingValue(shown, locale, 1)}/5`);
        }
      }
      pushEntry(
        merchantLabel,
        sanitizeOpenSearchText(descParts.join(' - '), 180),
        `${CANONICAL_RATE_ORIGIN}/merchants/${encodeURIComponent(merchantId)}`
      );
    }
  }

  return [safeQuery, completions, descriptions, urls] as const;
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/lookup?q=<url_or_keyword>
 * Unified Lookup & URL Inspector API for Rate.vn Homepage, Web Client, and Browser Extension MV3.
 * Parses Shopee / Lazada / Tiki URLs or search keywords and returns matched Master Product,
 * Live Offers, Fake Discount Analysis, JReviews Authenticity Summary, and Merchant Dual Risk Score.
 */
export async function GET(request: NextRequest) {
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
    const rawFormat = parseBoundedStringParam(sp.get('format'), 32);
    const isOpenSearch =
      rawFormat !== null && rawFormat.toLowerCase() === 'opensearch';
    const rawQuery = parseBoundedStringParam(
      sp.get('q') || sp.get('url'),
      1024
    );

    if (!rawQuery) {
      if (isOpenSearch) {
        return NextResponse.json(['', [], [], []], {
          status: 200,
          headers: {
            ...PUBLIC_API_CORS_HEADERS,
            ...buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60),
            'Content-Type': OPENSEARCH_CONTENT_TYPE,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
          },
        });
      }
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

    const result = await getCachedInspectProductOrShopUrl(rawQuery);
    if (!isPlainRecord(result)) {
      return jsonApiError(
        500,
        'Failed to lookup product or shop URL',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      );
    }

    const masterProductProp = safeGetOwn(result, 'masterProduct');
    const matchedOfferProp = safeGetOwn(result, 'matchedOffer');
    const merchantProfileProp = safeGetOwn(result, 'merchantProfile');

    const rawMasterProduct = isPlainRecord(masterProductProp)
      ? (masterProductProp as unknown as NonNullable<
          typeof result.masterProduct
        >)
      : null;
    const rawMatchedOffer = isPlainRecord(matchedOfferProp)
      ? (matchedOfferProp as unknown as NonNullable<typeof result.matchedOffer>)
      : null;
    const rawMerchantProfile = isPlainRecord(merchantProfileProp)
      ? (merchantProfileProp as unknown as NonNullable<
          typeof result.merchantProfile
        >)
      : null;

    const rawSuggestions = denseArrayItems<(typeof result.suggestions)[number]>(
      safeGetOwn(result, 'suggestions'),
      isOpenSearch ? MAX_OPENSEARCH_SUGGESTIONS * 2 : MAX_LOOKUP_LIST_ITEMS
    );

    const masterCategorySlug = rawMasterProduct
      ? getMasterProductCategorySlug(rawMasterProduct)
      : null;
    const masterProduct = rawMasterProduct
      ? withApiDisplayName(
          applyCategorySpecTemplate(masterCategorySlug, rawMasterProduct),
          locale,
          { categorySlug: masterCategorySlug }
        )
      : null;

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

    const publicMerchantProfile = rawMerchantProfile
      ? withPublicReviewRisk(rawMerchantProfile)
      : null;

    if (isOpenSearch) {
      const rawCanonicalHrefs = safeGetOwn(result, 'canonicalHrefs');
      const tuple = buildOpenSearchSuggestionsTuple(
        rawQuery,
        masterProduct as unknown as Record<string, unknown> | null,
        suggestions as unknown as readonly Record<string, unknown>[],
        publicMerchantProfile as unknown as Record<string, unknown> | null,
        isPlainRecord(rawCanonicalHrefs) ? rawCanonicalHrefs : null,
        locale
      );
      return NextResponse.json(tuple, {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          ...buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60),
          'Content-Type': OPENSEARCH_CONTENT_TYPE,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
        },
      });
    }

    const rawAllOffers = denseArrayItems<(typeof result.allOffers)[number]>(
      safeGetOwn(result, 'allOffers'),
      MAX_LOOKUP_LIST_ITEMS
    );

    const safeAllOffers: typeof rawAllOffers = [];
    for (let i = 0; i < rawAllOffers.length; i += 1) {
      const offer = rawAllOffers[i];
      if (!isPlainRecord(offer)) continue;
      appendItem(safeAllOffers, offer);
    }
    const publicAllOffers = safeAllOffers.map(withPublicOfferReviewRisk);

    const radarSignal = masterProduct
      ? computeProductRadarSignal(masterProduct, safeAllOffers)
      : null;

    const data: Record<string, unknown> = {};
    const resultKeys = safeOwnRecordKeys(result);
    for (let i = 0; i < resultKeys.length; i += 1) {
      const key = resultKeys[i];
      if (key === undefined) continue;
      setOwnProperty(data, key, safeGetOwn(result, key));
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
    setOwnProperty(data, 'merchantProfile', publicMerchantProfile);
    setOwnProperty(data, 'radarSignal', radarSignal);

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
        },
      }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to lookup product or shop URL',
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
