import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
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
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  resolveNewestFreshnessIso,
  safeExtractRecordsFreshness,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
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
import {
  appendItem,
  isPlainRecord,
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
const OVERRIDDEN_RESULT_KEYS: ReadonlySet<string> = new Set([
  'masterProduct',
  'suggestions',
  'matchedOffer',
  'allOffers',
  'merchantProfile',
  'radarSignal',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_LOCALE_PARAM_LENGTH = 64;
const MAX_QUERY_PARAMS = 64;
const MAX_LOOKUP_LIST_ITEMS = 250;
const MAX_LOOKUP_RADAR_OFFERS = 20_000;
const MAX_OPENSEARCH_SUGGESTIONS = 10;
const DEFAULT_LOOKUP_RATE_LIMIT = 30;
const DEFAULT_LOOKUP_WINDOW_SECONDS = 60;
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
  'X-Content-Type-Options': 'nosniff',
};

function withActiveRateLimitHeaders(
  rateLimitCheck: RateLimitCheckResult | null
): Record<string, string> {
  if (rateLimitCheck) {
    const rateLimitHeaders = buildRateLimitHeaders(rateLimitCheck);
    return {
      ...rateLimitHeaders,
      'RateLimit-Policy': `${rateLimitHeaders['RateLimit-Limit']};w=${DEFAULT_LOOKUP_WINDOW_SECONDS}`,
    };
  }
  return buildPublicPolicyRateLimitHeaders(
    DEFAULT_LOOKUP_RATE_LIMIT,
    DEFAULT_LOOKUP_WINDOW_SECONDS
  );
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

function safeRequestHeaders(request: NextRequest | Request): Headers {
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

function extractLookupSearchParams(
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
      const parsed = new URL(
        sanitizeLoneSurrogates(rawUrl),
        CANONICAL_RATE_ORIGIN
      );
      return sanitizeSearchParams(parsed.searchParams);
    } catch {
      return new URLSearchParams();
    }
  }
  return new URLSearchParams();
}

function safeDisplayLocale(searchParams: URLSearchParams): SupportedRateLocale {
  try {
    const fromParam = searchParams.get('locale');
    if (fromParam === null) {
      return 'vi';
    }
    const bounded = truncateUtf16Safe(fromParam, MAX_LOCALE_PARAM_LENGTH);
    const syntheticReq = Object.create(null) as { url: string };
    syntheticReq.url = `${CANONICAL_RATE_ORIGIN}/api/v1/rate/lookup?locale=${encodeURIComponent(bounded)}`;
    return parseApiDisplayLocale(syntheticReq as unknown as Request);
  } catch {
    return 'vi';
  }
}

function readOwnPropSafe(
  obj: Record<string, unknown>,
  key: string
): { ok: true; present: boolean; value: unknown } | { ok: false } {
  if (isUnsafeKey(key)) {
    return { ok: true, present: false, value: undefined };
  }
  try {
    if (!Object.hasOwn(obj, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: obj[key] };
  } catch {
    return { ok: false };
  }
}

function normalizeRateLimitCheck(raw: unknown): RateLimitCheckResult | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  try {
    const ownKeys = Object.getOwnPropertyNames(raw);
    for (let i = 0; i < ownKeys.length; i += 1) {
      const key = ownKeys[i];
      if (typeof key === 'string' && isUnsafeKey(key)) {
        return null;
      }
    }
  } catch {
    return null;
  }
  const allowedProp = readOwnPropSafe(raw, 'allowed');
  if (
    !allowedProp.ok ||
    !allowedProp.present ||
    typeof allowedProp.value !== 'boolean'
  ) {
    return null;
  }
  const limitProp = readOwnPropSafe(raw, 'limit');
  if (
    !limitProp.ok ||
    !limitProp.present ||
    typeof limitProp.value !== 'number' ||
    !Number.isFinite(limitProp.value) ||
    limitProp.value < 1
  ) {
    return null;
  }
  const remainingProp = readOwnPropSafe(raw, 'remaining');
  const resetProp = readOwnPropSafe(raw, 'resetSeconds');
  if (!remainingProp.ok || !resetProp.ok) {
    return null;
  }
  const safeLimit = Math.min(100_000, Math.floor(limitProp.value));
  const safeRemaining =
    remainingProp.present &&
    typeof remainingProp.value === 'number' &&
    Number.isFinite(remainingProp.value)
      ? Math.max(0, Math.min(safeLimit, Math.floor(remainingProp.value)))
      : 0;
  const safeResetSeconds =
    resetProp.present &&
    typeof resetProp.value === 'number' &&
    Number.isFinite(resetProp.value) &&
    resetProp.value > 0
      ? Math.max(1, Math.min(86_400, Math.ceil(resetProp.value)))
      : DEFAULT_LOOKUP_WINDOW_SECONDS;
  return {
    allowed: allowedProp.value,
    limit: safeLimit,
    remaining: safeRemaining,
    resetSeconds: safeResetSeconds,
  };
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
    isUnsafeKey(merchantId) ||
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
          : 'Automated benchmark score'
        : locale === 'vi'
          ? 'Chuyên gia'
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
    return categorySlug ? `${categorySlug} - Rate` : 'Rate';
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
  const response = new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_CORS_HEADERS,
      ...buildPublicPolicyRateLimitHeaders(
        DEFAULT_LOOKUP_RATE_LIMIT,
        DEFAULT_LOOKUP_WINDOW_SECONDS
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
 * GET /api/v1/rate/lookup?q=<url_or_keyword>
 * Unified Lookup & URL Inspector API for Rate Homepage, Web Client, and Browser Extension MV3.
 * Parses Shopee / Lazada / Tiki URLs or search keywords and returns matched Master Product,
 * Live Offers, Fake Discount Analysis, JReviews Authenticity Summary, and Merchant Dual Risk Score.
 */
export async function GET(request: NextRequest | Request) {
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
    response = await handleLookupGet(request);
  } catch (error) {
    let isUnavailable = false;
    try {
      isUnavailable = isRateDataUnavailableError(error) === true;
    } catch {
      isUnavailable = false;
    }
    const rateLimitHeaders = buildPublicPolicyRateLimitHeaders(
      DEFAULT_LOOKUP_RATE_LIMIT,
      DEFAULT_LOOKUP_WINDOW_SECONDS
    );
    response = isUnavailable
      ? jsonApiError(
          503,
          'Rate lookup service is temporarily unavailable',
          undefined,
          {
            ...PUBLIC_API_ERROR_HEADERS,
            ...rateLimitHeaders,
          },
          'SERVICE_UNAVAILABLE'
        )
      : jsonApiError(
          500,
          'Failed to lookup product or shop URL',
          safeIsError(error) ? error : undefined,
          {
            ...PUBLIC_API_ERROR_HEADERS,
            ...rateLimitHeaders,
          },
          'INTERNAL_ERROR'
        );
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
      endpoint: '/api/v1/rate/lookup',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}

function safeExtractLookupFreshness(
  masterProduct: unknown,
  merchantProfile: unknown,
  matchedOffer: unknown,
  offers: unknown,
  matchedType?: unknown,
  suggestions?: unknown
): string {
  try {
    const candidates: string[] = [];
    const primary: unknown[] = [];
    if (isPlainRecord(masterProduct)) appendItem(primary, masterProduct);
    if (isPlainRecord(merchantProfile)) appendItem(primary, merchantProfile);
    if (isPlainRecord(matchedOffer)) appendItem(primary, matchedOffer);
    if (primary.length > 0) {
      const primaryFreshness = safeExtractRecordsFreshness(primary);
      if (primaryFreshness !== DATA_FRESHNESS_UNKNOWN) {
        appendItem(candidates, primaryFreshness);
      }
    }
    if (safeIsArray(offers)) {
      const offersFreshness = safeExtractRecordsFreshness(offers, undefined, {
        chunked: true,
      });
      if (offersFreshness !== DATA_FRESHNESS_UNKNOWN) {
        appendItem(candidates, offersFreshness);
      }
    }
    if (candidates.length > 0) {
      return resolveNewestFreshnessIso(candidates);
    }
    // Only fall back to suggestions on search_suggestions lookups; not_found
    // and merchant matches may carry unrelated generic fallback products.
    if (matchedType === 'search_suggestions' && safeIsArray(suggestions)) {
      return safeExtractRecordsFreshness(suggestions, undefined, {
        chunked: true,
      });
    }
    return DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

async function handleLookupGet(
  request: NextRequest | Request
): Promise<NextResponse> {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const rawRateLimitCheck: unknown = inspectRateLimiter.check(
      extractClientRateLimitKey(safeRequestHeaders(request))
    );
    const normalizedRateLimit = normalizeRateLimitCheck(rawRateLimitCheck);
    if (!normalizedRateLimit) {
      return jsonApiError(
        500,
        'Failed to lookup product or shop URL',
        undefined,
        {
          ...PUBLIC_API_ERROR_HEADERS,
          ...buildPublicPolicyRateLimitHeaders(
            DEFAULT_LOOKUP_RATE_LIMIT,
            DEFAULT_LOOKUP_WINDOW_SECONDS
          ),
        },
        'INTERNAL_ERROR'
      );
    }
    rateLimitCheck = normalizedRateLimit;
    if (!rateLimitCheck.allowed) {
      return inspectRateLimitResponse(PUBLIC_API_ERROR_HEADERS, rateLimitCheck);
    }
    const sp = extractLookupSearchParams(request);
    const locale = safeDisplayLocale(sp);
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
            ...buildPublicPolicyRateLimitHeaders(
              rateLimitCheck.limit,
              DEFAULT_LOOKUP_WINDOW_SECONDS
            ),
            [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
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
          ...withActiveRateLimitHeaders(rateLimitCheck),
        },
        'INVALID_QUERY'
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
          ...withActiveRateLimitHeaders(rateLimitCheck),
        },
        'INTERNAL_ERROR'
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
      ? safePublicReviewRisk(rawMerchantProfile)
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
      const boundedOffersForFreshness = denseArrayItems<unknown>(
        safeGetOwn(result, 'allOffers'),
        MAX_LOOKUP_LIST_ITEMS
      );
      return NextResponse.json(tuple, {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          ...buildPublicPolicyRateLimitHeaders(
            rateLimitCheck.limit,
            DEFAULT_LOOKUP_WINDOW_SECONDS
          ),
          [DATA_FRESHNESS_HEADER]: safeExtractLookupFreshness(
            rawMasterProduct,
            publicMerchantProfile,
            rawMatchedOffer,
            boundedOffersForFreshness,
            safeGetOwn(result, 'matchedType'),
            rawSuggestions
          ),
          'Content-Type': OPENSEARCH_CONTENT_TYPE,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
        },
      });
    }

    const rawAllOffers = denseArrayItems<(typeof result.allOffers)[number]>(
      safeGetOwn(result, 'allOffers'),
      MAX_LOOKUP_RADAR_OFFERS
    );

    const safeAllOffers: typeof rawAllOffers = [];
    for (let i = 0; i < rawAllOffers.length; i += 1) {
      const offer = rawAllOffers[i];
      if (!isPlainRecord(offer)) continue;
      appendItem(safeAllOffers, offer);
    }
    const publicAllOffers: typeof safeAllOffers = [];
    for (
      let i = 0;
      i < safeAllOffers.length &&
      publicAllOffers.length < MAX_LOOKUP_LIST_ITEMS;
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

    const radarSignal = masterProduct
      ? computeProductRadarSignal(masterProduct, safeAllOffers)
      : null;

    const data: Record<string, unknown> = {};
    const resultKeys = safeOwnRecordKeys(result);
    for (let i = 0; i < resultKeys.length; i += 1) {
      const key = resultKeys[i];
      if (key === undefined || OVERRIDDEN_RESULT_KEYS.has(key)) continue;
      setOwnProperty(data, key, safeGetOwn(result, key));
    }
    setOwnProperty(data, 'masterProduct', masterProduct);
    setOwnProperty(data, 'suggestions', suggestions);
    // A seller with no analysed review has no review risk (#1376).
    setOwnProperty(data, 'matchedOffer', publicMatchedOffer);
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
          ...buildPublicPolicyRateLimitHeaders(
            rateLimitCheck.limit,
            DEFAULT_LOOKUP_WINDOW_SECONDS
          ),
          [DATA_FRESHNESS_HEADER]: safeExtractLookupFreshness(
            rawMasterProduct,
            publicMerchantProfile,
            publicMatchedOffer,
            publicAllOffers,
            safeGetOwn(result, 'matchedType'),
            rawSuggestions
          ),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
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
        DEFAULT_LOOKUP_RATE_LIMIT,
        DEFAULT_LOOKUP_WINDOW_SECONDS
      );
    }
    if (isUnavailable) {
      return jsonApiError(
        503,
        'Rate lookup service is temporarily unavailable',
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
      'Failed to lookup product or shop URL',
      safeIsError(error) ? error : undefined,
      {
        ...PUBLIC_API_ERROR_HEADERS,
        ...rateLimitHeaders,
      },
      'INTERNAL_ERROR'
    );
  }
}
