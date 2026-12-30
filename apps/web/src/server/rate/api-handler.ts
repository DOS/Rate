import 'server-only';
import { NextResponse } from 'next/server';
import { reviewRiskScoreOrNull } from '@/lib/merchant-risk-tone';
import {
  resolveMerchantPricingRisk,
  type MerchantPricingRisk,
} from '@/lib/merchant-pricing-risk';
import {
  BANK_TYPE_CODES,
  getCategorySpecTemplate,
  plausibleMinPrice,
  plausibleOffers,
  specFieldApplies,
  type BankTypeCode,
} from '@repo/shared-data/rules';
import {
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  MAX_VALID_VND_PRICE,
  normalizeOfferOriginalPrice,
  resolveListingPriceCurrency,
  type MasterProductFilterParams,
} from '@/lib/rate-api';
import {
  freshMarketStats,
  isOfferCurrent,
  isOfferNonNew,
  type OfferAvailability,
} from '@/lib/product-market-stats';
import {
  BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  SCHOOL_PLACE_CATEGORY_SLUGS,
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  REVIEW_REPORT_REASONS,
  WAVE_E4_PLACE_CATEGORY_SLUGS,
  WAVE_E5_PLACE_CATEGORY_SLUGS,
  isPlaceCategorySlug,
  type CanonicalCategorySlug,
  type ReviewReportReason,
  type ReviewStarTier,
} from '@/lib/rate-domain-core';
import {
  getChainItemIdsBySector,
  getPlaceItemIdsByLocation,
  intersectItemIdFilters,
} from '@/lib/chain-branches';
import { getBankItemIdsByType, sanitizeBankType } from '@/lib/bank-directory';
import { sanitizeRelationCategorySlug } from '@/lib/item-relations';
import { sanitizePlaceAdminCode } from '@/lib/place-details';
import {
  encodeReviewCursor,
  isReviewCursorInBounds,
  parseReviewCursor,
  type ReviewKeysetCursor,
} from '@/lib/review-cursor';
import {
  isPlainRecord,
  safeIsArray,
  setOwnProperty,
} from '@/lib/client-guards';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';

export {
  REVIEW_REPORT_REASONS,
  encodeReviewCursor,
  parseReviewCursor,
  type ReviewKeysetCursor,
  type ReviewReportReason,
};

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'tolocalestring',
  'isprototypeof',
  'propertyisenumerable',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function stripLoneSurrogates(value: string): string {
  return HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
}

function normalizeFiniteNumber(value: number): number {
  return value === 0 ? 0 : value;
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
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function hasOwnArrayItems(raw: unknown): boolean {
  let found = false;
  forEachOwnArrayItem(raw, () => {
    found = true;
    return false;
  });
  return found;
}

function ownProp(obj: unknown, key: string): unknown {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(key)
  ) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return undefined;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      const desc = Object.getOwnPropertyDescriptor(cur, methodName);
      if (desc) {
        if ('value' in desc && typeof desc.value === 'function') {
          // DOS/Rate#2986: read through the receiver so Proxy-wrapped native
          // objects (such as Next.js `Headers` / `Request`) keep their target
          // binding from the Proxy `get` trap instead of throwing ERR_INVALID_THIS.
          const fn = (obj as Record<string, unknown>)[methodName];
          return typeof fn === 'function' ? (fn.bind(obj) as T) : null;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur);
    }
  } catch {
    return null;
  }
  return null;
}

function resolveObjectProp(obj: unknown, propName: string): unknown {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(propName)
  ) {
    return undefined;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      const desc = Object.getOwnPropertyDescriptor(cur, propName);
      if (desc) {
        if ('value' in desc) {
          return desc.value;
        }
        if (typeof desc.get === 'function') {
          // DOS/Rate#2972: Next.js hands route handlers a Proxy-wrapped request. Calling the
          // prototype getter with the Proxy as `this` trips the native brand check, so read the
          // accessor through the receiver (the Proxy's `get` trap binds it correctly).
          return Reflect.get(obj, propName, obj);
        }
        return undefined;
      }
      cur = Object.getPrototypeOf(cur);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function copyOwnPlainProps(
  obj: Record<string, unknown>,
  skipKeys?: ReadonlySet<string>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key) || skipKeys?.has(key)) {
      continue;
    }
    const cleanKey = stripLoneSurrogates(key);
    if (!cleanKey || isUnsafeObjectKey(cleanKey) || skipKeys?.has(cleanKey)) {
      continue;
    }
    if (cleanKey !== key && hasSafeOwnProp(obj, cleanKey)) {
      continue;
    }
    setOwnProperty(out, cleanKey, ownProp(obj, key));
  }
  return out;
}

const PUBLIC_MERCHANT_OMIT_KEYS = new Set([
  'review_risk_score',
  'dosafe_risk_score',
  'dosafe_risk_known',
  'pricing_risk_score',
  'pricing_risk',
]);

function hasSafeOwnProp(obj: Record<string, unknown>, key: string): boolean {
  try {
    return Object.hasOwn(obj, key);
  } catch {
    return false;
  }
}

/**
 * A merchant as public payloads carry it: `review_risk_score` is null when
 * the store has no analysed review, so no client reads a platform baseline
 * as a measurement (DOS/Rate#1258).
 */
export function withPublicReviewRisk<
  T extends {
    review_risk_score?: number | string | null;
    review_risk_breakdown?: { total_reviews?: unknown } | null;
    dosafe_risk_score?: number | null;
    dosafe_risk_known?: boolean;
    pricing_risk_score?: number | null;
    pricing_risk?: MerchantPricingRisk | null;
  },
>(
  merchant: T
): Omit<T, 'review_risk_score' | 'dosafe_risk_score' | 'dosafe_risk_known'> & {
  review_risk_score: number | null;
  dosafe_risk_score: T['dosafe_risk_score'] | null;
  pricing_risk_score?: number | null;
  pricing_risk?: MerchantPricingRisk | null;
} {
  if (!isPlainRecord(merchant)) {
    return {
      review_risk_score: null,
      dosafe_risk_score: null,
    } as Omit<
      T,
      'review_risk_score' | 'dosafe_risk_score' | 'dosafe_risk_known'
    > & {
      review_risk_score: number | null;
      dosafe_risk_score: T['dosafe_risk_score'] | null;
      pricing_risk_score?: number | null;
      pricing_risk?: MerchantPricingRisk | null;
    };
  }
  // A seller with no known DOSafe score answers null, never the column's default 0,
  // the lowest risk (DOS/Rate#1465, #4817). The flag itself stays internal.
  const rest = copyOwnPlainProps(merchant, PUBLIC_MERCHANT_OMIT_KEYS);
  const dosafeKnown = ownProp(merchant, 'dosafe_risk_known');
  const rawDosafeScore = ownProp(merchant, 'dosafe_risk_score');
  const rawReviewRiskScore = ownProp(merchant, 'review_risk_score');
  const rawBreakdown = ownProp(merchant, 'review_risk_breakdown');
  const safeBreakdown = isPlainRecord(rawBreakdown)
    ? { total_reviews: ownProp(rawBreakdown, 'total_reviews') }
    : null;
  const safeReviewRiskScore =
    typeof rawReviewRiskScore === 'number' ||
    typeof rawReviewRiskScore === 'string'
      ? rawReviewRiskScore
      : null;

  const normalizedReviewRisk = reviewRiskScoreOrNull({
    review_risk_score: safeReviewRiskScore,
    review_risk_breakdown: safeBreakdown,
  });
  const finalReviewRisk =
    typeof normalizedReviewRisk === 'number' &&
    Number.isFinite(normalizedReviewRisk)
      ? normalizeFiniteNumber(normalizedReviewRisk)
      : null;
  let finalDosafeScore: unknown;
  if (dosafeKnown === false) {
    finalDosafeScore = null;
  } else if (typeof rawDosafeScore === 'number') {
    finalDosafeScore = Number.isFinite(rawDosafeScore)
      ? normalizeFiniteNumber(rawDosafeScore)
      : null;
  } else {
    finalDosafeScore = rawDosafeScore;
  }

  const resolvedPricingRisk = resolveMerchantPricingRisk(merchant);
  // Strip any legacy `dosafe_risk_score` key from public `review_risk_breakdown`
  // after pricing risk extraction so public payloads never emit Rate's pricing
  // score under a DOSafe field name (DOS/Rate#4817).
  if (
    isPlainRecord(rawBreakdown) &&
    hasSafeOwnProp(rawBreakdown, 'dosafe_risk_score')
  ) {
    setOwnProperty(
      rest,
      'review_risk_breakdown',
      copyOwnPlainProps(rawBreakdown, new Set(['dosafe_risk_score']))
    );
  }
  setOwnProperty(rest, 'review_risk_score', finalReviewRisk);
  setOwnProperty(rest, 'dosafe_risk_score', finalDosafeScore);
  if (
    resolvedPricingRisk !== null ||
    hasSafeOwnProp(merchant, 'pricing_risk_score') ||
    hasSafeOwnProp(merchant, 'pricing_risk')
  ) {
    setOwnProperty(
      rest,
      'pricing_risk_score',
      resolvedPricingRisk ? resolvedPricingRisk.score : null
    );
    setOwnProperty(rest, 'pricing_risk', resolvedPricingRisk);
  }
  return rest as Omit<
    T,
    'review_risk_score' | 'dosafe_risk_score' | 'dosafe_risk_known'
  > & {
    review_risk_score: number | null;
    dosafe_risk_score: T['dosafe_risk_score'] | null;
    pricing_risk_score?: number | null;
    pricing_risk?: MerchantPricingRisk | null;
  };
}

/**
 * An offer as public payloads carry it: its seller's review risk follows
 * `withPublicReviewRisk` (null without an analysed review), as every merchant
 * surface answers for the same seller (DOS/Rate#1376). An offer with no
 * seller is returned as it is.
 */
export function withPublicOfferReviewRisk<
  T extends {
    merchant?: {
      review_risk_score?: number | string | null;
      review_risk_breakdown?: { total_reviews?: unknown } | null;
    } | null;
  },
>(offer: T): T {
  if (!isPlainRecord(offer)) {
    return offer;
  }
  const rawMerchant = ownProp(offer, 'merchant');
  if (!isPlainRecord(rawMerchant)) {
    return offer;
  }
  const safeOffer = copyOwnPlainProps(offer, new Set(['merchant']));
  setOwnProperty(
    safeOffer,
    'merchant',
    withPublicReviewRisk(rawMerchant as NonNullable<T['merchant']>)
  );
  return safeOffer as T;
}

export function buildPublicPolicyRateLimitHeaders(
  limit: number,
  windowSeconds = 60
): Record<string, string> {
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.min(100_000, Math.trunc(limit))
      : 60;
  const safeWindow =
    typeof windowSeconds === 'number' &&
    Number.isFinite(windowSeconds) &&
    windowSeconds >= 1
      ? Math.min(86_400, Math.trunc(windowSeconds))
      : 60;
  return {
    'RateLimit-Limit': String(safeLimit),
    'RateLimit-Remaining': String(safeLimit),
    'RateLimit-Reset': String(safeWindow),
    'RateLimit-Policy': `${safeLimit};w=${safeWindow}`,
  };
}

export const PUBLIC_API_RATE_LIMIT_HEADERS: Record<string, string> =
  buildPublicPolicyRateLimitHeaders(120, 60);

/** `Access-Control-Expose-Headers` value for public JSON API responses. */
export const PUBLIC_API_BASE_EXPOSE_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness';

export const PUBLIC_API_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Extension-Version',
  'Access-Control-Expose-Headers': PUBLIC_API_BASE_EXPOSE_HEADERS,
  ...PUBLIC_API_RATE_LIMIT_HEADERS,
};

/**
 * `Access-Control-Expose-Headers` value for Markdown-emitting responses,
 * preserving the base public API headers plus Markdown metadata headers.
 */
export const PUBLIC_API_MARKDOWN_EXPOSE_HEADERS = `${PUBLIC_API_BASE_EXPOSE_HEADERS}, Content-Signal, X-Markdown-Tokens`;

const DB_INTERNAL_ERROR_REGEX =
  /PGRST\d+|relation\s+"[^"]+"|column\s+"[^"]+"|permission denied|syntax error at|duplicate key value|violates foreign key|violates check constraint|schema\s+"rate"|rate-api:\s*failed to/i;

/**
 * An error whose message is written for API clients (a validation message). Only
 * these reach a response body; any other error answers with the route's fixed
 * message (DOS/Rate#1310).
 */
export class PublicApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicApiError';
  }
}

/**
 * Audit T9: Prevent leaking internal PostgreSQL / PostgREST / Supabase schema or query errors
 * to public API consumers. Allow-list: only a `PublicApiError` message passes, and even
 * then not one that looks internal or is too long (DOS/Rate#1310).
 */
export function sanitizePublicApiError(
  err: unknown,
  fallbackMessage = 'Internal server error'
): string {
  const safeFallback =
    typeof fallbackMessage === 'string'
      ? stripLoneSurrogates(fallbackMessage)
      : 'Internal server error';
  let isPublicError = false;
  try {
    isPublicError = err instanceof PublicApiError;
  } catch {
    return safeFallback;
  }
  if (!isPublicError) {
    return safeFallback;
  }
  const rawMessage = resolveObjectProp(err, 'message');
  if (typeof rawMessage !== 'string') {
    return safeFallback;
  }
  const msg = stripLoneSurrogates(rawMessage)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!msg || msg.length > 240 || DB_INTERNAL_ERROR_REGEX.test(msg)) {
    return safeFallback;
  }
  return msg;
}

function copySafeHeaderEntries(
  source: unknown,
  target: Record<string, string>,
  onCacheControl: (key: string, value: string) => void
): void {
  if (!isPlainRecord(source)) return;
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key) || !HTTP_HEADER_NAME_RE.test(key)) continue;
    const value = ownProp(source, key);
    if (typeof value !== 'string') continue;
    const cleanValue = stripLoneSurrogates(value).replace(/\p{Cc}+/gu, '');
    if (key.toLowerCase() === 'cache-control') {
      onCacheControl(key, cleanValue);
      continue;
    }
    setOwnProperty(target, key, cleanValue);
  }
}

/**
 * Ensures error responses default to `Cache-Control: no-store` while preserving
 * any caller-supplied `Cache-Control` header (case-insensitively) without
 * duplicating keys.
 */
function withDefaultNoStoreHeader(
  headers?: Record<string, string>,
  baseHeaders?: Record<string, string>
): Record<string, string> {
  const merged: Record<string, string> = {};
  let cacheControlKey: string | null = null;
  let cacheControlValue: string | null = null;
  const recordCacheControl = (key: string, value: string) => {
    if (value.trim() === '') return;
    if (cacheControlKey && cacheControlKey !== key) {
      delete merged[cacheControlKey];
    }
    cacheControlKey = key;
    cacheControlValue = value;
    setOwnProperty(merged, key, value);
  };
  copySafeHeaderEntries(baseHeaders, merged, recordCacheControl);
  copySafeHeaderEntries(headers, merged, recordCacheControl);
  if (!cacheControlValue) {
    setOwnProperty(merged, 'Cache-Control', 'no-store');
  }
  return merged;
}

function toSafeHeaderTuples(
  headers: Record<string, string>
): [string, string][] {
  const tuples: [string, string][] = [];
  for (const key of Object.keys(headers)) {
    const value = ownProp(headers, key);
    if (typeof value === 'string') {
      tuples.push([key, value]);
    }
  }
  return tuples;
}

export function jsonApiError(
  status: number,
  fallbackMessage: string,
  err?: unknown,
  extraHeaders?: Record<string, string>,
  code?: string
) {
  const safeStatus =
    typeof status === 'number' &&
    Number.isSafeInteger(status) &&
    status >= 200 &&
    status <= 599
      ? status
      : 500;
  const cleanedFallback =
    typeof fallbackMessage === 'string'
      ? stripLoneSurrogates(fallbackMessage)
      : '';
  const safeFallback =
    cleanedFallback.trim() !== '' ? cleanedFallback : 'Internal server error';
  // A 5xx always answers with the fixed message: its cause is never the client's.
  const safeError =
    err && safeStatus < 500
      ? sanitizePublicApiError(err, safeFallback)
      : safeFallback;
  const cleanedCode =
    typeof code === 'string' ? stripLoneSurrogates(code).trim() : '';
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  setOwnProperty(body, 'error', safeError);
  if (cleanedCode !== '') {
    setOwnProperty(body, 'code', cleanedCode);
  }
  return NextResponse.json(body, {
    status: safeStatus,
    headers: toSafeHeaderTuples(
      withDefaultNoStoreHeader(extraHeaders, PUBLIC_API_CORS_HEADERS)
    ),
  });
}

/**
 * The spec filters of `GET /api/v1/rate/products` that the category's spec
 * template does not have, by their documented query names (DOS/Rate#1184).
 * The body carries the category's spec view, so such a filter would match
 * stored values the body no longer shows (`has5g` on a watch, `ramGb` on
 * earbuds); the route answers 400 for them instead, and on `all` keeps
 * only products whose category has every requested filter.
 */
export function specFiltersOutsideCategory(
  categorySlug: string,
  filters: MasterProductFilterParams
): string[] {
  const safeCategorySlug = typeof categorySlug === 'string' ? categorySlug : '';
  const safeFilters = isPlainRecord(filters) ? filters : null;
  const ramGb = safeFilters ? ownProp(safeFilters, 'ramGb') : undefined;
  const storageGb = safeFilters ? ownProp(safeFilters, 'storageGb') : undefined;
  const has5g = safeFilters ? ownProp(safeFilters, 'has5g') : undefined;
  const maxScreenSizeInch = safeFilters
    ? ownProp(safeFilters, 'maxScreenSizeInch')
    : undefined;
  const minRefreshRateHz = safeFilters
    ? ownProp(safeFilters, 'minRefreshRateHz')
    : undefined;
  const hasNfc = safeFilters ? ownProp(safeFilters, 'hasNfc') : undefined;
  const minBatteryMah = safeFilters
    ? ownProp(safeFilters, 'minBatteryMah')
    : undefined;
  const minFastChargingW = safeFilters
    ? ownProp(safeFilters, 'minFastChargingW')
    : undefined;

  const template = getCategorySpecTemplate(safeCategorySlug);
  const used: [boolean, boolean, string][] = [
    [hasOwnArrayItems(ramGb), template.ram, 'ramGb'],
    [hasOwnArrayItems(storageGb), template.storage, 'storageGb'],
    [has5g === true, template.has5g, 'has5g'],
    [
      typeof maxScreenSizeInch === 'number' &&
        Number.isFinite(maxScreenSizeInch),
      template.screen,
      'compactScreen',
    ],
    [
      typeof minRefreshRateHz === 'number' && Number.isFinite(minRefreshRateHz),
      specFieldApplies(template, 'display', 'refresh_rate_hz'),
      'minRefreshHz',
    ],
    [
      hasNfc === true,
      specFieldApplies(template, 'connectivity', 'nfc'),
      'hasNfc',
    ],
    [
      typeof minBatteryMah === 'number' && Number.isFinite(minBatteryMah),
      specFieldApplies(template, 'battery', 'capacity_mah'),
      'minBatteryMah',
    ],
    [
      typeof minFastChargingW === 'number' && Number.isFinite(minFastChargingW),
      specFieldApplies(template, 'battery', 'fast_charging_w'),
      'minFastChargeW',
    ],
  ];
  return used
    .filter(([requested, applies]) => requested && !applies)
    .map(([, , name]) => name);
}

/** Whether some category lacks one of the requested spec filters. */
export function hasCategoryScopedSpecFilter(
  filters: MasterProductFilterParams
): boolean {
  for (const slug of VALID_PRODUCT_CATEGORY_SLUGS) {
    if (slug === 'all') continue;
    if (specFiltersOutsideCategory(slug, filters).length > 0) return true;
  }
  return false;
}

const SINGLE_WS_OR_CTRL_CHAR_RE = /[\s\p{Cc}]/u;

export function trimEdgeControlAndWhitespace(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const wellFormed = stripLoneSurrogates(raw);
  let start = 0;
  let end = wellFormed.length;
  while (start < end && SINGLE_WS_OR_CTRL_CHAR_RE.test(wellFormed[start]!)) {
    start += 1;
  }
  while (end > start && SINGLE_WS_OR_CTRL_CHAR_RE.test(wellFormed[end - 1]!)) {
    end -= 1;
  }
  return start === 0 && end === wellFormed.length
    ? wellFormed
    : wellFormed.slice(start, end);
}

export function parseFiniteDecimalInput(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeFiniteNumber(raw) : Number.NaN;
  }
  if (typeof raw === 'string') {
    const cleaned = trimEdgeControlAndWhitespace(raw);
    if (
      !cleaned ||
      cleaned.length > 32 ||
      SINGLE_WS_OR_CTRL_CHAR_RE.test(cleaned) ||
      /^[+-]?0[xbo]/i.test(cleaned)
    ) {
      return Number.NaN;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? normalizeFiniteNumber(parsed) : Number.NaN;
  }
  return Number.NaN;
}

export function parseBoundedIntParam(
  raw: string | null | undefined,
  defaultValue: number,
  min: number,
  max: number
): number {
  const safeDefault = Number.isFinite(defaultValue)
    ? normalizeFiniteNumber(Math.trunc(defaultValue))
    : 0;
  const safeMin = Number.isFinite(min)
    ? normalizeFiniteNumber(Math.trunc(min))
    : 0;
  const safeMax =
    Number.isFinite(max) && max >= safeMin
      ? normalizeFiniteNumber(Math.trunc(max))
      : safeMin;
  if (typeof raw !== 'string') return safeDefault;
  const parsed = parseFiniteDecimalInput(raw);
  if (!Number.isSafeInteger(parsed)) {
    return safeDefault;
  }
  return normalizeFiniteNumber(Math.min(Math.max(parsed, safeMin), safeMax));
}

export function parseBoundedNumberParam(
  raw: string | null | undefined,
  min: number,
  max: number
): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const safeMin = Number.isFinite(min) ? normalizeFiniteNumber(min) : 0;
  const safeMax =
    Number.isFinite(max) && max >= safeMin
      ? normalizeFiniteNumber(max)
      : safeMin;
  const parsed = parseFiniteDecimalInput(raw);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }
  if (parsed < safeMin || parsed > safeMax) {
    return normalizeFiniteNumber(Math.min(Math.max(parsed, safeMin), safeMax));
  }
  return normalizeFiniteNumber(parsed);
}

export function parseBoundedStringParam(
  raw: string | null | undefined,
  maxLength: number
): string | null {
  if (typeof raw !== 'string') return null;
  const safeMaxLength =
    Number.isFinite(maxLength) && maxLength >= 1 ? Math.floor(maxLength) : 256;
  const cleaned = stripLoneSurrogates(raw)
    .replace(/\p{Cc}+/gu, ' ')
    .trim();
  if (!cleaned) return null;
  const sliced =
    cleaned.length > safeMaxLength
      ? stripLoneSurrogates(cleaned.slice(0, safeMaxLength)).trim()
      : cleaned;
  return sliced || null;
}

/**
 * Parses an optional listing price query parameter (`?price=` or `?originalPrice=`),
 * returning a positive VND integer by default, or up to 2 decimal places when `currency === 'PCT'`,
 * capped at `maxVnd` (default 500,000,000) or `null` if invalid/missing.
 */
export function parseOptionalVndPriceParam(
  raw: string | null | undefined,
  maxVnd = 500_000_000,
  currency?: string | null
): number | null {
  if (typeof raw !== 'string') return null;
  const n = parseFiniteDecimalInput(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  const normalizedCurrency = normalizePriceCurrency(currency);
  const sanitized = sanitizeCurrencyPriceValue(n, normalizedCurrency);
  if (sanitized <= 0) return null;
  const safeMaxVnd =
    typeof maxVnd === 'number' && Number.isFinite(maxVnd) && maxVnd > 0
      ? Math.round(maxVnd)
      : 500_000_000;
  return Math.min(sanitized, safeMaxVnd);
}

/**
 * Parses a comma-separated list of positive integers (e.g. `?ramGb=8,12` or `?storageGb=128,256`),
 * bounding raw length, filtering out non-integers, `<= 0`, or `> maxValue`, deduplicating,
 * and capping the list at `maxItems` (default 12).
 */
export function parseBoundedPositiveIntArrayParam(
  raw: string | null | undefined,
  maxValue: number,
  maxItems = 12
): number[] | undefined {
  const boundedRaw = parseBoundedStringParam(raw, 240);
  if (!boundedRaw) return undefined;
  const safeMaxValue =
    typeof maxValue === 'number' && Number.isFinite(maxValue) && maxValue > 0
      ? Math.floor(maxValue)
      : 0;
  if (safeMaxValue <= 0) return undefined;
  const safeMaxItems =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 1
      ? Math.min(100, Math.floor(maxItems))
      : 12;
  const result: number[] = [];
  const seen = new Set<number>();
  for (const part of boundedRaw.split(',')) {
    const n = parseFiniteDecimalInput(part);
    if (!Number.isSafeInteger(n) || n <= 0 || n > safeMaxValue || seen.has(n)) {
      continue;
    }
    seen.add(n);
    result.push(n);
    if (result.length >= safeMaxItems) break;
  }
  return result.length > 0 ? result : undefined;
}

/**
 * Resolves bounded `currentMinPrice` and `currentMaxPrice` (`(0, maxVnd]`, `currentMaxPrice >= currentMinPrice`)
 * for Watchlist API responses and Target Price Alert evaluations, falling back to `bestOfferPrice`
 * when `master.min_price` is missing, non-positive, or exceeds `maxVnd` (1B VND).
 */
export function resolveWatchlistMasterPriceBounds(
  master: { min_price?: unknown; max_price?: unknown } | null | undefined,
  bestOfferPrice?: number | null,
  maxVnd = 1_000_000_000,
  offers?: readonly WatchlistCandidateOffer[]
): { currentMinPrice: number; currentMaxPrice: number } {
  const safeMaxVnd =
    typeof maxVnd === 'number' && Number.isFinite(maxVnd) && maxVnd > 0
      ? Math.round(maxVnd)
      : 1_000_000_000;
  const safeMaster = isPlainRecord(master) ? master : null;
  const rawMin = safeMaster
    ? parseFiniteDecimalInput(ownProp(safeMaster, 'min_price'))
    : Number.NaN;
  const rawMax = safeMaster
    ? parseFiniteDecimalInput(ownProp(safeMaster, 'max_price'))
    : Number.NaN;
  const storedMin =
    Number.isFinite(rawMin) && rawMin > 0 && rawMin <= safeMaxVnd ? rawMin : 0;
  const storedMax =
    Number.isFinite(rawMax) && rawMax > 0 && rawMax <= safeMaxVnd ? rawMax : 0;
  const effectiveStats =
    offers && offers.length > 0
      ? freshMarketStats(
          { minPrice: storedMin, maxPrice: storedMax, sellerCount: 0 },
          offers as unknown as Parameters<typeof freshMarketStats>[1]
        )
      : { minPrice: storedMin, maxPrice: storedMax };
  const safeBestOffer =
    typeof bestOfferPrice === 'number' &&
    Number.isFinite(bestOfferPrice) &&
    bestOfferPrice > 0 &&
    bestOfferPrice <= safeMaxVnd
      ? bestOfferPrice
      : 0;
  const currentMinPrice =
    effectiveStats.minPrice > 0 && effectiveStats.minPrice <= safeMaxVnd
      ? effectiveStats.minPrice
      : safeBestOffer;
  const currentMaxPrice =
    currentMinPrice > 0 &&
    effectiveStats.maxPrice >= currentMinPrice &&
    effectiveStats.maxPrice <= safeMaxVnd
      ? effectiveStats.maxPrice
      : currentMinPrice;
  return { currentMinPrice, currentMaxPrice };
}

export interface WatchlistBestOffer {
  id: string;
  title: string;
  price: number;
  original_price: number;
  url: string;
  platform: string;
  merchant_name: string;
  is_official_mall: boolean;
}

export interface WatchlistCandidateOffer {
  id?: unknown;
  title?: unknown;
  price_current: number;
  price_original?: unknown;
  stock?: unknown;
  availability?: OfferAvailability | null;
  url?: unknown;
  platform?: unknown;
  merchant?: {
    name?: unknown;
    platform?: unknown;
    is_official?: unknown;
  } | null;
}

function sanitizeCandidateOfferSnapshot(raw: unknown): {
  price_current: number;
  availability?: OfferAvailability | null;
  platform?: string | null;
  observed_at?: string | null;
  source: Record<string, unknown>;
} | null {
  if (!isPlainRecord(raw)) return null;
  const rawPrice = ownProp(raw, 'price_current');
  const rawAvailability = ownProp(raw, 'availability');
  const rawPlatform = ownProp(raw, 'platform');
  const rawObservedAt = ownProp(raw, 'observed_at');
  return {
    price_current: rawPrice as number,
    availability:
      rawAvailability === 'in_stock' ||
      rawAvailability === 'out_of_stock' ||
      rawAvailability === 'discontinued'
        ? rawAvailability
        : null,
    platform: typeof rawPlatform === 'string' ? rawPlatform : null,
    observed_at: typeof rawObservedAt === 'string' ? rawObservedAt : null,
    source: raw,
  };
}

// The stored min_price can be a bait-price listing; target checks use the
// lowest plausible offer instead (DOS/Rate#797, #1699).
export function withPlausibleMinPrice<T extends { min_price?: unknown }>(
  master: T,
  offers: readonly {
    price_current: number;
    availability?: OfferAvailability | null;
  }[]
): T {
  const safeMaster = isPlainRecord(master) ? master : null;
  const rawMin = safeMaster
    ? parseFiniteDecimalInput(ownProp(safeMaster, 'min_price'))
    : 0;
  const safeOffers: {
    price_current: number;
    availability?: OfferAvailability | null;
  }[] = [];
  let sawNonNew = false;
  forEachOwnArrayItem(offers, (entry) => {
    const snap = sanitizeCandidateOfferSnapshot(entry);
    if (!snap) return;
    if (isOfferNonNew(snap.source)) {
      sawNonNew = true;
      return;
    }
    if (isOfferCurrent(snap)) {
      safeOffers.push({
        price_current: snap.price_current,
        availability: snap.availability,
      });
    }
  });
  const copiedMaster = safeMaster
    ? copyOwnPlainProps(safeMaster, new Set(['min_price']))
    : {};
  const computedMin = plausibleMinPrice(
    !sawNonNew && Number.isFinite(rawMin) && rawMin > 0 ? rawMin : 0,
    safeOffers
  );
  setOwnProperty(
    copiedMaster,
    'min_price',
    typeof computedMin === 'number' && Number.isFinite(computedMin)
      ? normalizeFiniteNumber(computedMin)
      : 0
  );
  return copiedMaster as T;
}

interface SanitizedCandidateOffer {
  id: unknown;
  title: unknown;
  price_current: number;
  price_original: unknown;
  availability: OfferAvailability | null;
  url: unknown;
  platform: unknown;
  observed_at: string | null;
  merchant: {
    name: unknown;
    platform: unknown;
    is_official: unknown;
  } | null;
}

function getPlausibleInStockOffers(
  offers: readonly WatchlistCandidateOffer[]
): SanitizedCandidateOffer[] {
  // A sold-out or discontinued listing is never the best offer. stock is no
  // signal: the crawlers report 0 when they read no count (DOS/Rate#1171).
  const safeOffers: SanitizedCandidateOffer[] = [];
  forEachOwnArrayItem(offers, (entry) => {
    const snap = sanitizeCandidateOfferSnapshot(entry);
    if (!snap || !isOfferCurrent(snap) || isOfferNonNew(snap.source)) return;
    const rawMerchant = ownProp(snap.source, 'merchant');
    const safeMerchant = isPlainRecord(rawMerchant)
      ? {
          name: ownProp(rawMerchant, 'name'),
          platform: ownProp(rawMerchant, 'platform'),
          is_official: ownProp(rawMerchant, 'is_official'),
        }
      : null;
    safeOffers.push({
      id: ownProp(snap.source, 'id'),
      title: ownProp(snap.source, 'title'),
      price_current: snap.price_current,
      price_original: ownProp(snap.source, 'price_original'),
      availability: snap.availability ?? null,
      url: ownProp(snap.source, 'url'),
      platform: ownProp(snap.source, 'platform'),
      observed_at: snap.observed_at ?? null,
      merchant: safeMerchant,
    });
  });
  // A bait-price listing is never the best offer (DOS/Rate#797).
  return plausibleOffers(safeOffers).filter((o) => {
    const price = parseFiniteDecimalInput(o.price_current);
    return Number.isFinite(price) && price > 0 && price <= MAX_VALID_VND_PRICE;
  });
}

export function countPlausibleInStockOffers(
  offers: readonly WatchlistCandidateOffer[]
): number {
  return getPlausibleInStockOffers(offers).length;
}

export function selectBestOfferFromListings(
  offers: readonly WatchlistCandidateOffer[]
): { bestOffer: WatchlistBestOffer | null; offerPlatforms: string[] } {
  const valid = getPlausibleInStockOffers(offers);
  const normalizeOfferPlatform = (o: SanitizedCandidateOffer): string => {
    const merchantPlatform =
      typeof o.merchant?.platform === 'string' ? o.merchant.platform : '';
    const offerPlatform = typeof o.platform === 'string' ? o.platform : '';
    const raw = merchantPlatform || offerPlatform || 'shopee';
    return (
      stripLoneSurrogates(raw)
        .replace(/\p{Cc}+/gu, '')
        .trim()
        .toLowerCase()
        .slice(0, 32) || 'shopee'
    );
  };
  const platforms = Array.from(new Set(valid.map(normalizeOfferPlatform)));
  if (valid.length === 0) {
    return { bestOffer: null, offerPlatforms: platforms };
  }

  const sorted = [...valid].sort((a, b) => {
    const diff =
      parseFiniteDecimalInput(a.price_current) -
      parseFiniteDecimalInput(b.price_current);
    if (diff !== 0) return diff;
    const mallA = a.merchant?.is_official === true ? 1 : 0;
    const mallB = b.merchant?.is_official === true ? 1 : 0;
    return mallB - mallA;
  });

  const best = sorted[0]!;
  const bestPrice = parseFiniteDecimalInput(best.price_current);
  const rawOrig = parseFiniteDecimalInput(best.price_original);
  const validOrig = normalizeOfferOriginalPrice(
    bestPrice,
    Number.isFinite(rawOrig) ? rawOrig : 0
  );
  const cleanTitle = stripLoneSurrogates(
    typeof best.title === 'string' ? best.title : ''
  )
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, 320);
  const rawMerchantName =
    typeof best.merchant?.name === 'string' && best.merchant.name.length > 0
      ? best.merchant.name
      : 'Official Store';
  const cleanMerchantName = stripLoneSurrogates(rawMerchantName)
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, 120);
  const rawBestUrl =
    typeof best.url === 'string'
      ? stripLoneSurrogates(best.url)
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .slice(0, 2048)
      : '';
  const safeBestUrl = isSafeHttpOfferUrl(rawBestUrl, 2048) ? rawBestUrl : '';
  const safeId =
    typeof best.id === 'string' ||
    (typeof best.id === 'number' && Number.isFinite(best.id))
      ? stripLoneSurrogates(String(best.id))
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .slice(0, 128)
      : '';
  return {
    bestOffer: {
      id: safeId,
      title: cleanTitle,
      price: bestPrice,
      original_price: validOrig ?? bestPrice,
      url: safeBestUrl,
      platform: normalizeOfferPlatform(best),
      merchant_name: cleanMerchantName || 'Official Store',
      is_official_mall: Boolean(best.merchant?.is_official),
    },
    offerPlatforms: platforms,
  };
}

function isSafeHttpOfferUrl(rawUrl: string, maxLength = 1024): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > maxLength ||
    /\s/.test(trimmed) ||
    /\p{Cc}/u.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed)
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      !host.includes('.') ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..') ||
      host.startsWith('[') ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^\d+(?:\.\d+){3}$/.test(host)
    ) {
      return false;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isSafeCrowdIngestHttpUrl(rawUrl: string): boolean {
  return isSafeHttpOfferUrl(rawUrl, 1024);
}

export function resolveInspectObservedPrices(input: {
  queryPrice?: number | null;
  queryOriginalPrice?: number | null;
  matchedOfferPriceCurrent?: unknown;
  matchedOfferPriceOriginal?: unknown;
  masterMinPrice?: unknown;
  currency?: string | null;
  categorySlug?: string | null;
  maxVnd?: number;
}): { observedPrice: number; observedOriginalPrice: number } {
  if (!isPlainRecord(input)) {
    return { observedPrice: 0, observedOriginalPrice: 0 };
  }
  const rawMaxVnd = ownProp(input, 'maxVnd');
  const safeMaxVnd =
    typeof rawMaxVnd === 'number' && Number.isFinite(rawMaxVnd) && rawMaxVnd > 0
      ? Math.round(rawMaxVnd)
      : MAX_VALID_VND_PRICE;
  const rawCategorySlug = ownProp(input, 'categorySlug');
  const rawCurrency = ownProp(input, 'currency');
  const resolvedCurrency = resolveListingPriceCurrency({
    categorySlug: typeof rawCategorySlug === 'string' ? rawCategorySlug : null,
    currency: typeof rawCurrency === 'string' ? rawCurrency : null,
  });
  const toPositiveBoundedPrice = (val: unknown): number => {
    const n = parseFiniteDecimalInput(val);
    if (!Number.isFinite(n) || n <= 0 || n > safeMaxVnd) return 0;
    return sanitizeCurrencyPriceValue(n, resolvedCurrency);
  };

  const queryPrice = ownProp(input, 'queryPrice');
  const queryOriginalPrice = ownProp(input, 'queryOriginalPrice');
  const matchedOfferPriceCurrent = ownProp(input, 'matchedOfferPriceCurrent');
  const matchedOfferPriceOriginal = ownProp(input, 'matchedOfferPriceOriginal');
  const masterMinPrice = ownProp(input, 'masterMinPrice');

  const queryPriceVal = toPositiveBoundedPrice(queryPrice);
  const matchedOfferPriceVal = toPositiveBoundedPrice(matchedOfferPriceCurrent);
  const observedPrice =
    queryPriceVal ||
    matchedOfferPriceVal ||
    toPositiveBoundedPrice(masterMinPrice) ||
    0;

  const rawOrigCandidate =
    queryOriginalPrice ??
    ((queryPrice === null || queryPrice === undefined) &&
    matchedOfferPriceVal > 0
      ? matchedOfferPriceOriginal
      : null);
  const candidateOrig = toPositiveBoundedPrice(rawOrigCandidate);
  const observedOriginalPrice =
    observedPrice > 0 && candidateOrig >= observedPrice ? candidateOrig : 0;

  return { observedPrice, observedOriginalPrice };
}

const CANONICAL_PRODUCT_SLUG_REGEX = /^[a-zA-Z0-9._-]+$/;
const DISALLOWED_SLUG_AND_BRAND_TOKENS = new Set([
  'null',
  'undefined',
  'nan',
  'none',
  'true',
  'false',
  '__proto__',
  'constructor',
  'prototype',
]);

function isValidProductSlugToken(slug: string, maxLength = 120): boolean {
  if (typeof slug !== 'string') return false;
  const safeMaxLength =
    typeof maxLength === 'number' &&
    Number.isFinite(maxLength) &&
    maxLength >= 1
      ? Math.floor(maxLength)
      : 120;
  const lower = slug.toLowerCase();
  return (
    Boolean(slug) &&
    slug.length <= safeMaxLength &&
    CANONICAL_PRODUCT_SLUG_REGEX.test(slug) &&
    /[a-zA-Z0-9]/.test(slug) &&
    !/^0+$/.test(slug) &&
    !DISALLOWED_SLUG_AND_BRAND_TOKENS.has(lower) &&
    !slug.startsWith('.') &&
    !slug.endsWith('.') &&
    !slug.includes('..')
  );
}

const MAX_COMPARE_VARIANT_KEY_LENGTH = 64;

export function splitComparePinToken(
  raw: string,
  keepCase = false
): { slug: string; variantKey: string | null } {
  const trimmed =
    typeof raw === 'string' ? trimEdgeControlAndWhitespace(raw) : '';
  const clean = keepCase ? trimmed : trimmed.toLowerCase();
  const atIdx = clean.indexOf('@');
  if (atIdx === -1) {
    return { slug: clean, variantKey: null };
  }
  return {
    slug: clean.slice(0, atIdx),
    variantKey: clean.slice(atIdx + 1).toLowerCase(),
  };
}

function isValidCompareSlugOrPinToken(
  token: string,
  maxSlugLength = 120
): boolean {
  if (typeof token !== 'string') return false;
  const atIdx = token.indexOf('@');
  if (atIdx === -1) {
    return isValidProductSlugToken(token, maxSlugLength);
  }
  if (token.indexOf('@', atIdx + 1) !== -1) return false;
  const slugPart = token.slice(0, atIdx);
  const variantPart = token.slice(atIdx + 1);
  return (
    isValidProductSlugToken(slugPart, maxSlugLength) &&
    variantPart.length >= 1 &&
    variantPart.length <= MAX_COMPARE_VARIANT_KEY_LENGTH &&
    /^[a-zA-Z0-9_-]+$/.test(variantPart) &&
    /[a-zA-Z0-9]/.test(variantPart) &&
    !DISALLOWED_SLUG_AND_BRAND_TOKENS.has(variantPart.toLowerCase())
  );
}

/**
 * Parses and validates comma-separated master product or Item slugs (including `@variant_key` pins)
 * for `GET /api/v1/rate/compare`.
 * Bounds raw input length, trims/deduplicates up to `maxSlugs` (default 4), and rejects invalid characters.
 */
export function parseCompareSlugsParam(
  raw: string | null | undefined,
  maxSlugs = 4
): string[] {
  const boundedRaw = parseBoundedStringParam(raw, 800);
  if (!boundedRaw) return [];
  const safeMaxSlugs =
    typeof maxSlugs === 'number' && Number.isFinite(maxSlugs) && maxSlugs >= 1
      ? Math.min(100, Math.floor(maxSlugs))
      : 4;
  const uniqueSlugs: string[] = [];
  const seen = new Set<string>();
  for (const part of boundedRaw.split(',')) {
    const slug = part.trim();
    if (!isValidCompareSlugOrPinToken(slug, 120)) {
      continue;
    }
    const lower = slug.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    uniqueSlugs.push(slug);
    if (uniqueSlugs.length >= safeMaxSlugs) break;
  }
  return uniqueSlugs;
}

/**
 * Parses and validates comma-separated master product slugs for `GET /api/v1/rate/watchlist`.
 * Bounds raw input length, normalizes to lowercase, deduplicates up to `maxSlugs` (default 20),
 * and rejects overlong (`> 120` chars) or malformed slugs.
 */
export function parseWatchlistSlugsParam(
  raw: string | null | undefined,
  maxSlugs = 20
): string[] {
  const boundedRaw = parseBoundedStringParam(raw, 2600);
  if (!boundedRaw) return [];
  const safeMaxSlugs =
    typeof maxSlugs === 'number' && Number.isFinite(maxSlugs) && maxSlugs >= 1
      ? Math.min(100, Math.floor(maxSlugs))
      : 20;
  const uniqueSlugs: string[] = [];
  const seen = new Set<string>();
  for (const part of boundedRaw.split(',')) {
    const slug = part.trim().toLowerCase();
    if (!isValidProductSlugToken(slug, 120)) {
      continue;
    }
    if (seen.has(slug)) continue;
    seen.add(slug);
    uniqueSlugs.push(slug);
    if (uniqueSlugs.length >= safeMaxSlugs) break;
  }
  return uniqueSlugs;
}

export interface SlidingWindowRateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  maxBuckets?: number;
}

export interface RateLimitCheckResult {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetSeconds: number;
}

/**
 * Formats standard RFC `RateLimit-*` response headers from a rate-limit state.
 */
export function buildRateLimitHeaders(result: {
  readonly limit: number;
  readonly remaining: number;
  readonly resetSeconds: number;
}): Record<string, string> {
  const safeLimit =
    typeof result.limit === 'number' &&
    Number.isFinite(result.limit) &&
    result.limit >= 1
      ? Math.min(1_000_000, Math.floor(result.limit))
      : 60;
  const safeRemaining =
    typeof result.remaining === 'number' && Number.isFinite(result.remaining)
      ? Math.max(0, Math.min(safeLimit, Math.floor(result.remaining)))
      : 0;
  const safeReset =
    typeof result.resetSeconds === 'number' &&
    Number.isFinite(result.resetSeconds)
      ? Math.max(1, Math.min(86_400, Math.ceil(result.resetSeconds)))
      : 60;
  return {
    'RateLimit-Limit': String(safeLimit),
    'RateLimit-Remaining': String(safeRemaining),
    'RateLimit-Reset': String(safeReset),
  };
}

export class BoundedSlidingWindowRateLimiter {
  private readonly buckets = new Map<
    string,
    { count: number; windowResetAt: number }
  >();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxBuckets: number;

  constructor(options: SlidingWindowRateLimiterOptions) {
    const safeOpts = isPlainRecord(options) ? options : null;
    const rawWindowMs = parseFiniteDecimalInput(
      safeOpts ? ownProp(safeOpts, 'windowMs') : undefined
    );
    this.windowMs =
      Number.isFinite(rawWindowMs) && rawWindowMs >= 1_000
        ? Math.min(86_400_000, Math.floor(rawWindowMs))
        : 60_000;
    const rawMaxRequests = parseFiniteDecimalInput(
      safeOpts ? ownProp(safeOpts, 'maxRequests') : undefined
    );
    this.maxRequests =
      Number.isFinite(rawMaxRequests) && rawMaxRequests >= 1
        ? Math.min(100_000, Math.floor(rawMaxRequests))
        : 30;
    const rawMaxBuckets = parseFiniteDecimalInput(
      safeOpts ? (ownProp(safeOpts, 'maxBuckets') ?? 2_000) : 2_000
    );
    this.maxBuckets =
      Number.isFinite(rawMaxBuckets) && rawMaxBuckets >= 1
        ? Math.min(50_000, Math.floor(rawMaxBuckets))
        : 2_000;
  }

  public get size(): number {
    return this.buckets.size;
  }

  public pruneExpired(now = Date.now()): void {
    const safeNow =
      typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    for (const [key, bucket] of this.buckets.entries()) {
      if (safeNow >= bucket.windowResetAt) {
        this.buckets.delete(key);
      }
    }
  }

  public check(
    clientKey: string,
    now = Date.now(),
    cost = 1
  ): RateLimitCheckResult {
    const safeNow =
      typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    const safeCost =
      typeof cost === 'number' &&
      Number.isInteger(cost) &&
      cost >= 1 &&
      cost <= 100_000
        ? cost
        : 1;
    const normalizedKey =
      (typeof clientKey === 'string'
        ? stripLoneSurrogates(clientKey)
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .slice(0, 128)
        : '') || 'anon';
    const existing = this.buckets.get(normalizedKey);
    if (existing && safeNow < existing.windowResetAt) {
      const resetSeconds = Math.max(
        1,
        Math.ceil((existing.windowResetAt - safeNow) / 1000)
      );
      if (existing.count + safeCost > this.maxRequests) {
        return {
          allowed: false,
          limit: this.maxRequests,
          remaining: 0,
          resetSeconds,
        };
      }
      existing.count += safeCost;
      this.buckets.delete(normalizedKey);
      this.buckets.set(normalizedKey, existing);
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - existing.count),
        resetSeconds,
      };
    }

    if (existing) {
      this.buckets.delete(normalizedKey);
    }

    if (safeCost > this.maxRequests) {
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetSeconds: Math.max(1, Math.ceil(this.windowMs / 1000)),
      };
    }

    if (this.buckets.size >= this.maxBuckets) {
      this.pruneExpired(safeNow);
      while (this.buckets.size >= this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey === undefined) break;
        this.buckets.delete(oldestKey);
      }
    }

    this.buckets.set(normalizedKey, {
      count: safeCost,
      windowResetAt: safeNow + this.windowMs,
    });
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - safeCost),
      resetSeconds: Math.max(1, Math.ceil(this.windowMs / 1000)),
    };
  }

  /**
   * Non-mutating check of whether a request of `cost` would be allowed for
   * `clientKey` at `now` without consuming quota or creating/evicting buckets.
   */
  public peek(
    clientKey: string,
    now = Date.now(),
    cost = 1
  ): RateLimitCheckResult {
    const safeNow =
      typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    const safeCost =
      typeof cost === 'number' &&
      Number.isInteger(cost) &&
      cost >= 1 &&
      cost <= 100_000
        ? cost
        : 1;
    const normalizedKey =
      (typeof clientKey === 'string'
        ? stripLoneSurrogates(clientKey)
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .slice(0, 128)
        : '') || 'anon';
    const existing = this.buckets.get(normalizedKey);
    if (existing && safeNow < existing.windowResetAt) {
      const resetSeconds = Math.max(
        1,
        Math.ceil((existing.windowResetAt - safeNow) / 1000)
      );
      if (existing.count + safeCost > this.maxRequests) {
        return {
          allowed: false,
          limit: this.maxRequests,
          remaining: 0,
          resetSeconds,
        };
      }
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - existing.count),
        resetSeconds,
      };
    }

    const windowSeconds = Math.max(1, Math.ceil(this.windowMs / 1000));
    if (safeCost > this.maxRequests) {
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetSeconds: windowSeconds,
      };
    }
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: this.maxRequests,
      resetSeconds: windowSeconds,
    };
  }

  public allow(clientKey: string, now = Date.now()): boolean {
    return this.check(clientKey, now).allowed;
  }
}

export function extractClientRateLimitKey(
  headers: Pick<Headers, 'get'> | null | undefined
): string {
  const getHeader = resolveObjectMethod<(name: string) => unknown>(
    headers,
    'get'
  );
  if (!getHeader) return 'anon';
  const readHeader = (name: string): string | null => {
    try {
      const value = getHeader(name);
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  };
  const sanitizeIpCandidate = (raw: string | null | undefined): string => {
    if (typeof raw !== 'string') return '';
    return stripLoneSurrogates(raw)
      .replace(/\p{Cc}+/gu, '')
      .replace(/\s+/g, '')
      .slice(0, 128);
  };
  // On Vercel, the platform-set client IP first (a client cannot set it
  // there); anywhere else that header is ordinary client input and ignored
  // (DOS/Rate#1307).
  if (process.env.VERCEL === '1') {
    const platformIp = sanitizeIpCandidate(
      readHeader('x-vercel-forwarded-for')?.split(',')[0]
    );
    if (platformIp) return platformIp;
  }
  const forwardedFor = readHeader('x-forwarded-for');
  if (forwardedFor) {
    const firstIp = sanitizeIpCandidate(forwardedFor.split(',')[0]);
    if (firstIp) return firstIp;
  }
  const realIp = sanitizeIpCandidate(readHeader('x-real-ip'));
  if (realIp) return realIp;
  return 'anon';
}

/** The 22 marketplaces and retailers Rate tracks (DOS/Rate#1308, #1850). */
export const SUPPORTED_PLATFORM_SLUGS: ReadonlySet<string> = new Set([
  'shopee',
  'lazada',
  'tiki',
  'tiktok',
  'cellphones',
  'tgdd',
  'fptshop',
  'hoangha',
  'didongviet',
  'phongvu',
  'dienmayxanh',
  'topzone',
  'gearvn',
  'nguyenkim',
  'shopdunk',
  'hacom',
  'clickbuy',
  'viettelstore',
  'pico',
  'mediamart',
  'memoryzone',
  'anphatpc',
]);

/**
 * JSON write bodies are small: a review is the largest. Its 3,000-character
 * comment is about 18 KB when a client escapes every non-ASCII character as
 * a \u escape (Python's json.dumps does), so the cap leaves room for that.
 */
export const MAX_JSON_BODY_BYTES = 32_768;

function readRequestBodyProp(request: unknown): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    if (
      typeof request !== 'object' ||
      request === null ||
      safeIsArray(request)
    ) {
      return undefined;
    }
    let cur: object | null = request;
    while (cur && cur !== Object.prototype) {
      desc = Object.getOwnPropertyDescriptor(cur, 'body');
      if (desc) break;
      cur = Object.getPrototypeOf(cur);
    }
  } catch {
    return undefined;
  }
  if (!desc) return undefined;
  if ('value' in desc) {
    return desc.value;
  }
  if (typeof desc.get === 'function') {
    // Let genuine/synthetic request.body getter failures propagate to route 500 handlers.
    // DOS/Rate#2972: read through the receiver, not `desc.get.call(request)` (a Proxy `this`
    // fails the native brand check and every JSON write route answered 500).
    return Reflect.get(request as object, 'body', request);
  }
  return undefined;
}

/**
 * A request's JSON body, read up to `maxBytes` (DOS/Rate#1308): a larger body
 * (by Content-Length, or by what is actually sent) is `tooLarge` and is not
 * read further; a body that is no JSON is `value: null`.
 */
export async function readBoundedJsonBody(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES
): Promise<{ tooLarge: true } | { tooLarge: false; value: unknown }> {
  if (typeof request !== 'object' || request === null || safeIsArray(request)) {
    return { tooLarge: false, value: null };
  }
  const safeMaxBytes =
    typeof maxBytes === 'number' &&
    Number.isSafeInteger(maxBytes) &&
    maxBytes >= 1
      ? maxBytes
      : MAX_JSON_BODY_BYTES;

  const reqHeaders = resolveObjectProp(request, 'headers');
  const getHeader = resolveObjectMethod<(name: string) => unknown>(
    reqHeaders,
    'get'
  );
  if (getHeader) {
    try {
      const rawContentLength = getHeader('content-length');
      const declared =
        typeof rawContentLength === 'string' && rawContentLength.trim() !== ''
          ? Number(rawContentLength)
          : Number.NaN;
      if (Number.isFinite(declared) && declared > safeMaxBytes) {
        cancelUnreadResponseBody(request);
        return { tooLarge: true };
      }
    } catch {
      return { tooLarge: false, value: null };
    }
  }

  const body = readRequestBodyProp(request);
  if (body != null) {
    let reader: unknown;
    let readChunk: (() => Promise<{ done?: unknown; value?: unknown }>) | null;
    try {
      const getReader = resolveObjectMethod<() => unknown>(body, 'getReader');
      if (!getReader) {
        cancelUnreadResponseBody(request);
        return { tooLarge: false, value: null };
      }
      reader = getReader();
      readChunk = resolveObjectMethod<
        () => Promise<{ done?: unknown; value?: unknown }>
      >(reader, 'read');
    } catch {
      cancelStreamReaderBestEffort(
        reader as { cancel?: () => unknown } | null | undefined
      );
      releaseStreamReaderLockBestEffort(
        reader as { releaseLock?: () => unknown } | null | undefined
      );
      cancelUnreadResponseBody(request);
      return { tooLarge: false, value: null };
    }
    if (!readChunk) {
      cancelStreamReaderBestEffort(
        reader as { cancel?: () => unknown } | null | undefined
      );
      releaseStreamReaderLockBestEffort(
        reader as { releaseLock?: () => unknown } | null | undefined
      );
      cancelUnreadResponseBody(request);
      return { tooLarge: false, value: null };
    }
    const readerHandle = reader as {
      cancel?: () => unknown;
      releaseLock?: () => unknown;
    };
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        // Stream read errors intentionally propagate to callers (DOS/Rate#1811).
        const step = await readChunk();
        if (typeof step !== 'object' || step === null) {
          cancelStreamReaderBestEffort(readerHandle);
          return { tooLarge: false, value: null };
        }
        const done = resolveObjectProp(step, 'done');
        if (done) break;
        const value = resolveObjectProp(step, 'value');
        if (!(value instanceof Uint8Array)) {
          cancelStreamReaderBestEffort(readerHandle);
          return { tooLarge: false, value: null };
        }
        const chunkLen = value.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelStreamReaderBestEffort(readerHandle);
          return { tooLarge: false, value: null };
        }
        size += chunkLen;
        if (size > safeMaxBytes) {
          cancelStreamReaderBestEffort(readerHandle);
          return { tooLarge: true };
        }
        chunks.push(value);
      }
    } catch (err) {
      cancelStreamReaderBestEffort(readerHandle);
      throw err;
    } finally {
      releaseStreamReaderLockBestEffort(readerHandle);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    try {
      return {
        tooLarge: false,
        value: JSON.parse(new TextDecoder().decode(bytes)) as unknown,
      };
    } catch {
      return { tooLarge: false, value: null };
    }
  }

  const readText = resolveObjectMethod<() => Promise<unknown>>(request, 'text');
  if (!readText) {
    return { tooLarge: false, value: null };
  }
  try {
    const rawText = await readText();
    if (typeof rawText !== 'string') {
      return { tooLarge: false, value: null };
    }
    const byteLength = new TextEncoder().encode(rawText).byteLength;
    if (byteLength > safeMaxBytes) {
      return { tooLarge: true };
    }
    return {
      tooLarge: false,
      value: JSON.parse(rawText) as unknown,
    };
  } catch {
    return { tooLarge: false, value: null };
  }
}

/** The 413 a write route answers for a body over `MAX_JSON_BODY_BYTES`. */
export function payloadTooLargeResponse(
  headers: Record<string, string>
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Request body too large', code: 'PAYLOAD_TOO_LARGE' },
    {
      status: 413,
      headers: toSafeHeaderTuples(withDefaultNoStoreHeader(headers)),
    }
  );
}

/**
 * Per-IP limit of the uncached inspection routes (`/inspect`, `/lookup`),
 * per server instance (DOS/Rate#1307). A durable shared limit is #1247.
 */
export const inspectRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 30,
  maxBuckets: 5_000,
});

export const productsCatalogRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 120,
  maxBuckets: 5_000,
});

/**
 * The 429 a rate-limited public route answers: `code: RATE_LIMIT_EXCEEDED`
 * and `Retry-After` (seconds; the limit's window, one minute by default),
 * exposed to cross-origin callers such as the extension (DOS/Rate#1322,
 * #1377, #1400).
 */
export function rateLimitExceededResponse(
  message: string,
  headers: Record<string, string>,
  /** The limit's window: the longest wait before a retry can pass. */
  retryAfterSeconds = 60,
  rateLimit?: {
    readonly limit?: number;
    readonly resetSeconds?: number;
    /** Opt-in policy window in seconds; when valid, emits `RateLimit-Policy`. */
    readonly windowSeconds?: number;
    /**
     * Opt-in mode for upstream/DB-refused 429s where the enforced quota is
     * unknown: omits `RateLimit-*` headers and exposes only emitted headers.
     */
    readonly omitRateLimitHeaders?: boolean;
  }
): NextResponse {
  const cleanedMessage =
    typeof message === 'string' ? stripLoneSurrogates(message) : '';
  const safeMessage =
    cleanedMessage.trim() !== '' ? cleanedMessage : 'Rate limit exceeded';
  const safeRetryAfterSeconds =
    typeof retryAfterSeconds === 'number' &&
    Number.isSafeInteger(retryAfterSeconds) &&
    retryAfterSeconds >= 1
      ? Math.min(86_400, retryAfterSeconds)
      : 60;
  const mergedHeaders = withDefaultNoStoreHeader(headers);
  for (const key of Object.keys(mergedHeaders)) {
    const lower = key.toLowerCase();
    if (
      lower === 'ratelimit-limit' ||
      lower === 'ratelimit-remaining' ||
      lower === 'ratelimit-reset' ||
      lower === 'ratelimit-policy' ||
      lower === 'retry-after' ||
      lower === 'access-control-expose-headers'
    ) {
      delete mergedHeaders[key];
    }
  }
  const rawResetSeconds =
    rateLimit != null &&
    typeof rateLimit === 'object' &&
    Object.prototype.hasOwnProperty.call(rateLimit, 'resetSeconds')
      ? rateLimit.resetSeconds
      : undefined;
  const effectiveResetSeconds =
    typeof rawResetSeconds === 'number' &&
    Number.isFinite(rawResetSeconds) &&
    rawResetSeconds >= 1
      ? Math.min(86_400, Math.trunc(rawResetSeconds))
      : safeRetryAfterSeconds;
  const shouldOmitRateLimitHeaders =
    rateLimit != null &&
    typeof rateLimit === 'object' &&
    Object.prototype.hasOwnProperty.call(rateLimit, 'omitRateLimitHeaders') &&
    rateLimit.omitRateLimitHeaders === true;
  if (shouldOmitRateLimitHeaders) {
    setOwnProperty(mergedHeaders, 'Retry-After', String(effectiveResetSeconds));
    const hasFreshnessHeader = Object.keys(mergedHeaders).some(
      (key) =>
        key.toLowerCase() === 'x-rate-data-freshness' &&
        typeof ownProp(mergedHeaders, key) === 'string'
    );
    setOwnProperty(
      mergedHeaders,
      'Access-Control-Expose-Headers',
      hasFreshnessHeader ? 'Retry-After, X-Rate-Data-Freshness' : 'Retry-After'
    );
    return NextResponse.json(
      { ok: false, error: safeMessage, code: 'RATE_LIMIT_EXCEEDED' },
      {
        status: 429,
        headers: toSafeHeaderTuples(mergedHeaders),
      }
    );
  }
  const rlHeaders = buildRateLimitHeaders({
    limit:
      typeof rateLimit?.limit === 'number' && Number.isFinite(rateLimit.limit)
        ? rateLimit.limit
        : 60,
    remaining: 0,
    resetSeconds: effectiveResetSeconds,
  });
  const rawWindowSeconds =
    rateLimit != null &&
    typeof rateLimit === 'object' &&
    Object.prototype.hasOwnProperty.call(rateLimit, 'windowSeconds')
      ? rateLimit.windowSeconds
      : undefined;
  const effectiveWindowSeconds =
    typeof rawWindowSeconds === 'number' &&
    Number.isFinite(rawWindowSeconds) &&
    rawWindowSeconds >= 1
      ? Math.min(86_400, Math.trunc(rawWindowSeconds))
      : null;
  setOwnProperty(
    mergedHeaders,
    'RateLimit-Limit',
    rlHeaders['RateLimit-Limit']
  );
  setOwnProperty(
    mergedHeaders,
    'RateLimit-Remaining',
    rlHeaders['RateLimit-Remaining']
  );
  setOwnProperty(
    mergedHeaders,
    'RateLimit-Reset',
    rlHeaders['RateLimit-Reset']
  );
  if (effectiveWindowSeconds !== null) {
    setOwnProperty(
      mergedHeaders,
      'RateLimit-Policy',
      `${rlHeaders['RateLimit-Limit']};w=${effectiveWindowSeconds}`
    );
  }
  setOwnProperty(mergedHeaders, 'Retry-After', String(effectiveResetSeconds));
  setOwnProperty(
    mergedHeaders,
    'Access-Control-Expose-Headers',
    effectiveWindowSeconds !== null
      ? 'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
      : 'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, X-Rate-Data-Freshness'
  );
  return NextResponse.json(
    { ok: false, error: safeMessage, code: 'RATE_LIMIT_EXCEEDED' },
    {
      status: 429,
      headers: toSafeHeaderTuples(mergedHeaders),
    }
  );
}

/** The 429 the inspection routes answer past `inspectRateLimiter`. */
export function inspectRateLimitResponse(
  headers: Record<string, string>,
  rateLimit?: {
    readonly limit?: number;
    readonly resetSeconds?: number;
  }
): NextResponse {
  return rateLimitExceededResponse(
    'Rate limit exceeded. Maximum 30 inspections per minute.',
    headers,
    60,
    {
      limit: rateLimit?.limit ?? 30,
      resetSeconds: rateLimit?.resetSeconds ?? 60,
      windowSeconds: 60,
    }
  );
}

export type ReviewVoteAction = 'up' | 'down' | 'report' | 'clear';

const VALID_REVIEW_VOTE_ACTIONS = new Set<ReviewVoteAction>([
  'up',
  'down',
  'report',
  'clear',
]);

const VALID_REVIEW_REPORT_REASONS = new Set<ReviewReportReason>(
  REVIEW_REPORT_REASONS
);

/**
 * Validates and normalizes the request body for `POST /api/reviews/[id]/vote`.
 * Rejects empty or unrecognized vote actions (`null`) instead of silently defaulting to `'up'`.
 * A report with a reason that is present but not one of `REVIEW_REPORT_REASONS`
 * is refused too (`{ error: 'INVALID_REPORT_REASON' }`, DOS/Rate#1963) instead
 * of being stored as `spam`; `spam` is the default only when the reason is
 * absent. Other vote types ignore the reason.
 */
export function resolveReviewVoteInput(rawBody: unknown):
  | {
      voteType: ReviewVoteAction;
      reportReason: ReviewReportReason;
      error?: undefined;
    }
  | { error: 'INVALID_REPORT_REASON' }
  | null {
  if (!isPlainRecord(rawBody)) {
    return null;
  }
  let voteType: ReviewVoteAction | null = null;
  const rawVoteType = ownProp(rawBody, 'voteType');
  const rawVote = ownProp(rawBody, 'vote');
  const rawHelpful = ownProp(rawBody, 'helpful');
  const rawAction =
    typeof rawVoteType === 'string'
      ? rawVoteType
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : typeof rawVote === 'string'
        ? rawVote
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .toLowerCase()
        : null;

  if (
    rawAction &&
    VALID_REVIEW_VOTE_ACTIONS.has(rawAction as ReviewVoteAction)
  ) {
    voteType = rawAction as ReviewVoteAction;
  } else if (rawAction === null && typeof rawHelpful === 'boolean') {
    voteType = rawHelpful ? 'up' : 'down';
  }

  if (!voteType) {
    return null;
  }

  // `reportReason` wins over the legacy `reason`; null and undefined count as
  // absent, anything else must be a known reason.
  const rawReportReason = ownProp(rawBody, 'reportReason');
  const rawLegacyReason = ownProp(rawBody, 'reason');
  const providedReason =
    rawReportReason !== undefined && rawReportReason !== null
      ? rawReportReason
      : rawLegacyReason;
  if (providedReason === undefined || providedReason === null) {
    return { voteType, reportReason: 'spam' };
  }
  const rawReason =
    typeof providedReason === 'string'
      ? providedReason
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  if (VALID_REVIEW_REPORT_REASONS.has(rawReason as ReviewReportReason)) {
    return { voteType, reportReason: rawReason as ReviewReportReason };
  }
  return voteType === 'report'
    ? { error: 'INVALID_REPORT_REASON' }
    : { voteType, reportReason: 'spam' };
}

function resolveSearchParamsGet(
  searchParams: unknown
): ((name: string) => string | null) | null {
  const getter = resolveObjectMethod<(name: string) => unknown>(
    searchParams,
    'get'
  );
  if (!getter) return null;
  return (name: string): string | null => {
    try {
      const value = getter(name);
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  };
}

/**
 * Parses and validates a 1v1 versus pair (`?pair=<slugA>-vs-<slugB>` or `?slugA=...&slugB=...`).
 * Rejects missing, identical, overlong (`> 120` chars per slug), or malformed product/Item slugs (`null`).
 */
export function parseVersusQueryParams(
  searchParams: Pick<URLSearchParams, 'get'>,
  maxSlugLength = 120,
  keepCase = false
): [string, string] | null {
  const getParam = resolveSearchParamsGet(searchParams);
  if (!getParam) return null;
  const safeMaxSlugLength =
    typeof maxSlugLength === 'number' &&
    Number.isFinite(maxSlugLength) &&
    maxSlugLength >= 1
      ? Math.floor(maxSlugLength)
      : 120;
  const isValidSlug = (s: string): boolean =>
    !SINGLE_WS_OR_CTRL_CHAR_RE.test(s) &&
    isValidCompareSlugOrPinToken(s, safeMaxSlugLength);
  const normalizeSide = (raw: string): string => {
    const trimmed = trimEdgeControlAndWhitespace(raw);
    return keepCase ? trimmed : trimmed.toLowerCase();
  };

  const rawPairParam = getParam('pair');
  const trimmedPair =
    typeof rawPairParam === 'string'
      ? trimEdgeControlAndWhitespace(rawPairParam)
      : '';
  const maxSideLength = safeMaxSlugLength + 1 + MAX_COMPARE_VARIANT_KEY_LENGTH;
  if (
    trimmedPair &&
    trimmedPair.length <= maxSideLength * 2 + 4 &&
    !SINGLE_WS_OR_CTRL_CHAR_RE.test(trimmedPair)
  ) {
    const parts = trimmedPair.split(/-vs-/i);
    if (parts.length === 2) {
      const a = normalizeSide(parts[0] || '');
      const b = normalizeSide(parts[1] || '');
      if (
        isValidSlug(a) &&
        isValidSlug(b) &&
        a.toLowerCase() !== b.toLowerCase()
      ) {
        return [a, b];
      }
    }
  }

  const rawA = getParam('slugA') ?? getParam('a') ?? '';
  const rawB = getParam('slugB') ?? getParam('b') ?? '';
  const slugA = normalizeSide(rawA);
  const slugB = normalizeSide(rawB);

  if (
    isValidSlug(slugA) &&
    isValidSlug(slugB) &&
    slugA.toLowerCase() !== slugB.toLowerCase()
  ) {
    return [slugA, slugB];
  }

  return null;
}

const UUID_PARAM_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Parses and validates query parameters for `GET /api/v1/rate/reviews`.
 * Rejects missing parameters, malformed `masterProductId` UUIDs (even when `slug` is also present),
 * and overlong or non-canonical `slug` strings (`null`).
 */
export function parseReviewsQueryParams(
  searchParams: Pick<URLSearchParams, 'get'>
): {
  masterProductId: string | null;
  slug: string | null;
  hideFake: boolean;
  star: ReviewStarTier | null;
  limit: number;
  cursor: ReviewKeysetCursor | null;
} | null {
  const getParam = resolveSearchParamsGet(searchParams);
  if (!getParam) return null;

  const hideFakeRaw = getParam('hideFake');
  const cleanedHideFake =
    typeof hideFakeRaw === 'string'
      ? trimEdgeControlAndWhitespace(hideFakeRaw).toLowerCase()
      : '';
  const hideFake = cleanedHideFake === '1' || cleanedHideFake === 'true';

  const rawStar = getParam('star');
  let star: ReviewStarTier | null = null;
  if (rawStar != null) {
    const cleanedStar = trimEdgeControlAndWhitespace(rawStar);
    if (cleanedStar !== '') {
      if (!/^[1-5]$/.test(cleanedStar)) {
        return null;
      }
      star = Number(cleanedStar) as ReviewStarTier;
    }
  }

  const rawLimit = getParam('limit');
  let limit = 50;
  if (rawLimit != null && trimEdgeControlAndWhitespace(rawLimit) !== '') {
    const parsedLimit = parseFiniteDecimalInput(rawLimit);
    if (
      !Number.isSafeInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > 200
    ) {
      return null;
    }
    limit = parsedLimit;
  }

  const rawCursor = getParam('cursor');
  let cursor: ReviewKeysetCursor | null = null;
  if (rawCursor != null && trimEdgeControlAndWhitespace(rawCursor) !== '') {
    const parsedCursor = parseReviewCursor(rawCursor);
    if (!parsedCursor || !isReviewCursorInBounds(parsedCursor)) {
      return null;
    }
    cursor = parsedCursor;
  }

  const rawMasterId = getParam('masterProductId') ?? getParam('productId');
  const trimmedId =
    rawMasterId != null ? trimEdgeControlAndWhitespace(rawMasterId) : '';
  if (trimmedId !== '') {
    if (
      SINGLE_WS_OR_CTRL_CHAR_RE.test(trimmedId) ||
      !UUID_PARAM_REGEX.test(trimmedId)
    ) {
      return null;
    }
    return {
      masterProductId: trimmedId,
      slug: null,
      hideFake,
      star,
      limit,
      cursor,
    };
  }

  const rawSlug = getParam('slug');
  const trimmedSlug =
    rawSlug != null ? trimEdgeControlAndWhitespace(rawSlug) : '';
  if (trimmedSlug !== '') {
    if (
      SINGLE_WS_OR_CTRL_CHAR_RE.test(trimmedSlug) ||
      !isValidProductSlugToken(trimmedSlug, 120)
    ) {
      return null;
    }
    return {
      masterProductId: null,
      slug: trimmedSlug,
      hideFake,
      star,
      limit,
      cursor,
    };
  }

  return null;
}

const VALID_PRODUCT_CATEGORY_SLUGS = new Set([
  'all',
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'hospitals-clinics',
  'schools',
]);

const VALID_BRAND_TOKEN_REGEX =
  /^[\p{L}\p{N}\s.+-]+(?:['’][\p{L}\p{N}][\p{L}\p{N}\s.+-]*)*$/u;

/**
 * Validates and normalizes `category`, `brands`/`brand`, and `minPrice`/`maxPrice` bounds
 * for `GET /api/v1/rate/products`. Returns `null` when `category` is unknown or `minPrice > maxPrice`.
 */
export function parseProductsFilterBounds(
  searchParams: Pick<URLSearchParams, 'get'>,
  maxBrands = 15
): {
  categorySlug: string;
  brands: string[] | undefined;
  minPrice: number | undefined;
  maxPrice: number | undefined;
} | null {
  const getParam = resolveSearchParamsGet(searchParams);
  if (!getParam) return null;
  const safeMaxBrands =
    typeof maxBrands === 'number' &&
    Number.isFinite(maxBrands) &&
    maxBrands >= 1
      ? Math.min(50, Math.floor(maxBrands))
      : 15;
  const rawCategory = getParam('category');
  const cleanedCategory =
    typeof rawCategory === 'string'
      ? trimEdgeControlAndWhitespace(rawCategory)
      : '';
  const categorySlug =
    cleanedCategory === '' ? 'smartphones' : cleanedCategory.toLowerCase();
  if (!VALID_PRODUCT_CATEGORY_SLUGS.has(categorySlug)) {
    return null;
  }

  const rawBrands = parseBoundedStringParam(
    getParam('brands') || getParam('brand'),
    400
  );
  let brands: string[] | undefined;
  if (rawBrands) {
    const list: string[] = [];
    const seen = new Set<string>();
    for (const part of rawBrands.split(',')) {
      const b = part.trim();
      const lower = b.toLowerCase();
      if (
        !b ||
        b.length > 40 ||
        !VALID_BRAND_TOKEN_REGEX.test(b) ||
        !/[\p{L}\p{N}]/u.test(b) ||
        /^0+$/.test(b) ||
        DISALLOWED_SLUG_AND_BRAND_TOKENS.has(lower) ||
        b.includes('..') ||
        b.includes('--')
      ) {
        continue;
      }
      if (seen.has(lower)) continue;
      seen.add(lower);
      list.push(b);
      if (list.length >= safeMaxBrands) break;
    }
    if (list.length > 0) {
      brands = list;
    }
  }

  const minPrice =
    parseOptionalVndPriceParam(getParam('minPrice')) ?? undefined;
  const maxPrice =
    parseOptionalVndPriceParam(getParam('maxPrice')) ?? undefined;
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
    return null;
  }

  return { categorySlug, brands, minPrice, maxPrice };
}

export const ALL_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...WAVE_E4_PLACE_CATEGORY_SLUGS,
  ...WAVE_E5_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  ...HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  ...SCHOOL_PLACE_CATEGORY_SLUGS,
] as const;

export interface CatalogLocationSectorFilters {
  readonly provinceCode: string | null;
  readonly districtCode: string | null;
  readonly sectorSlug: string | null;
  readonly bankType?: BankTypeCode | null;
}

export type CatalogLocationSectorParseResult =
  | { readonly ok: true; readonly filters: CatalogLocationSectorFilters }
  | { readonly ok: false; readonly error: string };

/**
 * Validates and normalizes optional `province`, `district`, `sector`, and
 * `bankType` filters against `categorySlug` for `GET /api/v1/rate/products`
 * and MCP `search_verified_catalog`.
 */
export function parseCatalogLocationSectorFilters(
  categorySlug: string,
  raw: {
    readonly province?: string | null;
    readonly district?: string | null;
    readonly sector?: string | null;
    readonly bankType?: string | null;
  }
): CatalogLocationSectorParseResult {
  if (typeof categorySlug !== 'string') {
    return { ok: false, error: 'Invalid category parameter' };
  }
  const safeRaw = isPlainRecord(raw) ? raw : null;
  const rawProvince = safeRaw ? ownProp(safeRaw, 'province') : undefined;
  const rawDistrict = safeRaw ? ownProp(safeRaw, 'district') : undefined;
  const rawSector = safeRaw ? ownProp(safeRaw, 'sector') : undefined;
  const rawBankType = safeRaw ? ownProp(safeRaw, 'bankType') : undefined;

  let provinceCode: string | null = null;
  if (typeof rawProvince === 'string') {
    const trimmed = trimEdgeControlAndWhitespace(rawProvince);
    if (trimmed.length > 0) {
      const cleaned = sanitizePlaceAdminCode(trimmed.toLowerCase());
      if (!cleaned) {
        return { ok: false, error: 'Invalid province parameter' };
      }
      provinceCode = cleaned;
    }
  }

  let districtCode: string | null = null;
  if (typeof rawDistrict === 'string') {
    const trimmed = trimEdgeControlAndWhitespace(rawDistrict);
    if (trimmed.length > 0) {
      const cleaned = sanitizePlaceAdminCode(trimmed.toLowerCase());
      if (!cleaned) {
        return { ok: false, error: 'Invalid district parameter' };
      }
      districtCode = cleaned;
    }
  }

  let sectorSlug: string | null = null;
  if (typeof rawSector === 'string') {
    const trimmed = trimEdgeControlAndWhitespace(rawSector);
    if (trimmed.length > 0) {
      const lower = trimmed.toLowerCase();
      const cleaned = sanitizeRelationCategorySlug(trimmed);
      if (trimmed.length > 64 || !cleaned || cleaned !== lower) {
        return { ok: false, error: 'Invalid sector parameter' };
      }
      sectorSlug = cleaned;
    }
  }

  let bankType: BankTypeCode | null = null;
  if (typeof rawBankType === 'string') {
    const trimmed = trimEdgeControlAndWhitespace(rawBankType);
    if (trimmed.length > 0) {
      const cleaned = sanitizeBankType(trimmed);
      if (!cleaned) {
        return {
          ok: false,
          error: `Invalid bankType parameter. Allowed values: ${BANK_TYPE_CODES.join(', ')}`,
        };
      }
      bankType = cleaned;
    }
  }

  if (districtCode && !provinceCode) {
    return {
      ok: false,
      error: 'district parameter requires province parameter',
    };
  }

  if (
    (provinceCode || districtCode) &&
    categorySlug !== 'all' &&
    !isPlaceCategorySlug(categorySlug)
  ) {
    return {
      ok: false,
      error: `Location filters (province, district) are not available for category ${categorySlug}`,
    };
  }

  if (sectorSlug && categorySlug !== 'all' && categorySlug !== 'chains') {
    return {
      ok: false,
      error: `Sector filter is not available for category ${categorySlug}`,
    };
  }

  if (bankType && categorySlug !== 'all' && categorySlug !== 'banks') {
    return {
      ok: false,
      error: `bankType filter is not available for category ${categorySlug}`,
    };
  }

  return {
    ok: true,
    filters: {
      provinceCode,
      districtCode,
      sectorSlug,
      bankType,
    },
  };
}

function sanitizeStringIdList(raw: unknown): string[] {
  const out: string[] = [];
  forEachOwnArrayItem(raw, (item) => {
    if (typeof item === 'string') {
      const clean = stripLoneSurrogates(item);
      if (clean.length > 0) {
        out.push(clean);
      }
    }
  });
  return out;
}

/**
 * Resolves an intersected item-ID allowlist for active `province`/`district`,
 * `sector`, and/or `bankType` filters. Returns `undefined` when no filter is
 * active, or `[]` when active filters yield zero matching items.
 */
export async function resolveCatalogLocationSectorItemIds(
  categorySlug: string,
  filters: CatalogLocationSectorFilters,
  deps?: {
    readonly getPlaceItemIdsByLocation?: (
      categorySlug: string,
      provinceCode: string,
      districtCode?: string | null
    ) => Promise<string[]>;
    readonly getChainItemIdsBySector?: (
      sectorSlug: string
    ) => Promise<string[]>;
    readonly getBankItemIdsByType?: (bankType: string) => Promise<string[]>;
  }
): Promise<string[] | undefined> {
  if (typeof categorySlug !== 'string' || !isPlainRecord(filters)) {
    return undefined;
  }
  const rawProvinceCode = ownProp(filters, 'provinceCode');
  const rawDistrictCode = ownProp(filters, 'districtCode');
  const rawSectorSlug = ownProp(filters, 'sectorSlug');
  const rawBankType = ownProp(filters, 'bankType');
  const provinceCode =
    typeof rawProvinceCode === 'string' && rawProvinceCode.length > 0
      ? rawProvinceCode
      : null;
  const districtCode =
    typeof rawDistrictCode === 'string' && rawDistrictCode.length > 0
      ? rawDistrictCode
      : null;
  const sectorSlug =
    typeof rawSectorSlug === 'string' && rawSectorSlug.length > 0
      ? rawSectorSlug
      : null;
  const bankType =
    typeof rawBankType === 'string' && rawBankType.length > 0
      ? rawBankType
      : null;

  if (!provinceCode && !sectorSlug && !bankType) {
    return undefined;
  }

  const readPlaceIds =
    resolveObjectMethod<
      (
        categorySlug: string,
        provinceCode: string,
        districtCode?: string | null
      ) => Promise<string[]>
    >(deps, 'getPlaceItemIdsByLocation') ?? getPlaceItemIdsByLocation;
  const readChainIds =
    resolveObjectMethod<(sectorSlug: string) => Promise<string[]>>(
      deps,
      'getChainItemIdsBySector'
    ) ?? getChainItemIdsBySector;
  const readBankIds =
    resolveObjectMethod<(bankType: string) => Promise<string[]>>(
      deps,
      'getBankItemIdsByType'
    ) ?? getBankItemIdsByType;

  const locationIdsPromise: Promise<string[] | undefined> = provinceCode
    ? isPlaceCategorySlug(categorySlug)
      ? Promise.resolve(
          readPlaceIds(categorySlug, provinceCode, districtCode)
        ).then(sanitizeStringIdList)
      : Promise.all(
          ALL_PLACE_CATEGORY_SLUGS.map((placeCategory) =>
            Promise.resolve(
              readPlaceIds(placeCategory, provinceCode, districtCode)
            ).then(sanitizeStringIdList)
          )
        ).then((lists) => {
          const merged = new Set<string>();
          for (const list of lists) {
            for (const id of list) {
              merged.add(id);
            }
          }
          return Array.from(merged).sort();
        })
    : Promise.resolve(undefined);

  const sectorIdsPromise: Promise<string[] | undefined> = sectorSlug
    ? Promise.resolve(readChainIds(sectorSlug)).then(sanitizeStringIdList)
    : Promise.resolve(undefined);

  const bankTypeIdsPromise: Promise<string[] | undefined> = bankType
    ? Promise.resolve(readBankIds(bankType)).then(sanitizeStringIdList)
    : Promise.resolve(undefined);

  const [locationIds, sectorIds, bankTypeIds] = await Promise.all([
    locationIdsPromise,
    sectorIdsPromise,
    bankTypeIdsPromise,
  ]);
  return intersectItemIdFilters(locationIds, sectorIds, bankTypeIds);
}
