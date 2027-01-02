import { NextRequest, NextResponse } from 'next/server';
import {
  computeProductRadarSignal,
  getCachedCompareMasterProducts,
  getCachedFilteredReviewCountsByMaster,
  getCachedMasterProductBySlug,
  getCachedMasterPlaceDetail,
  getCachedMasterProductOffers,
  getMasterProductHref,
} from '@/server/rate';
import { getCrossPlatformDealRadarWithStatus } from '@/server/rate/deals';
import {
  ItemModelUnavailableError,
  type RateItemVariant,
} from '@/lib/rate-api';
import { isRecordAutomatedBenchmarkOnly } from '@/lib/expert-citations';
import { freshItemGroupStats } from '@/lib/item-page';
import {
  BANK_SAVINGS_CATEGORY_SLUG,
  isBankSavingsRow,
  pickSavingsReferenceRow,
  savingsItemName,
  savingsTermMonths,
} from '@/lib/savings-term';
import { isValidOgSlug, parseOgVersusPair } from '@/lib/seo';
import {
  isValidPublicBusinessSlug,
  normalizeBusinessDomain,
} from '@/lib/business-directory';
import {
  getBusinessesReadClient,
  getPublicBusinessDetailResult,
  getPublicBusinessOrganizationRatingResult,
} from '@/server/rate/businesses';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  resolveNewestFreshnessIso,
  safeExtractComboCartFreshness,
  safeExtractRecordsFreshness,
} from '@/server/rate/agent-telemetry';
import {
  getCachedCatalogSlugResolution,
  getCachedCategorySlugById,
  getCachedItemVariants,
} from '@/server/rate/item-route';
import { resolveVersusPlan } from '@/server/rate/item-compare';
import { canonicalVersusOrder, inPairOrder } from '@/lib/item-compare';
import { EMPTY_RADAR_SIGNAL, isMultiPlatformFloor } from '@/lib/deal-radar';
import {
  freshMarketStats,
  isOfferCurrent,
  productMarketStats,
} from '@/lib/product-market-stats';
import {
  getMasterProductCategorySlug,
  isNonRetailCategoryOrEntity,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
import { scoreMasterProductForLeaderboard } from '@/lib/leaderboard-engine';
import { withScoringSpecs } from '@/lib/hero-products';
import {
  formatProductDisplayTitle,
  localizedDealProductName,
} from '@/lib/product-display-title';
import { toFormatLocale } from '@/lib/locale-format';
import {
  PERSONA_WEIGHTS,
  computeVersusWeightedResult,
  versusCategoryCriteriaHeadToHead,
} from '@/lib/versus-score';
import { executeComboCartOptimization } from '@/server/rate/combo-cart';
import { formatPlaceLocationDisplay } from '@/lib/place-details';
import {
  hasDrawableOgName,
  parseOgTruthCardQuery,
  renderOgTruthCardHttpResponse,
  resolveOgEntityType,
  type BusinessTruthCardData,
  type ComboTruthCardData,
  type ComboTruthCardPlanSummary,
  type DealsTruthCardData,
  type OgTruthCardData,
  type ParsedOgTruthCardQuery,
  type ProductTruthCardData,
  type VersusTruthCardData,
} from '@/lib/og-truth-card';
import {
  ARRAY_INDEX_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  hasUnsafeOwnKey,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

export const runtime = 'nodejs';

const LEADING_SLASHES_RE = /^\/+/;
const COMPARE_PREFIX_RE = /^\/compare\//;
const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_PROTO_DEPTH = 32;
const OG_RATE_LIMIT_MAX_REQUESTS = 60;
const OG_RATE_LIMIT_WINDOW_SECONDS = 60;

type SearchParamsResult =
  | {
      readonly kind: 'ok';
      readonly params: URLSearchParams;
      readonly rawSearch: string;
    }
  | { readonly kind: 'invalid_url' };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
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
  let depth = 0;
  while (cur !== null && cur !== Object.prototype && depth < MAX_PROTO_DEPTH) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
    depth += 1;
  }
  return false;
}

function buildNullProtoHeaders(
  entries: Record<string, string>
): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!key) continue;
    const val = entries[key];
    if (typeof val === 'string') {
      setOwnProperty(out, key, val);
    }
  }
  return out;
}

const OG_PUBLIC_HEADERS: Record<string, string> = buildNullProtoHeaders({
  ...PUBLIC_API_CORS_HEADERS,
  ...buildPublicPolicyRateLimitHeaders(
    OG_RATE_LIMIT_MAX_REQUESTS,
    OG_RATE_LIMIT_WINDOW_SECONDS
  ),
  'X-Content-Type-Options': 'nosniff',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
});

const OG_ERROR_HEADERS: Record<string, string> = buildNullProtoHeaders({
  ...OG_PUBLIC_HEADERS,
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
});

function buildNullProtoErrorBody(
  error: string,
  code?: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  if (code !== undefined) {
    setOwnProperty(body, 'code', sanitizeLoneSurrogates(code));
  }
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  return body;
}

function buildNullProtoResponseInit(
  status: number,
  headers: Record<string, string>
): ResponseInit {
  const init = Object.create(null) as Record<string, unknown>;
  setOwnProperty(init, 'status', status);
  setOwnProperty(init, 'headers', headers);
  return init as ResponseInit;
}

function buildOgErrorHeaders(
  rateLimitCheck: RateLimitCheckResult | null
): Record<string, string> {
  return buildNullProtoHeaders({
    ...OG_ERROR_HEADERS,
    ...(rateLimitCheck
      ? {
          ...buildPublicPolicyRateLimitHeaders(
            rateLimitCheck.limit,
            OG_RATE_LIMIT_WINDOW_SECONDS
          ),
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      : buildPublicPolicyRateLimitHeaders(
          OG_RATE_LIMIT_MAX_REQUESTS,
          OG_RATE_LIMIT_WINDOW_SECONDS
        )),
  });
}

function buildOgNotFoundHeaders(
  rateLimitCheck: RateLimitCheckResult,
  cardCacheControl?: string
): Record<string, string> {
  const isNoStore = cardCacheControl === 'no-store';
  return buildNullProtoHeaders({
    ...OG_PUBLIC_HEADERS,
    ...buildPublicPolicyRateLimitHeaders(
      rateLimitCheck.limit,
      OG_RATE_LIMIT_WINDOW_SECONDS
    ),
    ...(isNoStore ? buildRateLimitHeaders(rateLimitCheck) : {}),
    'Cache-Control': cardCacheControl ?? 'public, max-age=0, s-maxage=60',
    'X-Robots-Tag': 'noindex, nofollow',
  });
}

function buildOgJsonErrorResponse(
  status: number,
  message: string,
  code: string | undefined,
  rateLimitCheck: RateLimitCheckResult | null
): NextResponse {
  return NextResponse.json(
    buildNullProtoErrorBody(message, code),
    buildNullProtoResponseInit(status, buildOgErrorHeaders(rateLimitCheck))
  );
}

function buildOgRateLimitResponse(
  rateLimit?: RateLimitCheckResult
): NextResponse {
  const safeMessage =
    'Rate limit exceeded. Maximum 60 OG card renders per minute.';
  const effectiveResetSeconds =
    typeof rateLimit?.resetSeconds === 'number' &&
    Number.isFinite(rateLimit.resetSeconds) &&
    rateLimit.resetSeconds >= 1
      ? Math.min(86_400, Math.trunc(rateLimit.resetSeconds))
      : OG_RATE_LIMIT_WINDOW_SECONDS;
  const effectiveLimit =
    typeof rateLimit?.limit === 'number' && Number.isFinite(rateLimit.limit)
      ? rateLimit.limit
      : OG_RATE_LIMIT_MAX_REQUESTS;
  const rlHeaders = buildRateLimitHeaders({
    limit: effectiveLimit,
    remaining: 0,
    resetSeconds: effectiveResetSeconds,
  });
  const rlPolicyHeaders = buildPublicPolicyRateLimitHeaders(
    effectiveLimit,
    OG_RATE_LIMIT_WINDOW_SECONDS
  );

  const headers = Object.create(null) as Record<string, string>;
  const baseKeys = Object.keys(OG_ERROR_HEADERS);
  for (let i = 0; i < baseKeys.length; i += 1) {
    const key = baseKeys[i];
    if (!key) continue;
    const lower = key.toLowerCase();
    if (
      lower === 'ratelimit-limit' ||
      lower === 'ratelimit-remaining' ||
      lower === 'ratelimit-reset' ||
      lower === 'ratelimit-policy' ||
      lower === 'retry-after' ||
      lower === 'access-control-expose-headers'
    ) {
      continue;
    }
    const val = OG_ERROR_HEADERS[key];
    if (typeof val === 'string') {
      setOwnProperty(headers, key, val);
    }
  }
  setOwnProperty(headers, 'RateLimit-Limit', rlHeaders['RateLimit-Limit']);
  setOwnProperty(
    headers,
    'RateLimit-Remaining',
    rlHeaders['RateLimit-Remaining']
  );
  setOwnProperty(headers, 'RateLimit-Reset', rlHeaders['RateLimit-Reset']);
  setOwnProperty(
    headers,
    'RateLimit-Policy',
    rlPolicyHeaders['RateLimit-Policy']
  );
  setOwnProperty(headers, 'Retry-After', String(effectiveResetSeconds));
  setOwnProperty(
    headers,
    'Access-Control-Expose-Headers',
    'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
  );
  setOwnProperty(headers, DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  setOwnProperty(headers, 'Cache-Control', 'no-store');
  setOwnProperty(headers, 'X-Content-Type-Options', 'nosniff');
  setOwnProperty(headers, 'X-Robots-Tag', 'noindex, nofollow');

  return NextResponse.json(
    buildNullProtoErrorBody(safeMessage, 'RATE_LIMIT_EXCEEDED'),
    buildNullProtoResponseInit(429, headers)
  );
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
  const trimmed = rawUrl.trim();
  return (
    trimmed.length === 0 ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    rawUrl.startsWith('\\') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    trimmed.startsWith('\\')
  );
}

function parseBoundedUrl(rawUrl: string): URL | null {
  if (isMalformedRawUrl(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  const isRelative = trimmed.startsWith('/');
  if (!isRelative && !HTTP_ORIGIN_PREFIX_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = isRelative
      ? new URL(trimmed, 'https://rate.vn')
      : new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    (isRelative && parsed.origin !== 'https://rate.vn')
  ) {
    return null;
  }
  return parsed;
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
      if (
        !safeIsArray(entry) ||
        entry.length < 2 ||
        !Object.hasOwn(entry, 0) ||
        !Object.hasOwn(entry, 1)
      ) {
        return { kind: 'unreadable' };
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return { kind: 'invalid_url' };
      }
      if (
        HAS_CONTROL_CHAR_RE.test(rawKey) ||
        HAS_CONTROL_CHAR_RE.test(rawVal) ||
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return { kind: 'invalid_url' };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      URLSearchParams.prototype.append.call(clean, rawKey, rawVal);
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function safeGetSearchParams(request: unknown): SearchParamsResult {
  if (
    request === undefined ||
    request === null ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    return { kind: 'invalid_url' };
  }

  // Intentionally read outside a swallowing catch so revoked Proxy requests
  // and throwing getters propagate to the outer 500 handler.
  const hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');

  let nextUrlParams: URLSearchParams | null = null;
  let nextUrlExplicitSearchParams = false;
  let parsedHrefParams: URLSearchParams | null = null;
  let parsedHrefSearch = '';
  let validatedHref: string | null = null;
  if (hasNextUrl) {
    const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    if (nextUrl !== undefined) {
      if (
        nextUrl === null ||
        typeof nextUrl !== 'object' ||
        safeIsArray(nextUrl)
      ) {
        return { kind: 'invalid_url' };
      }
      try {
        if (hasNonObjectProtoProp(nextUrl, 'href')) {
          const href = (nextUrl as { href?: unknown }).href;
          if (href !== undefined) {
            if (typeof href !== 'string') {
              return { kind: 'invalid_url' };
            }
            const parsedHref = parseBoundedUrl(href);
            if (parsedHref === null) {
              return { kind: 'invalid_url' };
            }
            const copiedHref = copyBoundedSearchParams(parsedHref.searchParams);
            if (copiedHref.kind !== 'ok') {
              return { kind: 'invalid_url' };
            }
            validatedHref = href;
            parsedHrefParams = copiedHref.params;
            parsedHrefSearch = parsedHref.search;
          }
        }
      } catch {
        // Continue to searchParams or request.url fallback if nextUrl.href throws.
      }
      try {
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const rawSp = (nextUrl as { searchParams?: unknown }).searchParams;
          if (rawSp !== undefined) {
            const copied = copyBoundedSearchParams(rawSp);
            if (copied.kind === 'invalid_url') {
              return copied;
            }
            if (copied.kind === 'ok') {
              nextUrlParams = copied.params;
              nextUrlExplicitSearchParams = true;
            }
          }
        }
      } catch {
        // Fall back to parsedHrefParams or request.url below.
      }
      if (nextUrlParams === null && parsedHrefParams !== null) {
        nextUrlParams = parsedHrefParams;
      }
    }
  }

  if (hasNonObjectProtoProp(request, 'url')) {
    const rawUrl = (request as { url?: unknown }).url;
    if (rawUrl !== undefined) {
      if (typeof rawUrl !== 'string') {
        return { kind: 'invalid_url' };
      }
      if (validatedHref !== null && rawUrl === validatedHref) {
        const effectiveParams = nextUrlParams ?? new URLSearchParams();
        const isOverridden =
          nextUrlExplicitSearchParams &&
          parsedHrefParams !== null &&
          effectiveParams.toString() !== parsedHrefParams.toString();
        return {
          kind: 'ok',
          params: effectiveParams,
          rawSearch: isOverridden ? '' : parsedHrefSearch,
        };
      }
      const parsed = parseBoundedUrl(rawUrl);
      if (!parsed) {
        return { kind: 'invalid_url' };
      }
      const copied = copyBoundedSearchParams(parsed.searchParams);
      if (copied.kind !== 'ok') {
        return { kind: 'invalid_url' };
      }
      if (nextUrlParams !== null) {
        const isOverridden =
          nextUrlExplicitSearchParams &&
          nextUrlParams.toString() !== copied.params.toString();
        return {
          kind: 'ok',
          params: nextUrlParams,
          rawSearch: isOverridden ? '' : parsed.search,
        };
      }
      return {
        kind: 'ok',
        params: copied.params,
        rawSearch: parsed.search,
      };
    }
  }

  if (nextUrlParams !== null) {
    const isOverridden =
      nextUrlExplicitSearchParams &&
      parsedHrefParams !== null &&
      nextUrlParams.toString() !== parsedHrefParams.toString();
    return {
      kind: 'ok',
      params: nextUrlParams,
      rawSearch: isOverridden ? '' : parsedHrefSearch,
    };
  }

  return { kind: 'invalid_url' };
}

function safeRequestHeaders(request: NextRequest | Request): Headers {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    throw new TypeError('Invalid request object');
  }
  if (!hasNonObjectProtoProp(request, 'headers')) {
    return new Headers();
  }
  const headers = (request as { headers?: unknown }).headers;
  if (
    headers !== null &&
    typeof headers === 'object' &&
    !safeIsArray(headers) &&
    hasNonObjectProtoProp(headers, 'get') &&
    typeof (headers as { get?: unknown }).get === 'function'
  ) {
    return headers as Headers;
  }
  return new Headers();
}

function safeIsMap(value: unknown): value is Map<unknown, unknown> {
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
}

function safeIsItemModelUnavailableError(value: unknown): boolean {
  try {
    return value instanceof ItemModelUnavailableError;
  } catch {
    return false;
  }
}

function safeIsRateLimiter(
  value: unknown
): value is BoundedSlidingWindowRateLimiter {
  try {
    return value instanceof BoundedSlidingWindowRateLimiter;
  } catch {
    return false;
  }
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

function collectDenseArrayItems<T>(value: unknown, maxItems?: number): T[] {
  const out: T[] = [];
  if (!safeIsArray(value)) return out;
  const len = safeArrayLength(value);
  if (len === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
      appendItem(indices, idx);
    }
  }
  indices.sort((a, b) => a - b);
  const limit =
    typeof maxItems === 'number' &&
    Number.isSafeInteger(maxItems) &&
    maxItems >= 0
      ? maxItems
      : indices.length;
  for (let i = 0; i < indices.length && out.length < limit; i += 1) {
    try {
      appendItem(out, value[indices[i]!] as T);
    } catch {
      // Skip throwing element getters.
    }
  }
  return out;
}

type OgOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function isSafeOgPlainRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && !hasUnsafeOwnKey(value, UNSAFE_OBJECT_KEYS);
}

function tryReadOgOwnProp(record: unknown, key: string): OgOwnPropRead {
  if (!isSafeOgPlainRecord(record) || isUnsafeKey(key)) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(record, key);
    return {
      ok: true,
      present,
      value: present ? record[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function isMalformedOrTrueDegradedFlag(prop: OgOwnPropRead): boolean {
  if (!prop.ok) return true;
  if (!prop.present || prop.value === undefined) return false;
  if (typeof prop.value !== 'boolean') return true;
  return prop.value;
}

function readOwnProperty(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || isUnsafeKey(key)) return undefined;
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return record[key];
  } catch {
    return undefined;
  }
}

function safeFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return normalizeZero(value);
}

function safeNonNegativeInt(value: unknown): number {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : 0;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return normalizeZero(Math.floor(num));
}

function sanitizePlainRecord(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeKey(key)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      setOwnProperty(out, key, raw[key]);
    } catch {
      // Skip throwing getters.
    }
  }
  return out;
}

export const ogTruthCardRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 5_000,
});

type BusinessTruthCardResolution =
  | {
      readonly status: 'ok';
      readonly card: BusinessTruthCardData;
      readonly degraded?: boolean;
      readonly dataFreshness?: string;
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'degraded' };

export interface ProductTruthCardResolution {
  readonly card: ProductTruthCardData | null;
  readonly degraded: boolean;
  readonly dataFreshness?: string;
}

export interface VersusTruthCardResolution {
  readonly card: VersusTruthCardData | null;
  readonly degraded: boolean;
  readonly dataFreshness?: string;
}

export interface DealsTruthCardResolution {
  readonly card: DealsTruthCardData;
  readonly degraded: boolean;
  readonly dataFreshness?: string;
}

export interface ComboTruthCardResolution {
  readonly card: ComboTruthCardData | null;
  readonly degraded: boolean;
  readonly dataFreshness?: string;
}

export interface OgTruthCardResolvers {
  readonly resolveProduct: (
    slug: string,
    variant?: string | null,
    locale?: string | null
  ) => Promise<ProductTruthCardData | ProductTruthCardResolution | null>;
  readonly resolveVersus: (
    pair: readonly [string, string],
    locale?: string | null
  ) => Promise<VersusTruthCardData | VersusTruthCardResolution | null>;
  readonly resolveDeals: (
    locale?: string | null
  ) => Promise<DealsTruthCardData | DealsTruthCardResolution>;
  readonly resolveCombo?: (
    query: Extract<ParsedOgTruthCardQuery, { type: 'combo' }>
  ) => Promise<ComboTruthCardData | ComboTruthCardResolution | null>;
  readonly resolveBusiness?: (
    slug: string,
    locale?: string | null
  ) => Promise<BusinessTruthCardData | BusinessTruthCardResolution | null>;
  readonly rateLimiter?: BoundedSlidingWindowRateLimiter;
}

function pickDefaultItemVariant(
  variants: readonly RateItemVariant[],
  defaultId: string | null | undefined,
  isSavings: boolean
): RateItemVariant | undefined {
  const dense = collectDenseArrayItems<RateItemVariant>(variants);
  // The term a savings card and page show (DOS/Rate#7223).
  if (isSavings) {
    const shown = pickSavingsReferenceRow(dense);
    if (shown) return shown;
  }
  let defaultWithPrice: RateItemVariant | undefined;
  let firstWithPrice: RateItemVariant | undefined;
  let defaultAny: RateItemVariant | undefined;
  for (let i = 0; i < dense.length; i += 1) {
    const v = dense[i];
    if (!v || !isPlainRecord(v)) continue;
    const minPrice = safeFiniteNumber(readOwnProperty(v, 'min_price'), 0);
    const id = readOwnProperty(v, 'id');
    const isDefault =
      defaultId !== null && defaultId !== undefined && id === defaultId;
    if (isDefault && minPrice > 0 && !defaultWithPrice) {
      defaultWithPrice = v;
    }
    if (minPrice > 0 && !firstWithPrice) {
      firstWithPrice = v;
    }
    if (isDefault && !defaultAny) {
      defaultAny = v;
    }
  }
  return defaultWithPrice ?? firstWithPrice ?? defaultAny ?? dense[0];
}

async function isSavingsItem(item: {
  readonly category_id?: string | null;
}): Promise<boolean> {
  if (!item.category_id) return false;
  try {
    const slugs = await getCachedCategorySlugById();
    return slugs.get(item.category_id) === BANK_SAVINGS_CATEGORY_SLUG;
  } catch {
    return false;
  }
}

/** Each size's product and offers from the 180 s caches the Item page shares. */
const readItemSizeFromCache = async (variant: RateItemVariant) => {
  const product = await getCachedMasterProductBySlug(variant.slug);
  if (!product) return null;
  return { product, offers: await getCachedMasterProductOffers(product.id) };
};

/**
 * Picks the bank-savings term whose product backs the OG card using fresh
 * rates (DOS/Rate#7245), matching the product page title and hero when the
 * 12-month offer is older than 14 days while another term is fresh. Falls
 * back to the stored-price pick only when no fresh variant exists.
 */
async function pickSavingsItemVariantProduct(
  variants: readonly RateItemVariant[],
  defaultId: string | null | undefined,
  readSize: (
    variant: RateItemVariant
  ) => ReturnType<typeof readItemSizeFromCache>
): Promise<{
  product: Awaited<ReturnType<typeof getCachedMasterProductBySlug>>;
  readFailed: boolean;
}> {
  const dense = collectDenseArrayItems<RateItemVariant>(variants);
  let readFailed = false;
  const loaded = await Promise.all(
    dense.map(async (variant) => {
      try {
        const size = await readSize(variant);
        return size
          ? { variant, product: size.product, offers: size.offers }
          : null;
      } catch {
        readFailed = true;
        return null;
      }
    })
  );
  const sizes: Array<NonNullable<(typeof loaded)[number]>> = [];
  for (let i = 0; i < loaded.length; i += 1) {
    const entry = loaded[i];
    if (entry) appendItem(sizes, entry);
  }
  const freshPick = pickSavingsReferenceRow(
    sizes,
    (size) =>
      freshMarketStats(productMarketStats(size.product), size.offers).minPrice,
    (size) => savingsTermMonths(size.product)
  );
  if (freshPick) return { product: freshPick.product, readFailed };
  const fallbackVar = pickDefaultItemVariant(dense, defaultId, true);
  if (!fallbackVar) return { product: null, readFailed };
  const loadedFallback = sizes.find(
    (entry) => entry.variant.slug === fallbackVar.slug
  );
  return {
    product:
      loadedFallback?.product ??
      (await getCachedMasterProductBySlug(fallbackVar.slug)),
    readFailed,
  };
}

async function defaultResolveProductTruthCardWithStatus(
  slug: string,
  variantKey?: string | null,
  locale?: string | null
): Promise<ProductTruthCardResolution> {
  const cleanSlug =
    typeof slug === 'string' ? sanitizeLoneSurrogates(slug) : '';
  if (!cleanSlug) return { card: null, degraded: false };
  const cleanVariantKey =
    typeof variantKey === 'string'
      ? sanitizeLoneSurrogates(variantKey)
      : variantKey;
  const cleanLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : locale;

  const lowerSlug = cleanSlug.toLowerCase();
  let displaySlug = lowerSlug;
  let displayNameOverride: string | null = null;
  let itemGroupStats: {
    minPrice: number;
    maxPrice: number;
    sellerCount: number;
  } | null = null;
  let product = null;
  let resolvedViaItemModel = false;
  let savingsReadFailed = false;
  const variantFreshnessCandidates: string[] = [];
  const readItemSize = async (variant: RateItemVariant) => {
    const size = await readItemSizeFromCache(variant);
    if (!size) return null;
    const newestVariantFreshness = resolveNewestFreshnessIso([
      safeExtractRecordsFreshness(size.product),
      safeExtractRecordsFreshness(size.offers, undefined, { chunked: true }),
    ]);
    if (newestVariantFreshness !== DATA_FRESHNESS_UNKNOWN) {
      if (variantFreshnessCandidates.length === 0) {
        appendItem(variantFreshnessCandidates, newestVariantFreshness);
      } else {
        const merged = resolveNewestFreshnessIso([
          variantFreshnessCandidates[0],
          newestVariantFreshness,
        ]);
        if (merged !== DATA_FRESHNESS_UNKNOWN) {
          variantFreshnessCandidates[0] = merged;
        }
      }
    }
    return size;
  };

  try {
    const exactRes = await getCachedCatalogSlugResolution(cleanSlug);
    const resolution =
      exactRes ??
      (cleanSlug !== lowerSlug
        ? await getCachedCatalogSlugResolution(lowerSlug)
        : null);
    if (resolution?.kind === 'item') {
      resolvedViaItemModel = true;
      const variants = collectDenseArrayItems<RateItemVariant>(
        await getCachedItemVariants(resolution.item)
      );
      if (cleanVariantKey) {
        let explicitVar: RateItemVariant | undefined;
        for (let i = 0; i < variants.length; i += 1) {
          const v = variants[i];
          if (v && readOwnProperty(v, 'variant_key') === cleanVariantKey) {
            explicitVar = v;
            break;
          }
        }
        if (!explicitVar) {
          return { card: null, degraded: false };
        }
        product = await getCachedMasterProductBySlug(explicitVar.slug);
        if (product) {
          displaySlug = sanitizeLoneSurrogates(product.slug);
        }
      } else {
        const isSavings = await isSavingsItem(resolution.item);
        if (isSavings) {
          const savingsPick = await pickSavingsItemVariantProduct(
            variants,
            resolution.item.default_variant_id,
            readItemSizeFromCache
          );
          product = savingsPick.product;
          savingsReadFailed = savingsPick.readFailed;
          if (product) {
            displaySlug = sanitizeLoneSurrogates(resolution.item.slug);
            displayNameOverride = resolution.item.name
              ? sanitizeLoneSurrogates(resolution.item.name)
              : null;
          }
        } else {
          const picked = pickDefaultItemVariant(
            variants,
            resolution.item.default_variant_id,
            false
          );
          if (picked) {
            product = await getCachedMasterProductBySlug(picked.slug);
            if (product) {
              displaySlug = sanitizeLoneSurrogates(resolution.item.slug);
              displayNameOverride = resolution.item.name
                ? sanitizeLoneSurrogates(resolution.item.name)
                : null;
              // A savings card quotes the named term's own rate.
              if (variants.length > 1 && !isBankSavingsRow(product)) {
                itemGroupStats = await freshItemGroupStats(
                  variants,
                  readItemSize
                );
              }
            }
          }
        }
      }
    } else if (resolution?.kind === 'variant') {
      resolvedViaItemModel = true;
      product = await getCachedMasterProductBySlug(resolution.variant.slug);
      if (product) {
        displaySlug = sanitizeLoneSurrogates(resolution.variant.slug);
      } else {
        const variants = collectDenseArrayItems<RateItemVariant>(
          await getCachedItemVariants(resolution.item)
        );
        const isSavings = await isSavingsItem(resolution.item);
        if (isSavings) {
          const savingsPick = await pickSavingsItemVariantProduct(
            variants,
            resolution.item.default_variant_id,
            readItemSizeFromCache
          );
          product = savingsPick.product;
          savingsReadFailed = savingsPick.readFailed;
          if (product) {
            displaySlug = sanitizeLoneSurrogates(
              resolution.item.slug || product.slug
            );
            displayNameOverride = resolution.item.name
              ? sanitizeLoneSurrogates(resolution.item.name)
              : null;
          }
        } else {
          const fallbackVar = pickDefaultItemVariant(
            variants,
            resolution.item.default_variant_id,
            false
          );
          if (fallbackVar) {
            product = await getCachedMasterProductBySlug(fallbackVar.slug);
            if (product) {
              displaySlug = sanitizeLoneSurrogates(
                resolution.item.slug || product.slug
              );
              displayNameOverride = resolution.item.name
                ? sanitizeLoneSurrogates(resolution.item.name)
                : null;
              // A savings card quotes the named term's own rate.
              if (variants.length > 1 && !isBankSavingsRow(product)) {
                itemGroupStats = await freshItemGroupStats(
                  variants,
                  readItemSize
                );
              }
            }
          }
        }
      }
    }
  } catch (err) {
    if (!safeIsItemModelUnavailableError(err)) {
      throw err;
    }
  }

  if (!resolvedViaItemModel) {
    if (cleanVariantKey) {
      return { card: null, degraded: false };
    }
    product = await getCachedMasterProductBySlug(cleanSlug);
    if (product) {
      displaySlug = sanitizeLoneSurrogates(product.slug);
    }
  }

  if (!product) {
    return { card: null, degraded: savingsReadFailed };
  }

  let degraded = savingsReadFailed;
  const [filteredCounts, categorySlugById] = await Promise.all([
    getCachedFilteredReviewCountsByMaster().catch(
      (): Record<string, number> => {
        degraded = true;
        return {};
      }
    ),
    getCachedCategorySlugById().catch(() => {
      degraded = true;
      return new Map<string, string>();
    }),
  ]);

  const href = getMasterProductHref(product, categorySlugById);
  const categoryPath = href.split('/').slice(0, 2).join('/') || '/smartphones';
  const productCategorySlug = categoryPath.replace(LEADING_SLASHES_RE, '');
  const entityType = resolveOgEntityType(
    product.entity_type,
    productCategorySlug
  );
  const isNonRetail = isNonRetailCategoryOrEntity(
    productCategorySlug,
    entityType
  );
  const rawOffers = isNonRetail
    ? []
    : await getCachedMasterProductOffers(product.id);
  const offers = collectDenseArrayItems<(typeof rawOffers)[number]>(rawOffers);

  // Without offers last observed longer ago than their platform's threshold
  // (DOS/Rate#2531), for a single product and for each size of an Item group
  // (#2599).
  const marketStats =
    itemGroupStats ?? freshMarketStats(productMarketStats(product), offers);
  const inStockOffers: typeof offers = [];
  for (let i = 0; i < offers.length; i += 1) {
    const offer = offers[i];
    if (offer && isOfferCurrent(offer)) {
      appendItem(inStockOffers, offer);
    }
  }
  const radarSignal = isNonRetail
    ? EMPTY_RADAR_SIGNAL
    : computeProductRadarSignal(product, inStockOffers);

  const userScore5 = resolveCompareEffectiveUserRating(product);
  const expertScore10 = resolveCompareExpertRating10(product);
  const authenticReviews = resolveMasterAuthenticReviewsCount(product);
  const rawFilteredCount = safeIsMap(filteredCounts)
    ? filteredCounts.get(product.id)
    : readOwnProperty(filteredCounts, product.id);
  const filteredReviews = safeNonNegativeInt(rawFilteredCount);

  const radarKind =
    radarSignal.verdict === 'genuine_deal'
      ? isMultiPlatformFloor(radarSignal.genuineDeal)
        ? 'multi_platform_floor'
        : 'below_median'
      : radarSignal.verdict === 'fake_sale_trap'
        ? 'fake_sale_trap'
        : 'verified';

  const currency = resolveListingPriceCurrency({
    categorySlug: productCategorySlug,
    master: product,
    offers,
  });

  const cardName = sanitizeLoneSurrogates(
    formatProductDisplayTitle(
      {
        ...product,
        name:
          displayNameOverride && isBankSavingsRow(product)
            ? savingsItemName(displayNameOverride, product)
            : displayNameOverride || product.name,
      },
      cleanLocale,
      { categorySlug: productCategorySlug }
    )
  );
  const safeBrand =
    typeof product.brand === 'string'
      ? sanitizeLoneSurrogates(product.brand)
      : product.brand;

  const locationRes = await lazyPlaceLocationLabel(
    product,
    entityType,
    cardName,
    cleanLocale
  );
  if (locationRes.degraded) {
    degraded = true;
  }

  const dataFreshness = resolveNewestFreshnessIso([
    safeExtractRecordsFreshness(product),
    safeExtractRecordsFreshness(offers, undefined, { chunked: true }),
    ...variantFreshnessCandidates,
  ]);

  return {
    card: {
      type: 'product',
      slug: displaySlug,
      categoryPath: sanitizeLoneSurrogates(categoryPath),
      entityType,
      currency,
      name: cardName,
      brand: safeBrand,
      locationLabel: locationRes.label,
      minPriceVnd: isNonRetail ? 0 : safeFiniteNumber(marketStats.minPrice, 0),
      maxPriceVnd: isNonRetail ? 0 : safeFiniteNumber(marketStats.maxPrice, 0),
      sellerCount: isNonRetail
        ? 0
        : safeNonNegativeInt(marketStats.sellerCount),
      userScore5:
        typeof userScore5 === 'number' && Number.isFinite(userScore5)
          ? normalizeZero(userScore5)
          : userScore5,
      expertScore10,
      isAutomatedBenchmark: isRecordAutomatedBenchmarkOnly(product),
      authenticReviews,
      filteredReviews,
      radarKind: isNonRetail ? 'verified' : radarKind,
      savingsPct: isNonRetail ? 0 : safeFiniteNumber(radarSignal.savingsPct, 0),
      fakeMarkupPct: isNonRetail
        ? 0
        : safeFiniteNumber(radarSignal.fakeMarkupPct, 0),
      hasFakeSaleTrap: isNonRetail ? false : radarSignal.fakeSaleTrap !== null,
    },
    degraded,
    dataFreshness,
  };
}

export async function defaultResolveProductTruthCard(
  slug: string,
  variantKey?: string | null,
  locale?: string | null
): Promise<ProductTruthCardData | null> {
  const { card } = await defaultResolveProductTruthCardWithStatus(
    slug,
    variantKey,
    locale
  );
  return card;
}

function resolveMasterAuthenticReviewsCount(product: {
  authentic_review_count?: number | null;
  total_reviews?: number | null;
}): number {
  const authentic = readOwnProperty(product, 'authentic_review_count');
  const total = readOwnProperty(product, 'total_reviews');
  return safeNonNegativeInt(authentic ?? total ?? 0);
}

async function defaultResolveVersusTruthCardWithStatus(
  pair: readonly [string, string],
  locale?: string | null
): Promise<VersusTruthCardResolution> {
  const densePair = collectDenseArrayItems<string>(pair, 2);
  if (
    densePair.length < 2 ||
    typeof densePair[0] !== 'string' ||
    typeof densePair[1] !== 'string'
  ) {
    return { card: null, degraded: false };
  }
  const cleanPairA = sanitizeLoneSurrogates(densePair[0]);
  const cleanPairB = sanitizeLoneSurrogates(densePair[1]);
  if (!cleanPairA || !cleanPairB) return { card: null, degraded: false };
  const cleanLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : locale;

  let effectivePlan = await resolveVersusPlan(cleanPairA, cleanPairB);
  if (effectivePlan?.kind === 'redirect') {
    const redirectedVersus = sanitizeLoneSurrogates(effectivePlan.to)
      .split('?')[0]!
      .replace(COMPARE_PREFIX_RE, '');
    const redirectPair = parseOgVersusPair(redirectedVersus, 120, true);
    if (!redirectPair) {
      return { card: null, degraded: false };
    }
    effectivePlan = await resolveVersusPlan(redirectPair[0], redirectPair[1]);
  }
  if (effectivePlan && effectivePlan.kind !== 'render') {
    return { card: null, degraded: false };
  }

  let resolvedPair: [string, string];
  let canonicalVersusSlug: string;

  if (effectivePlan?.kind === 'render') {
    resolvedPair = [
      sanitizeLoneSurrogates(effectivePlan.slugA),
      sanitizeLoneSurrogates(effectivePlan.slugB),
    ];
    canonicalVersusSlug = sanitizeLoneSurrogates(
      effectivePlan.canonical
    ).replace(COMPARE_PREFIX_RE, '');
  } else {
    resolvedPair = canonicalVersusOrder(
      cleanPairA.toLowerCase(),
      cleanPairB.toLowerCase()
    );
    canonicalVersusSlug = `${resolvedPair[0]}-vs-${resolvedPair[1]}`;
  }

  let degraded = false;
  const [rawCompared, categorySlugById] = await Promise.all([
    getCachedCompareMasterProducts(resolvedPair.join(',')),
    getCachedCategorySlugById().catch(() => {
      degraded = true;
      return new Map<string, string>();
    }),
  ]);
  const compared =
    collectDenseArrayItems<(typeof rawCompared)[number]>(rawCompared);
  const [prodA, prodB] = inPairOrder(compared, resolvedPair);
  if (!prodA || !prodB) {
    return { card: null, degraded: false };
  }

  const catA = getMasterProductCategorySlug(prodA, categorySlugById);
  const catB = getMasterProductCategorySlug(prodB, categorySlugById);
  const scoredInputA = withScoringSpecs(prodA);
  const scoredInputB = withScoringSpecs(prodB);
  const metadataA = sanitizePlainRecord(scoredInputA.metadata);
  setOwnProperty(metadataA, 'category_slug', catA);
  const metadataB = sanitizePlainRecord(scoredInputB.metadata);
  setOwnProperty(metadataB, 'category_slug', catB);
  const scoreA = scoreMasterProductForLeaderboard(
    {
      ...scoredInputA,
      metadata: metadataA,
    },
    'combined'
  );
  const scoreB = scoreMasterProductForLeaderboard(
    {
      ...scoredInputB,
      metadata: metadataB,
    },
    'combined'
  );
  const overall = computeVersusWeightedResult(
    scoreA,
    scoreB,
    PERSONA_WEIGHTS.default,
    'default'
  );
  const criteriaRows = collectDenseArrayItems<
    ReturnType<typeof versusCategoryCriteriaHeadToHead>[number]
  >(versusCategoryCriteriaHeadToHead(scoreA, scoreB));
  let winsA = 0;
  let winsB = 0;
  for (let i = 0; i < criteriaRows.length; i += 1) {
    const row = criteriaRows[i];
    if (row?.winner === 'A') winsA += 1;
    else if (row?.winner === 'B') winsB += 1;
  }
  const statsA = productMarketStats(prodA);
  const statsB = productMarketStats(prodB);
  const entityTypeA = resolveOgEntityType(prodA.entity_type, catA);
  const entityTypeB = resolveOgEntityType(prodB.entity_type, catB);

  const nameA = sanitizeLoneSurrogates(
    formatProductDisplayTitle(prodA, cleanLocale, {
      categorySlug: catA,
    })
  );
  const nameB = sanitizeLoneSurrogates(
    formatProductDisplayTitle(prodB, cleanLocale, {
      categorySlug: catB,
    })
  );

  const [locationResA, locationResB] = await Promise.all([
    lazyPlaceLocationLabel(prodA, entityTypeA, nameA, cleanLocale),
    lazyPlaceLocationLabel(prodB, entityTypeB, nameB, cleanLocale),
  ]);
  if (locationResA.degraded || locationResB.degraded) {
    degraded = true;
  }

  return {
    card: {
      type: 'versus',
      versusSlug: canonicalVersusSlug,
      itemA: {
        slug: sanitizeLoneSurrogates(prodA.slug),
        categoryPath: `/${catA}`,
        entityType: entityTypeA,
        currency: resolveListingPriceCurrency({
          categorySlug: catA,
          master: prodA,
        }),
        name: nameA,
        brand:
          typeof prodA.brand === 'string'
            ? sanitizeLoneSurrogates(prodA.brand)
            : prodA.brand,
        locationLabel: locationResA.label,
        score5: safeFiniteNumber(overall.finalA, 0),
        minPriceVnd:
          entityTypeA === 'organization'
            ? 0
            : safeFiniteNumber(statsA.minPrice, 0),
        sellerCount:
          entityTypeA === 'organization'
            ? 0
            : safeNonNegativeInt(statsA.sellerCount),
        criterionWins: winsA,
        authenticReviews: resolveMasterAuthenticReviewsCount(prodA),
        expertScore10: resolveCompareExpertRating10(prodA),
        isAutomatedBenchmark: isRecordAutomatedBenchmarkOnly(prodA),
      },
      itemB: {
        slug: sanitizeLoneSurrogates(prodB.slug),
        categoryPath: `/${catB}`,
        entityType: entityTypeB,
        currency: resolveListingPriceCurrency({
          categorySlug: catB,
          master: prodB,
        }),
        name: nameB,
        brand:
          typeof prodB.brand === 'string'
            ? sanitizeLoneSurrogates(prodB.brand)
            : prodB.brand,
        locationLabel: locationResB.label,
        score5: safeFiniteNumber(overall.finalB, 0),
        minPriceVnd:
          entityTypeB === 'organization'
            ? 0
            : safeFiniteNumber(statsB.minPrice, 0),
        sellerCount:
          entityTypeB === 'organization'
            ? 0
            : safeNonNegativeInt(statsB.sellerCount),
        criterionWins: winsB,
        authenticReviews: resolveMasterAuthenticReviewsCount(prodB),
        expertScore10: resolveCompareExpertRating10(prodB),
        isAutomatedBenchmark: isRecordAutomatedBenchmarkOnly(prodB),
      },
      winnerSide: overall.tie ? 'tie' : overall.winnerSide,
      scoreDelta:
        typeof overall.delta === 'string'
          ? sanitizeLoneSurrogates(overall.delta)
          : overall.delta,
    },
    degraded,
    dataFreshness: safeExtractRecordsFreshness([prodA, prodB]),
  };
}

export async function defaultResolveVersusTruthCard(
  pair: readonly [string, string],
  locale?: string | null
): Promise<VersusTruthCardData | null> {
  const { card } = await defaultResolveVersusTruthCardWithStatus(pair, locale);
  return card;
}

/**
 * District and city of a place whose name the card cannot draw (a CJK-only name,
 * DOS/Rate#3060), so the card can tell it from other places of its category. Read only in
 * that rare case; a failed or empty read gives `undefined`.
 */
async function lazyPlaceLocationLabel(
  product: { readonly id: string },
  entityType: string | null | undefined,
  name: string,
  locale: string | null | undefined
): Promise<{ readonly label: string | undefined; readonly degraded: boolean }> {
  if (entityType !== 'place' || hasDrawableOgName(name)) {
    return { label: undefined, degraded: false };
  }
  try {
    const detail: unknown = await getCachedMasterPlaceDetail(product.id);
    if (detail === null || detail === undefined) {
      return { label: undefined, degraded: false };
    }
    if (!isSafeOgPlainRecord(detail)) {
      return { label: undefined, degraded: true };
    }
    const districtProp = tryReadOgOwnProp(detail, 'district_code');
    const provinceProp = tryReadOgOwnProp(detail, 'province_code');
    if (!districtProp.ok || !provinceProp.ok) {
      return { label: undefined, degraded: true };
    }
    const formatted = formatPlaceLocationDisplay(
      typeof districtProp.value === 'string' ? districtProp.value : undefined,
      typeof provinceProp.value === 'string' ? provinceProp.value : undefined,
      locale
    );
    return {
      label:
        typeof formatted === 'string'
          ? sanitizeLoneSurrogates(formatted)
          : undefined,
      degraded: false,
    };
  } catch {
    return { label: undefined, degraded: true };
  }
}

async function defaultResolveDealsTruthCardWithStatus(
  locale?: string | null
): Promise<DealsTruthCardResolution> {
  const cleanLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : locale;
  const radarResult: unknown = await getCrossPlatformDealRadarWithStatus({
    categorySlug: 'all',
    limit: 50,
  });
  if (!isSafeOgPlainRecord(radarResult)) {
    return {
      card: {
        type: 'deals',
        genuineDealCount: 0,
        fakeSaleTrapCount: 0,
        totalOffersAnalyzed: 0,
        totalClustersAnalyzed: 0,
        topDeals: [],
      },
      degraded: true,
    };
  }

  const radarProp = tryReadOgOwnProp(radarResult, 'radar');
  const degradedProp = tryReadOgOwnProp(radarResult, 'degraded');
  const categoryMapDegradedProp = tryReadOgOwnProp(
    radarResult,
    'categoryMapDegraded'
  );
  const itemLinksDegradedProp = tryReadOgOwnProp(
    radarResult,
    'itemLinksDegraded'
  );

  let degraded =
    isMalformedOrTrueDegradedFlag(degradedProp) ||
    isMalformedOrTrueDegradedFlag(categoryMapDegradedProp) ||
    isMalformedOrTrueDegradedFlag(itemLinksDegradedProp) ||
    !radarProp.ok ||
    !radarProp.present ||
    !isSafeOgPlainRecord(radarProp.value);

  if (
    !radarProp.ok ||
    !radarProp.present ||
    !isSafeOgPlainRecord(radarProp.value)
  ) {
    return {
      card: {
        type: 'deals',
        genuineDealCount: 0,
        fakeSaleTrapCount: 0,
        totalOffersAnalyzed: 0,
        totalClustersAnalyzed: 0,
        topDeals: [],
      },
      degraded: true,
    };
  }

  const radar = radarProp.value;
  const genuineDealsProp = tryReadOgOwnProp(radar, 'genuineDeals');
  const fakeSaleTrapsProp = tryReadOgOwnProp(radar, 'fakeSaleTraps');
  const totalOffersProp = tryReadOgOwnProp(radar, 'totalOffersAnalyzed');
  const totalClustersProp = tryReadOgOwnProp(radar, 'totalClustersAnalyzed');

  if (
    !genuineDealsProp.ok ||
    !genuineDealsProp.present ||
    !safeIsArray(genuineDealsProp.value) ||
    !fakeSaleTrapsProp.ok ||
    !fakeSaleTrapsProp.present ||
    !safeIsArray(fakeSaleTrapsProp.value) ||
    !totalOffersProp.ok ||
    !totalClustersProp.ok
  ) {
    degraded = true;
  }

  const genuineDeals =
    genuineDealsProp.ok && safeIsArray(genuineDealsProp.value)
      ? collectDenseArrayItems<unknown>(genuineDealsProp.value)
      : [];
  const fakeSaleTraps =
    fakeSaleTrapsProp.ok && safeIsArray(fakeSaleTrapsProp.value)
      ? collectDenseArrayItems<unknown>(fakeSaleTrapsProp.value)
      : [];
  const topDeals: Array<DealsTruthCardData['topDeals'][number]> = [];
  for (let i = 0; i < genuineDeals.length && topDeals.length < 4; i += 1) {
    const deal = genuineDeals[i];
    if (!isSafeOgPlainRecord(deal)) {
      degraded = true;
      continue;
    }
    const categorySlugProp = tryReadOgOwnProp(deal, 'categorySlug');
    const currencyProp = tryReadOgOwnProp(deal, 'currency');
    const priceCurrentProp = tryReadOgOwnProp(deal, 'priceCurrent');
    const savingsPctProp = tryReadOgOwnProp(deal, 'savingsVsMedianPct');
    const marketOfferCountProp = tryReadOgOwnProp(deal, 'marketOfferCount');
    if (
      !categorySlugProp.ok ||
      typeof categorySlugProp.value !== 'string' ||
      !currencyProp.ok ||
      !priceCurrentProp.ok ||
      !savingsPctProp.ok ||
      !marketOfferCountProp.ok
    ) {
      degraded = true;
      continue;
    }
    const categorySlug = sanitizeLoneSurrogates(categorySlugProp.value);
    let dealName = '';
    try {
      dealName = sanitizeLoneSurrogates(
        localizedDealProductName(
          deal as Parameters<typeof localizedDealProductName>[0],
          cleanLocale
        )
      );
    } catch {
      degraded = true;
      continue;
    }
    const rawCurrency = currencyProp.present ? currencyProp.value : undefined;
    const currency =
      rawCurrency === 'VND' || rawCurrency === 'PCT'
        ? rawCurrency
        : resolveListingPriceCurrency({ categorySlug });
    appendItem(topDeals, {
      name: dealName,
      categorySlug,
      categoryPath: `/${categorySlug}`,
      currency,
      minPriceVnd: safeFiniteNumber(priceCurrentProp.value, 0),
      savingsPct: safeFiniteNumber(savingsPctProp.value, 0),
      offerCount: safeNonNegativeInt(marketOfferCountProp.value),
    });
  }

  return {
    card: {
      type: 'deals',
      genuineDealCount: genuineDeals.length,
      fakeSaleTrapCount: fakeSaleTraps.length,
      totalOffersAnalyzed: safeNonNegativeInt(
        totalOffersProp.ok ? totalOffersProp.value : 0
      ),
      totalClustersAnalyzed: safeNonNegativeInt(
        totalClustersProp.ok ? totalClustersProp.value : 0
      ),
      topDeals,
    },
    degraded,
    dataFreshness: safeExtractRecordsFreshness(radar),
  };
}

function toComboPlanSummary(plan: unknown): {
  readonly summary: ComboTruthCardPlanSummary | null;
  readonly malformed: boolean;
} {
  if (plan === null || plan === undefined) {
    return { summary: null, malformed: false };
  }
  if (!isSafeOgPlainRecord(plan)) {
    return { summary: null, malformed: true };
  }
  const groupsProp = tryReadOgOwnProp(plan, 'storeGroups');
  const distinctStoreCountProp = tryReadOgOwnProp(plan, 'distinctStoreCount');
  const itemsSubtotalProp = tryReadOgOwnProp(plan, 'itemsSubtotalVnd');
  const shippingProp = tryReadOgOwnProp(plan, 'shippingVnd');
  const totalProp = tryReadOgOwnProp(plan, 'totalVnd');
  const allOfficialProp = tryReadOgOwnProp(plan, 'allOfficial');
  const avgTrustScoreProp = tryReadOgOwnProp(plan, 'avgTrustScore');
  if (
    !groupsProp.ok ||
    !distinctStoreCountProp.ok ||
    !itemsSubtotalProp.ok ||
    !shippingProp.ok ||
    !totalProp.ok ||
    !allOfficialProp.ok ||
    !avgTrustScoreProp.ok
  ) {
    return { summary: null, malformed: true };
  }
  let malformed = groupsProp.present && !safeIsArray(groupsProp.value);
  const groups = safeIsArray(groupsProp.value)
    ? collectDenseArrayItems<unknown>(groupsProp.value)
    : [];
  let verifiedSafeStoreCount = 0;
  const storeNames: string[] = [];
  for (let i = 0; i < groups.length; i += 1) {
    const g = groups[i];
    if (!isSafeOgPlainRecord(g)) {
      malformed = true;
      continue;
    }
    const trustBadgeProp = tryReadOgOwnProp(g, 'trustBadge');
    if (!trustBadgeProp.ok) {
      malformed = true;
      continue;
    }
    if (
      trustBadgeProp.present &&
      trustBadgeProp.value !== null &&
      trustBadgeProp.value !== undefined
    ) {
      if (!isSafeOgPlainRecord(trustBadgeProp.value)) {
        malformed = true;
      } else {
        const verifiedSafeProp = tryReadOgOwnProp(
          trustBadgeProp.value,
          'verifiedSafe'
        );
        if (!verifiedSafeProp.ok) {
          malformed = true;
        } else if (verifiedSafeProp.value === true) {
          verifiedSafeStoreCount += 1;
        }
      }
    }
    const merchantNameProp = tryReadOgOwnProp(g, 'merchantName');
    if (!merchantNameProp.ok) {
      malformed = true;
      continue;
    }
    if (
      typeof merchantNameProp.value === 'string' &&
      merchantNameProp.value.length > 0
    ) {
      const cleanName = sanitizeLoneSurrogates(merchantNameProp.value);
      if (cleanName.length > 0) {
        appendItem(storeNames, cleanName);
      }
    }
  }
  return {
    summary: {
      distinctStoreCount: safeNonNegativeInt(distinctStoreCountProp.value),
      itemsSubtotalVnd: safeFiniteNumber(itemsSubtotalProp.value, 0),
      shippingVnd: safeFiniteNumber(shippingProp.value, 0),
      totalVnd: safeFiniteNumber(totalProp.value, 0),
      allOfficial: allOfficialProp.value === true,
      avgTrustScore: safeFiniteNumber(avgTrustScoreProp.value, 0),
      verifiedSafeStoreCount,
      storeNames,
    },
    malformed,
  };
}

async function defaultResolveComboTruthCardWithStatus(
  query: Extract<ParsedOgTruthCardQuery, { type: 'combo' }>
): Promise<ComboTruthCardResolution> {
  const queryItems = collectDenseArrayItems<string>(query.items);
  const res: unknown = await executeComboCartOptimization({
    items: queryItems,
    officialOnly: query.officialOnly,
    minTrust: query.minTrust,
    maxStores: query.maxStores,
    shippingVnd: query.shippingVnd,
    locale: toFormatLocale(query.locale),
  });
  if (!isSafeOgPlainRecord(res)) {
    return { card: null, degraded: true };
  }
  const degradedProp = tryReadOgOwnProp(res, 'degraded');
  const okProp = tryReadOgOwnProp(res, 'ok');
  if (!degradedProp.ok || !okProp.ok || !okProp.present) {
    return { card: null, degraded: true };
  }
  let degraded = isMalformedOrTrueDegradedFlag(degradedProp);
  if (typeof okProp.value !== 'boolean') {
    return { card: null, degraded: true };
  }
  if (okProp.value !== true) {
    const codeProp = tryReadOgOwnProp(res, 'code');
    if (!codeProp.ok || codeProp.value !== 'INVALID_QUERY') {
      degraded = true;
    }
    return { card: null, degraded };
  }

  const dataProp = tryReadOgOwnProp(res, 'data');
  if (
    !dataProp.ok ||
    !dataProp.present ||
    !isSafeOgPlainRecord(dataProp.value)
  ) {
    return { card: null, degraded: true };
  }
  const data = dataProp.value;
  const itemsProp = tryReadOgOwnProp(data, 'items');
  const missingSlugsProp = tryReadOgOwnProp(data, 'missingSlugs');
  const dataQueryProp = tryReadOgOwnProp(data, 'query');
  const singleStoreBestProp = tryReadOgOwnProp(data, 'singleStoreBest');
  const multiStoreOptimalProp = tryReadOgOwnProp(data, 'multiStoreOptimal');
  const savingsVndProp = tryReadOgOwnProp(data, 'savingsVsSingleStoreVnd');
  const savingsPctProp = tryReadOgOwnProp(data, 'savingsVsSingleStorePct');
  if (
    !itemsProp.ok ||
    !itemsProp.present ||
    !safeIsArray(itemsProp.value) ||
    !missingSlugsProp.ok ||
    !missingSlugsProp.present ||
    !safeIsArray(missingSlugsProp.value) ||
    !dataQueryProp.ok ||
    !dataQueryProp.present ||
    !isSafeOgPlainRecord(dataQueryProp.value) ||
    !singleStoreBestProp.ok ||
    !multiStoreOptimalProp.ok ||
    !savingsVndProp.ok ||
    !savingsPctProp.ok
  ) {
    return { card: null, degraded: true };
  }

  const dataQuery = dataQueryProp.value;
  const officialOnlyProp = tryReadOgOwnProp(dataQuery, 'officialOnly');
  const minTrustProp = tryReadOgOwnProp(dataQuery, 'minTrust');
  const maxStoresProp = tryReadOgOwnProp(dataQuery, 'maxStores');
  const shippingVndProp = tryReadOgOwnProp(dataQuery, 'shippingVnd');
  if (
    !officialOnlyProp.ok ||
    !minTrustProp.ok ||
    !maxStoresProp.ok ||
    !shippingVndProp.ok
  ) {
    return { card: null, degraded: true };
  }

  const allItems = collectDenseArrayItems<unknown>(itemsProp.value);
  const foundItems: Array<{ slug: string; name: string }> = [];
  for (let i = 0; i < allItems.length; i += 1) {
    const item = allItems[i];
    if (!isSafeOgPlainRecord(item)) {
      degraded = true;
      continue;
    }
    const foundProp = tryReadOgOwnProp(item, 'found');
    if (!foundProp.ok) {
      degraded = true;
      continue;
    }
    if (foundProp.value === true) {
      const requestedSlugProp = tryReadOgOwnProp(item, 'requestedSlug');
      const displayNameProp = tryReadOgOwnProp(item, 'display_name');
      const nameProp = tryReadOgOwnProp(item, 'name');
      if (
        !requestedSlugProp.ok ||
        typeof requestedSlugProp.value !== 'string' ||
        !displayNameProp.ok ||
        !nameProp.ok
      ) {
        degraded = true;
        continue;
      }
      const rawName =
        typeof displayNameProp.value === 'string' &&
        displayNameProp.value.length > 0
          ? displayNameProp.value
          : typeof nameProp.value === 'string'
            ? nameProp.value
            : '';
      if (!rawName) {
        degraded = true;
        continue;
      }
      appendItem(foundItems, {
        slug: sanitizeLoneSurrogates(requestedSlugProp.value),
        name: sanitizeLoneSurrogates(rawName),
      });
    }
  }
  const missingSlugs = collectDenseArrayItems<string>(missingSlugsProp.value);
  if (foundItems.length < 2 || missingSlugs.length > 0) {
    return { card: null, degraded };
  }

  const singleBest = toComboPlanSummary(singleStoreBestProp.value);
  const multiOpt = toComboPlanSummary(multiStoreOptimalProp.value);
  if (singleBest.malformed || multiOpt.malformed) {
    degraded = true;
  }

  return {
    card: {
      type: 'combo',
      items: foundItems,
      query: {
        officialOnly: officialOnlyProp.value === true,
        minTrust: safeFiniteNumber(minTrustProp.value, 0),
        maxStores: safeNonNegativeInt(maxStoresProp.value),
        shippingVnd: safeFiniteNumber(shippingVndProp.value, 0),
      },
      singleStoreBest: singleBest.summary,
      multiStoreOptimal: multiOpt.summary,
      savingsVsSingleStoreVnd: safeFiniteNumber(savingsVndProp.value, 0),
      savingsVsSingleStorePct: safeFiniteNumber(savingsPctProp.value, 0),
      snapshotTimestampIso: new Date().toISOString(),
    },
    degraded,
    dataFreshness: safeExtractComboCartFreshness(res),
  };
}

export async function defaultResolveComboTruthCard(
  query: Extract<ParsedOgTruthCardQuery, { type: 'combo' }>
): Promise<ComboTruthCardData | null> {
  const { card } = await defaultResolveComboTruthCardWithStatus(query);
  return card;
}

const BUSINESS_DETAIL_LISTINGS_PAGE_LIMIT = 100;

type ParsedOgHttpStatus =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false };

function parseOgQueryHttpStatus(raw: unknown): ParsedOgHttpStatus {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw >= 600
    ) {
      return { ok: false };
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
      return { ok: false };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false };
  }
  return { ok: false };
}

function isAcceptableOgCountHttpStatus(status: number | undefined): boolean {
  return status === undefined || status === 200 || status === 206;
}

async function countApprovedBusinessListingsExact(
  businessId: string
): Promise<number | null> {
  const readClient = getBusinessesReadClient();
  if (!readClient || !businessId) {
    return null;
  }
  try {
    const rawRes: unknown = await readClient
      .schema('rate')
      .from('business_listings')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', businessId)
      .eq('status', 'approved');
    if (!isSafeOgPlainRecord(rawRes)) {
      return null;
    }
    const countProp = tryReadOgOwnProp(rawRes, 'count');
    const errorProp = tryReadOgOwnProp(rawRes, 'error');
    const dataProp = tryReadOgOwnProp(rawRes, 'data');
    const statusProp = tryReadOgOwnProp(rawRes, 'status');
    if (!countProp.ok || !errorProp.ok || !dataProp.ok || !statusProp.ok) {
      return null;
    }
    if (!countProp.present && !errorProp.present && !dataProp.present) {
      return null;
    }
    const rawError = errorProp.present ? errorProp.value : undefined;
    if (rawError !== null && rawError !== undefined) {
      return null;
    }
    const parsedStatus = parseOgQueryHttpStatus(
      statusProp.present ? statusProp.value : undefined
    );
    if (
      !parsedStatus.ok ||
      !isAcceptableOgCountHttpStatus(parsedStatus.status)
    ) {
      return null;
    }
    if (
      dataProp.present &&
      dataProp.value !== null &&
      dataProp.value !== undefined &&
      !safeIsArray(dataProp.value)
    ) {
      return null;
    }
    if (!countProp.present) {
      return null;
    }
    const count = countProp.value;
    if (
      typeof count === 'number' &&
      !Object.is(count, -0) &&
      Number.isSafeInteger(count) &&
      count >= 0
    ) {
      return count;
    }
  } catch {
    // Fall back to capped indicator when exact count cannot be queried.
  }
  return null;
}

async function defaultResolveBusinessTruthCard(
  slug: string,
  _locale?: string | null
): Promise<BusinessTruthCardResolution> {
  const cleanSlug =
    typeof slug === 'string'
      ? sanitizeLoneSurrogates(slug).trim().toLowerCase()
      : '';
  if (!isValidPublicBusinessSlug(cleanSlug) || !isValidOgSlug(cleanSlug, 120)) {
    return { status: 'not_found' };
  }

  const detailResult: unknown = await getPublicBusinessDetailResult(cleanSlug);
  if (!isSafeOgPlainRecord(detailResult)) {
    return { status: 'degraded' };
  }
  const detailStatusProp = tryReadOgOwnProp(detailResult, 'status');
  if (!detailStatusProp.ok || !detailStatusProp.present) {
    return { status: 'degraded' };
  }
  if (detailStatusProp.value === 'degraded') {
    return { status: 'degraded' };
  }
  if (
    detailStatusProp.value === 'not_found' ||
    detailStatusProp.value === 'invalid_slug'
  ) {
    return { status: 'not_found' };
  }
  if (detailStatusProp.value !== 'ok') {
    return { status: 'degraded' };
  }

  const detailProp = tryReadOgOwnProp(detailResult, 'detail');
  if (
    !detailProp.ok ||
    !detailProp.present ||
    !isSafeOgPlainRecord(detailProp.value)
  ) {
    return { status: 'degraded' };
  }
  const businessProp = tryReadOgOwnProp(detailProp.value, 'business');
  const listingsProp = tryReadOgOwnProp(detailProp.value, 'listings');
  if (
    !businessProp.ok ||
    !businessProp.present ||
    !isSafeOgPlainRecord(businessProp.value) ||
    !listingsProp.ok ||
    !listingsProp.present ||
    !safeIsArray(listingsProp.value)
  ) {
    return { status: 'degraded' };
  }

  const business = businessProp.value;
  const listings = listingsProp.value;

  const verificationStatusProp = tryReadOgOwnProp(
    business,
    'verification_status'
  );
  if (
    !verificationStatusProp.ok ||
    typeof verificationStatusProp.value !== 'string'
  ) {
    return { status: 'degraded' };
  }
  if (verificationStatusProp.value !== 'verified') {
    return { status: 'not_found' };
  }

  const businessIdProp = tryReadOgOwnProp(business, 'id');
  const businessSlugProp = tryReadOgOwnProp(business, 'slug');
  const businessNameProp = tryReadOgOwnProp(business, 'name');
  const businessLegalNameProp = tryReadOgOwnProp(business, 'legal_name');
  const primaryTypeProp = tryReadOgOwnProp(business, 'primary_type');
  const approvedCountProp = tryReadOgOwnProp(
    business,
    'approved_listing_count'
  );
  const primaryDomainProp = tryReadOgOwnProp(business, 'primary_domain');
  const countryCodeProp = tryReadOgOwnProp(business, 'country_code');
  const domainVerifiedAtProp = tryReadOgOwnProp(business, 'domain_verified_at');
  if (
    !businessIdProp.ok ||
    typeof businessIdProp.value !== 'string' ||
    !businessSlugProp.ok ||
    typeof businessSlugProp.value !== 'string' ||
    !businessNameProp.ok ||
    typeof businessNameProp.value !== 'string' ||
    !businessLegalNameProp.ok ||
    !primaryTypeProp.ok ||
    typeof primaryTypeProp.value !== 'string' ||
    !approvedCountProp.ok ||
    !primaryDomainProp.ok ||
    !countryCodeProp.ok ||
    !domainVerifiedAtProp.ok
  ) {
    return { status: 'degraded' };
  }

  const canonicalSlug = sanitizeLoneSurrogates(businessSlugProp.value)
    .trim()
    .toLowerCase();
  if (
    !isValidPublicBusinessSlug(canonicalSlug) ||
    !isValidOgSlug(canonicalSlug, 120)
  ) {
    return { status: 'not_found' };
  }

  const listingsLen = safeArrayLength(listings);
  const baseApprovedCount = Math.max(
    safeNonNegativeInt(approvedCountProp.value),
    listingsLen
  );
  const mayHitDetailPageCap =
    listingsLen >= BUSINESS_DETAIL_LISTINGS_PAGE_LIMIT &&
    baseApprovedCount <= BUSINESS_DETAIL_LISTINGS_PAGE_LIMIT;

  const [orgRatingResult, exactApprovedCount] = await Promise.all([
    getPublicBusinessOrganizationRatingResult({
      id: businessIdProp.value,
      slug: businessSlugProp.value,
      name: businessNameProp.value,
      legal_name:
        typeof businessLegalNameProp.value === 'string'
          ? businessLegalNameProp.value
          : null,
    }).catch((): unknown => ({
      rating: null,
      degraded: true,
    })),
    mayHitDetailPageCap
      ? countApprovedBusinessListingsExact(businessIdProp.value)
      : Promise.resolve(null),
  ]);

  let orgRatingDegraded = false;
  let hasNonNullRating = false;
  let rawRatingValue: unknown = undefined;
  let rawReviewCount: unknown = undefined;
  if (!isSafeOgPlainRecord(orgRatingResult)) {
    orgRatingDegraded = true;
  } else {
    const ratingProp = tryReadOgOwnProp(orgRatingResult, 'rating');
    const orgDegradedProp = tryReadOgOwnProp(orgRatingResult, 'degraded');
    if (
      !ratingProp.ok ||
      !ratingProp.present ||
      isMalformedOrTrueDegradedFlag(orgDegradedProp)
    ) {
      orgRatingDegraded = true;
    }
    if (ratingProp.ok && ratingProp.present && ratingProp.value !== null) {
      hasNonNullRating = true;
      if (!isSafeOgPlainRecord(ratingProp.value)) {
        orgRatingDegraded = true;
      } else {
        const ratingValueProp = tryReadOgOwnProp(
          ratingProp.value,
          'ratingValue'
        );
        const reviewCountProp = tryReadOgOwnProp(
          ratingProp.value,
          'reviewCount'
        );
        if (!ratingValueProp.ok || !reviewCountProp.ok) {
          orgRatingDegraded = true;
        } else {
          rawRatingValue = ratingValueProp.value;
          rawReviewCount = reviewCountProp.value;
        }
      }
    }
  }

  const validRatingValue =
    typeof rawRatingValue === 'number' &&
    !Object.is(rawRatingValue, -0) &&
    Number.isFinite(rawRatingValue) &&
    rawRatingValue >= 1 &&
    rawRatingValue <= 5
      ? normalizeZero(rawRatingValue)
      : null;
  const validReviewCount =
    typeof rawReviewCount === 'number' &&
    !Object.is(rawReviewCount, -0) &&
    Number.isSafeInteger(rawReviewCount) &&
    rawReviewCount > 0
      ? normalizeZero(rawReviewCount)
      : null;
  const hasValidRating = validRatingValue !== null && validReviewCount !== null;
  if (hasNonNullRating && !hasValidRating) {
    orgRatingDegraded = true;
  }

  const detailDegradedProp = tryReadOgOwnProp(detailResult, 'degraded');
  const approvedListingCount =
    exactApprovedCount !== null
      ? Math.max(baseApprovedCount, exactApprovedCount)
      : baseApprovedCount;
  const approvedListingCountCapped =
    mayHitDetailPageCap && exactApprovedCount === null;
  const degraded =
    isMalformedOrTrueDegradedFlag(detailDegradedProp) ||
    orgRatingDegraded ||
    approvedListingCountCapped;

  const safeDomain =
    typeof primaryDomainProp.value === 'string'
      ? normalizeBusinessDomain(sanitizeLoneSurrogates(primaryDomainProp.value))
      : null;

  const rawCountry =
    typeof countryCodeProp.value === 'string'
      ? sanitizeLoneSurrogates(countryCodeProp.value).trim().toUpperCase()
      : '';
  const safeCountryCode = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : 'VN';

  const isDomainVerified =
    typeof domainVerifiedAtProp.value === 'string' &&
    domainVerifiedAtProp.value.trim().length > 0 &&
    Number.isFinite(Date.parse(domainVerifiedAtProp.value.trim()));

  return {
    status: 'ok',
    card: {
      type: 'business',
      slug: canonicalSlug,
      name: sanitizeLoneSurrogates(businessNameProp.value),
      primaryDomain: safeDomain,
      primaryType:
        primaryTypeProp.value as BusinessTruthCardData['primaryType'],
      countryCode: safeCountryCode,
      isDomainVerified,
      approvedListingCount,
      approvedListingCountCapped,
      ratingValue5: hasValidRating ? validRatingValue : null,
      reviewCount: hasValidRating ? validReviewCount : 0,
    },
    ...(degraded ? { degraded: true } : {}),
    dataFreshness: resolveNewestFreshnessIso([
      safeExtractRecordsFreshness(business),
      safeExtractRecordsFreshness(listings, undefined, { chunked: true }),
    ]),
  };
}

function readSanitizedDataFreshness(record: Record<string, unknown>): string {
  try {
    const prop = tryReadOgOwnProp(record, 'dataFreshness');
    if (!prop.ok || !prop.present || typeof prop.value !== 'string') {
      return DATA_FRESHNESS_UNKNOWN;
    }
    return resolveNewestFreshnessIso([prop.value]);
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

function isMatchingOgCardRecord<T extends OgTruthCardData>(
  value: unknown,
  expectedType: T['type']
): value is T {
  if (!isSafeOgPlainRecord(value)) return false;
  const typeProp = tryReadOgOwnProp(value, 'type');
  return typeProp.ok && typeProp.present && typeProp.value === expectedType;
}

function unwrapTruthCardResolution<T extends OgTruthCardData>(
  res: unknown,
  expectedType: T['type']
): {
  readonly card: T | null;
  readonly degraded: boolean;
  readonly dataFreshness: string;
} {
  if (res === null || res === undefined) {
    return {
      card: null,
      degraded: false,
      dataFreshness: DATA_FRESHNESS_UNKNOWN,
    };
  }
  if (!isSafeOgPlainRecord(res)) {
    return {
      card: null,
      degraded: true,
      dataFreshness: DATA_FRESHNESS_UNKNOWN,
    };
  }
  const cardProp = tryReadOgOwnProp(res, 'card');
  if (!cardProp.ok) {
    return {
      card: null,
      degraded: true,
      dataFreshness: DATA_FRESHNESS_UNKNOWN,
    };
  }
  const dataFreshness = readSanitizedDataFreshness(res);
  if (cardProp.present) {
    const degradedProp = tryReadOgOwnProp(res, 'degraded');
    const degraded = isMalformedOrTrueDegradedFlag(degradedProp);
    if (cardProp.value === null || cardProp.value === undefined) {
      return { card: null, degraded, dataFreshness };
    }
    if (!isMatchingOgCardRecord<T>(cardProp.value, expectedType)) {
      return {
        card: null,
        degraded: true,
        dataFreshness: DATA_FRESHNESS_UNKNOWN,
      };
    }
    return {
      card: cardProp.value,
      degraded,
      dataFreshness,
    };
  }
  if (!isMatchingOgCardRecord<T>(res, expectedType)) {
    return {
      card: null,
      degraded: true,
      dataFreshness: DATA_FRESHNESS_UNKNOWN,
    };
  }
  const degradedProp = tryReadOgOwnProp(res, 'degraded');
  return {
    card: res,
    degraded: isMalformedOrTrueDegradedFlag(degradedProp),
    dataFreshness,
  };
}

function resolveOgResolverFn<T extends (...args: never[]) => unknown>(
  safeResolvers: Record<string, unknown>,
  key: string,
  fallback: T
): T | null {
  const prop = tryReadOgOwnProp(safeResolvers, key);
  if (!prop.ok) {
    return null;
  }
  if (!prop.present || prop.value === undefined) {
    return fallback;
  }
  return typeof prop.value === 'function' ? (prop.value as T) : null;
}

const DEFAULT_RESOLVERS: OgTruthCardResolvers = {
  resolveProduct: defaultResolveProductTruthCardWithStatus,
  resolveVersus: defaultResolveVersusTruthCardWithStatus,
  resolveDeals: defaultResolveDealsTruthCardWithStatus,
  resolveCombo: defaultResolveComboTruthCardWithStatus,
  resolveBusiness: defaultResolveBusinessTruthCard,
};

export async function OPTIONS() {
  const response = new NextResponse(
    null,
    buildNullProtoResponseInit(204, OG_PUBLIC_HEADERS)
  );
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

export async function handleOgTruthCardRequest(
  request: NextRequest | Request,
  resolvers: OgTruthCardResolvers = DEFAULT_RESOLVERS
): Promise<Response> {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const safeResolvers: Record<string, unknown> = isSafeOgPlainRecord(
      resolvers
    )
      ? resolvers
      : (DEFAULT_RESOLVERS as unknown as Record<string, unknown>);
    const customLimiterProp = tryReadOgOwnProp(safeResolvers, 'rateLimiter');
    const limiter =
      customLimiterProp.ok && safeIsRateLimiter(customLimiterProp.value)
        ? customLimiterProp.value
        : ogTruthCardRateLimiter;

    const headers = safeRequestHeaders(request);
    const searchParamsResult = safeGetSearchParams(request);
    if (searchParamsResult.kind === 'invalid_url') {
      return buildOgJsonErrorResponse(
        400,
        'Invalid request query',
        'INVALID_QUERY',
        null
      );
    }

    const clientKey = sanitizeLoneSurrogates(
      extractClientRateLimitKey(headers)
    );
    rateLimitCheck = limiter.check(clientKey);
    if (!rateLimitCheck.allowed) {
      return buildOgRateLimitResponse(rateLimitCheck);
    }

    let parsed: ParsedOgTruthCardQuery | null = null;
    try {
      if (!HAS_LONE_SURROGATE_RE.test(searchParamsResult.rawSearch)) {
        parsed = parseOgTruthCardQuery(
          searchParamsResult.params,
          searchParamsResult.rawSearch
        );
      }
    } catch {
      parsed = null;
    }
    if (!parsed) {
      return buildOgJsonErrorResponse(
        400,
        'Invalid or unsupported OG truth card query parameters.',
        'INVALID_QUERY',
        rateLimitCheck
      );
    }

    let cardData: OgTruthCardData | null = null;
    let cardCacheControl: string | undefined;
    let cardDataFreshness = DATA_FRESHNESS_UNKNOWN;
    if (parsed.type === 'product') {
      const resolveProduct = resolveOgResolverFn(
        safeResolvers,
        'resolveProduct',
        defaultResolveProductTruthCardWithStatus
      );
      if (!resolveProduct) {
        return buildOgJsonErrorResponse(
          500,
          'Failed to generate OG truth card.',
          undefined,
          rateLimitCheck
        );
      }
      const resolvedProduct = unwrapTruthCardResolution<ProductTruthCardData>(
        await resolveProduct(parsed.slug, parsed.variant, parsed.locale),
        'product'
      );
      cardData = resolvedProduct.card;
      cardDataFreshness = resolvedProduct.dataFreshness;
      if (resolvedProduct.degraded) {
        cardCacheControl = 'no-store';
      }
    } else if (parsed.type === 'versus') {
      const resolveVersus = resolveOgResolverFn(
        safeResolvers,
        'resolveVersus',
        defaultResolveVersusTruthCardWithStatus
      );
      if (!resolveVersus) {
        return buildOgJsonErrorResponse(
          500,
          'Failed to generate OG truth card.',
          undefined,
          rateLimitCheck
        );
      }
      const resolvedVersus = unwrapTruthCardResolution<VersusTruthCardData>(
        await resolveVersus(parsed.pair, parsed.locale),
        'versus'
      );
      cardData = resolvedVersus.card;
      cardDataFreshness = resolvedVersus.dataFreshness;
      if (resolvedVersus.degraded) {
        cardCacheControl = 'no-store';
      }
    } else if (parsed.type === 'combo') {
      const resolveCombo = resolveOgResolverFn(
        safeResolvers,
        'resolveCombo',
        defaultResolveComboTruthCardWithStatus
      );
      if (!resolveCombo) {
        return buildOgJsonErrorResponse(
          500,
          'Failed to generate OG truth card.',
          undefined,
          rateLimitCheck
        );
      }
      const resolvedCombo = unwrapTruthCardResolution<ComboTruthCardData>(
        await resolveCombo(parsed),
        'combo'
      );
      cardData = resolvedCombo.card;
      cardDataFreshness = resolvedCombo.dataFreshness;
      if (resolvedCombo.degraded) {
        cardCacheControl = 'no-store';
      }
    } else if (parsed.type === 'business') {
      const resolveBusiness = resolveOgResolverFn(
        safeResolvers,
        'resolveBusiness',
        defaultResolveBusinessTruthCard
      );
      if (!resolveBusiness) {
        return buildOgJsonErrorResponse(
          500,
          'Failed to generate OG truth card.',
          undefined,
          rateLimitCheck
        );
      }
      const businessRes: unknown = await resolveBusiness(
        parsed.slug,
        parsed.locale
      );
      if (businessRes === null || businessRes === undefined) {
        cardData = null;
      } else if (!isSafeOgPlainRecord(businessRes)) {
        cardData = null;
        cardCacheControl = 'no-store';
      } else {
        const statusProp = tryReadOgOwnProp(businessRes, 'status');
        if (!statusProp.ok) {
          cardData = null;
          cardCacheControl = 'no-store';
        } else if (statusProp.present && statusProp.value !== undefined) {
          if (statusProp.value === 'degraded') {
            return buildOgJsonErrorResponse(
              503,
              'Business directory is temporarily unavailable.',
              'SERVICE_UNAVAILABLE',
              rateLimitCheck
            );
          }
          if (statusProp.value === 'not_found') {
            cardData = null;
          } else if (statusProp.value === 'ok') {
            const cardProp = tryReadOgOwnProp(businessRes, 'card');
            const degradedProp = tryReadOgOwnProp(businessRes, 'degraded');
            if (
              !cardProp.ok ||
              !cardProp.present ||
              !isMatchingOgCardRecord<BusinessTruthCardData>(
                cardProp.value,
                'business'
              )
            ) {
              cardData = null;
              cardCacheControl = 'no-store';
            } else {
              cardData = cardProp.value;
              cardDataFreshness = readSanitizedDataFreshness(businessRes);
              if (isMalformedOrTrueDegradedFlag(degradedProp)) {
                cardCacheControl = 'no-store';
              }
            }
          } else {
            cardData = null;
            cardCacheControl = 'no-store';
          }
        } else if (
          isMatchingOgCardRecord<BusinessTruthCardData>(businessRes, 'business')
        ) {
          cardData = businessRes;
          cardDataFreshness = readSanitizedDataFreshness(businessRes);
          const degradedProp = tryReadOgOwnProp(businessRes, 'degraded');
          if (isMalformedOrTrueDegradedFlag(degradedProp)) {
            cardCacheControl = 'no-store';
          }
        } else {
          cardData = null;
          cardCacheControl = 'no-store';
        }
      }
    } else {
      const resolveDeals = resolveOgResolverFn(
        safeResolvers,
        'resolveDeals',
        defaultResolveDealsTruthCardWithStatus
      );
      if (!resolveDeals) {
        return buildOgJsonErrorResponse(
          500,
          'Failed to generate OG truth card.',
          undefined,
          rateLimitCheck
        );
      }
      const resolvedDeals = unwrapTruthCardResolution<DealsTruthCardData>(
        await resolveDeals(parsed.locale),
        'deals'
      );
      cardData = resolvedDeals.card;
      cardDataFreshness = resolvedDeals.dataFreshness;
      if (resolvedDeals.degraded || !cardData) {
        cardCacheControl = 'no-store';
      }
    }

    if (!cardData) {
      return NextResponse.json(
        buildNullProtoErrorBody('Catalog entity not found for OG truth card.'),
        buildNullProtoResponseInit(
          404,
          buildOgNotFoundHeaders(rateLimitCheck, cardCacheControl)
        )
      );
    }

    const successExtraHeaders = buildNullProtoHeaders({
      ...OG_PUBLIC_HEADERS,
      ...buildPublicPolicyRateLimitHeaders(
        rateLimitCheck.limit,
        OG_RATE_LIMIT_WINDOW_SECONDS
      ),
      ...(cardCacheControl === 'no-store'
        ? buildRateLimitHeaders(rateLimitCheck)
        : {}),
      'X-Content-Type-Options': 'nosniff',
      [DATA_FRESHNESS_HEADER]: cardDataFreshness,
    });

    return await renderOgTruthCardHttpResponse(cardData, {
      format: parsed.format,
      locale: parsed.locale,
      download: parsed.download,
      ...(cardCacheControl ? { cacheControl: cardCacheControl } : {}),
      extraHeaders: successExtraHeaders,
    });
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      return buildOgJsonErrorResponse(
        503,
        'OG truth card data is temporarily unavailable.',
        'SERVICE_UNAVAILABLE',
        rateLimitCheck
      );
    }
    return buildOgJsonErrorResponse(
      500,
      'Failed to generate OG truth card.',
      undefined,
      rateLimitCheck
    );
  }
}

export async function GET(request: NextRequest | Request): Promise<Response> {
  return handleOgTruthCardRequest(request, DEFAULT_RESOLVERS);
}
