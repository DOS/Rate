import 'server-only';
import { NextResponse } from 'next/server';
import { reviewRiskScoreOrNull } from '@/lib/merchant-risk-tone';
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
  isOfferCurrent,
  type OfferAvailability,
} from '@/lib/product-market-stats';
import {
  BANK_BRANCH_PLACE_CATEGORY_SLUGS,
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

export {
  REVIEW_REPORT_REASONS,
  encodeReviewCursor,
  parseReviewCursor,
  type ReviewKeysetCursor,
  type ReviewReportReason,
};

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
  },
>(
  merchant: T
): Omit<T, 'review_risk_score' | 'dosafe_risk_score' | 'dosafe_risk_known'> & {
  review_risk_score: number | null;
  dosafe_risk_score: T['dosafe_risk_score'] | null;
} {
  // A seller with no known DOSafe score answers null, never the column's default 0,
  // the lowest risk (DOS/Rate#1465). The flag itself stays internal.
  const { dosafe_risk_known: dosafeKnown, ...rest } = merchant;
  return {
    ...rest,
    review_risk_score: reviewRiskScoreOrNull(merchant),
    dosafe_risk_score:
      dosafeKnown === false ? null : merchant.dosafe_risk_score,
  } as Omit<
    T,
    'review_risk_score' | 'dosafe_risk_score' | 'dosafe_risk_known'
  > & {
    review_risk_score: number | null;
    dosafe_risk_score: T['dosafe_risk_score'] | null;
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
  return offer?.merchant
    ? ({ ...offer, merchant: withPublicReviewRisk(offer.merchant) } as T)
    : offer;
}

export const PUBLIC_API_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Extension-Version',
};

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
  if (!(err instanceof PublicApiError) || typeof err.message !== 'string') {
    return fallbackMessage;
  }
  const msg = err.message
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!msg || msg.length > 240 || DB_INTERNAL_ERROR_REGEX.test(msg)) {
    return fallbackMessage;
  }
  return msg;
}

/**
 * Ensures error responses default to `Cache-Control: no-store` while preserving
 * any caller-supplied `Cache-Control` header (case-insensitively) without
 * duplicating keys.
 */
function withDefaultNoStoreHeader(
  headers?: Record<string, string>
): Record<string, string> {
  const merged: Record<string, string> = {};
  let hasCacheControl = false;
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === 'cache-control') {
        if (typeof value === 'string' && value.trim() !== '') {
          merged[key] = value;
          hasCacheControl = true;
        }
        continue;
      }
      merged[key] = value;
    }
  }
  if (!hasCacheControl) {
    merged['Cache-Control'] = 'no-store';
  }
  return merged;
}

export function jsonApiError(
  status: number,
  fallbackMessage: string,
  err?: unknown,
  extraHeaders?: Record<string, string>
) {
  // A 5xx always answers with the fixed message: its cause is never the client's.
  const safeError =
    err && status < 500
      ? sanitizePublicApiError(err, fallbackMessage)
      : fallbackMessage;
  return NextResponse.json(
    {
      ok: false,
      error: safeError,
    },
    {
      status,
      headers: withDefaultNoStoreHeader({
        ...PUBLIC_API_CORS_HEADERS,
        ...extraHeaders,
      }),
    }
  );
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
  const template = getCategorySpecTemplate(categorySlug);
  const used: [boolean, boolean, string][] = [
    [Boolean(filters.ramGb?.length), template.ram, 'ramGb'],
    [Boolean(filters.storageGb?.length), template.storage, 'storageGb'],
    [filters.has5g === true, template.has5g, 'has5g'],
    [
      typeof filters.maxScreenSizeInch === 'number',
      template.screen,
      'compactScreen',
    ],
    [
      typeof filters.minRefreshRateHz === 'number',
      specFieldApplies(template, 'display', 'refresh_rate_hz'),
      'minRefreshHz',
    ],
    [
      filters.hasNfc === true,
      specFieldApplies(template, 'connectivity', 'nfc'),
      'hasNfc',
    ],
    [
      typeof filters.minBatteryMah === 'number',
      specFieldApplies(template, 'battery', 'capacity_mah'),
      'minBatteryMah',
    ],
    [
      typeof filters.minFastChargingW === 'number',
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
  let start = 0;
  let end = raw.length;
  while (start < end && SINGLE_WS_OR_CTRL_CHAR_RE.test(raw[start]!)) {
    start += 1;
  }
  while (end > start && SINGLE_WS_OR_CTRL_CHAR_RE.test(raw[end - 1]!)) {
    end -= 1;
  }
  return start === 0 && end === raw.length ? raw : raw.slice(start, end);
}

export function parseFiniteDecimalInput(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : Number.NaN;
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
    return Number.isFinite(parsed) ? parsed : Number.NaN;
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
    ? Math.trunc(defaultValue)
    : 0;
  const safeMin = Number.isFinite(min) ? Math.trunc(min) : 0;
  const safeMax =
    Number.isFinite(max) && max >= safeMin ? Math.trunc(max) : safeMin;
  if (typeof raw !== 'string') return safeDefault;
  const parsed = parseFiniteDecimalInput(raw);
  if (!Number.isSafeInteger(parsed)) {
    return safeDefault;
  }
  return Math.min(Math.max(parsed, safeMin), safeMax);
}

export function parseBoundedNumberParam(
  raw: string | null | undefined,
  min: number,
  max: number
): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const safeMin = Number.isFinite(min) ? min : 0;
  const safeMax = Number.isFinite(max) && max >= safeMin ? max : safeMin;
  const parsed = parseFiniteDecimalInput(raw);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }
  if (parsed < safeMin || parsed > safeMax) {
    return Math.min(Math.max(parsed, safeMin), safeMax);
  }
  return parsed;
}

export function parseBoundedStringParam(
  raw: string | null | undefined,
  maxLength: number
): string | null {
  if (typeof raw !== 'string') return null;
  const safeMaxLength =
    Number.isFinite(maxLength) && maxLength >= 1 ? Math.floor(maxLength) : 256;
  const cleaned = raw.replace(/\p{Cc}+/gu, ' ').trim();
  if (!cleaned) return null;
  const sliced =
    cleaned.length > safeMaxLength
      ? cleaned.slice(0, safeMaxLength).trim()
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
  maxVnd = 1_000_000_000
): { currentMinPrice: number; currentMaxPrice: number } {
  const safeMaxVnd =
    typeof maxVnd === 'number' && Number.isFinite(maxVnd) && maxVnd > 0
      ? Math.round(maxVnd)
      : 1_000_000_000;
  const rawMin =
    !master || typeof master !== 'object'
      ? Number.NaN
      : parseFiniteDecimalInput(master.min_price);
  const safeBestOffer =
    typeof bestOfferPrice === 'number' &&
    Number.isFinite(bestOfferPrice) &&
    bestOfferPrice > 0 &&
    bestOfferPrice <= safeMaxVnd
      ? bestOfferPrice
      : 0;
  const currentMinPrice =
    Number.isFinite(rawMin) && rawMin > 0 && rawMin <= safeMaxVnd
      ? rawMin
      : safeBestOffer;
  const rawMax =
    !master || typeof master !== 'object'
      ? Number.NaN
      : parseFiniteDecimalInput(master.max_price);
  const currentMaxPrice =
    currentMinPrice > 0 &&
    Number.isFinite(rawMax) &&
    rawMax >= currentMinPrice &&
    rawMax <= safeMaxVnd
      ? rawMax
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

// The stored min_price can be a bait-price listing; target checks use the
// lowest plausible offer instead (DOS/Rate#797, #1699).
export function withPlausibleMinPrice<T extends { min_price?: unknown }>(
  master: T,
  offers: readonly {
    price_current: number;
    availability?: OfferAvailability | null;
  }[]
): T {
  const rawMin =
    !master || typeof master !== 'object'
      ? 0
      : parseFiniteDecimalInput(master.min_price);
  const safeOffers = (Array.isArray(offers) ? offers : []).filter(
    (o) =>
      Boolean(o && typeof o === 'object' && !Array.isArray(o)) &&
      isOfferCurrent(o)
  );
  return {
    ...master,
    min_price: plausibleMinPrice(
      Number.isFinite(rawMin) && rawMin > 0 ? rawMin : 0,
      safeOffers
    ),
  };
}

function getPlausibleInStockOffers(
  offers: readonly WatchlistCandidateOffer[]
): WatchlistCandidateOffer[] {
  // A sold-out or discontinued listing is never the best offer. stock is no
  // signal: the crawlers report 0 when they read no count (DOS/Rate#1171).
  const safeOffers = (Array.isArray(offers) ? offers : []).filter(
    (o) =>
      Boolean(o && typeof o === 'object' && !Array.isArray(o)) &&
      isOfferCurrent(o)
  );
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
  const normalizeOfferPlatform = (o: WatchlistCandidateOffer): string =>
    String(o.merchant?.platform || o.platform || 'shopee')
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .toLowerCase()
      .slice(0, 32) || 'shopee';
  const platforms = Array.from(new Set(valid.map(normalizeOfferPlatform)));
  if (valid.length === 0) {
    return { bestOffer: null, offerPlatforms: platforms };
  }

  const sorted = [...valid].sort((a, b) => {
    const diff =
      parseFiniteDecimalInput(a.price_current) -
      parseFiniteDecimalInput(b.price_current);
    if (diff !== 0) return diff;
    const mallA = a.merchant?.is_official ? 1 : 0;
    const mallB = b.merchant?.is_official ? 1 : 0;
    return mallB - mallA;
  });

  const best = sorted[0]!;
  const bestPrice = parseFiniteDecimalInput(best.price_current);
  const rawOrig = parseFiniteDecimalInput(best.price_original);
  const validOrig = normalizeOfferOriginalPrice(
    bestPrice,
    Number.isFinite(rawOrig) ? rawOrig : 0
  );
  const cleanTitle = String(best.title || '')
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, 320);
  const cleanMerchantName = String(best.merchant?.name || 'Official Store')
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, 120);
  const rawBestUrl =
    typeof best.url === 'string'
      ? best.url
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .slice(0, 2048)
      : '';
  const safeBestUrl = isSafeHttpOfferUrl(rawBestUrl, 2048) ? rawBestUrl : '';
  return {
    bestOffer: {
      id: String(best.id || '')
        .replace(/\p{Cc}+/gu, '')
        .trim()
        .slice(0, 128),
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
    /\p{Cc}/u.test(trimmed)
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
  const safeMaxVnd =
    typeof input.maxVnd === 'number' &&
    Number.isFinite(input.maxVnd) &&
    input.maxVnd > 0
      ? Math.round(input.maxVnd)
      : MAX_VALID_VND_PRICE;
  const resolvedCurrency = resolveListingPriceCurrency({
    categorySlug: input.categorySlug,
    currency: input.currency,
  });
  const toPositiveBoundedPrice = (val: unknown): number => {
    const n = parseFiniteDecimalInput(val);
    if (!Number.isFinite(n) || n <= 0 || n > safeMaxVnd) return 0;
    return sanitizeCurrencyPriceValue(n, resolvedCurrency);
  };

  const queryPriceVal = toPositiveBoundedPrice(input.queryPrice);
  const matchedOfferPriceVal = toPositiveBoundedPrice(
    input.matchedOfferPriceCurrent
  );
  const observedPrice =
    queryPriceVal ||
    matchedOfferPriceVal ||
    toPositiveBoundedPrice(input.masterMinPrice) ||
    0;

  const rawOrigCandidate =
    input.queryOriginalPrice ??
    ((input.queryPrice === null || input.queryPrice === undefined) &&
    matchedOfferPriceVal > 0
      ? input.matchedOfferPriceOriginal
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
    if (uniqueSlugs.length >= maxSlugs) break;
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
    if (uniqueSlugs.length >= maxSlugs) break;
  }
  return uniqueSlugs;
}

export interface SlidingWindowRateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  maxBuckets?: number;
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
    const safeOpts =
      options && typeof options === 'object'
        ? options
        : ({} as SlidingWindowRateLimiterOptions);
    const rawWindowMs = parseFiniteDecimalInput(safeOpts.windowMs);
    this.windowMs =
      Number.isFinite(rawWindowMs) && rawWindowMs >= 1_000
        ? Math.min(86_400_000, Math.floor(rawWindowMs))
        : 60_000;
    const rawMaxRequests = parseFiniteDecimalInput(safeOpts.maxRequests);
    this.maxRequests =
      Number.isFinite(rawMaxRequests) && rawMaxRequests >= 1
        ? Math.min(100_000, Math.floor(rawMaxRequests))
        : 30;
    const rawMaxBuckets = parseFiniteDecimalInput(safeOpts.maxBuckets ?? 2_000);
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

  public allow(clientKey: string, now = Date.now()): boolean {
    const safeNow =
      typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    const normalizedKey =
      (typeof clientKey === 'string'
        ? clientKey
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .slice(0, 128)
        : '') || 'anon';
    const existing = this.buckets.get(normalizedKey);
    if (existing && safeNow < existing.windowResetAt) {
      if (existing.count >= this.maxRequests) {
        return false;
      }
      existing.count += 1;
      this.buckets.delete(normalizedKey);
      this.buckets.set(normalizedKey, existing);
      return true;
    }

    if (existing) {
      this.buckets.delete(normalizedKey);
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
      count: 1,
      windowResetAt: safeNow + this.windowMs,
    });
    return true;
  }
}

export function extractClientRateLimitKey(
  headers: Pick<Headers, 'get'> | null | undefined
): string {
  if (!headers || typeof headers.get !== 'function') return 'anon';
  const sanitizeIpCandidate = (raw: string | null | undefined): string => {
    if (typeof raw !== 'string') return '';
    return raw
      .replace(/\p{Cc}+/gu, '')
      .replace(/\s+/g, '')
      .slice(0, 128);
  };
  // On Vercel, the platform-set client IP first (a client cannot set it
  // there); anywhere else that header is ordinary client input and ignored
  // (DOS/Rate#1307).
  if (process.env.VERCEL === '1') {
    const platformIp = sanitizeIpCandidate(
      headers.get('x-vercel-forwarded-for')?.split(',')[0]
    );
    if (platformIp) return platformIp;
  }
  const forwardedFor = headers.get('x-forwarded-for');
  if (forwardedFor) {
    const firstIp = sanitizeIpCandidate(forwardedFor.split(',')[0]);
    if (firstIp) return firstIp;
  }
  const realIp = sanitizeIpCandidate(headers.get('x-real-ip'));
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

/**
 * A request's JSON body, read up to `maxBytes` (DOS/Rate#1308): a larger body
 * (by Content-Length, or by what is actually sent) is `tooLarge` and is not
 * read further; a body that is no JSON is `value: null`.
 */
export async function readBoundedJsonBody(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES
): Promise<{ tooLarge: true } | { tooLarge: false; value: unknown }> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { tooLarge: true };
  }
  if (!request.body) return { tooLarge: false, value: null };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { tooLarge: true };
    }
    chunks.push(value);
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

/** The 413 a write route answers for a body over `MAX_JSON_BODY_BYTES`. */
export function payloadTooLargeResponse(
  headers: Record<string, string>
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Request body too large', code: 'PAYLOAD_TOO_LARGE' },
    { status: 413, headers: withDefaultNoStoreHeader(headers) }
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
  retryAfterSeconds = 60
): NextResponse {
  return NextResponse.json(
    { ok: false, error: message, code: 'RATE_LIMIT_EXCEEDED' },
    {
      status: 429,
      headers: withDefaultNoStoreHeader({
        ...headers,
        'Retry-After': String(retryAfterSeconds),
        'Access-Control-Expose-Headers': 'Retry-After',
      }),
    }
  );
}

/** The 429 the inspection routes answer past `inspectRateLimiter`. */
export function inspectRateLimitResponse(
  headers: Record<string, string>
): NextResponse {
  return rateLimitExceededResponse(
    'Rate limit exceeded. Maximum 30 inspections per minute.',
    headers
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
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return null;
  }
  const body = rawBody as Record<string, unknown>;
  let voteType: ReviewVoteAction | null = null;
  const rawAction =
    typeof body.voteType === 'string'
      ? body.voteType
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : typeof body.vote === 'string'
        ? body.vote
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .toLowerCase()
        : null;

  if (
    rawAction &&
    VALID_REVIEW_VOTE_ACTIONS.has(rawAction as ReviewVoteAction)
  ) {
    voteType = rawAction as ReviewVoteAction;
  } else if (rawAction === null && typeof body.helpful === 'boolean') {
    voteType = body.helpful ? 'up' : 'down';
  }

  if (!voteType) {
    return null;
  }

  // `reportReason` wins over the legacy `reason`; null and undefined count as
  // absent, anything else must be a known reason.
  const providedReason =
    body.reportReason !== undefined && body.reportReason !== null
      ? body.reportReason
      : body.reason;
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

/**
 * Parses and validates a 1v1 versus pair (`?pair=<slugA>-vs-<slugB>` or `?slugA=...&slugB=...`).
 * Rejects missing, identical, overlong (`> 120` chars per slug), or malformed product/Item slugs (`null`).
 */
export function parseVersusQueryParams(
  searchParams: Pick<URLSearchParams, 'get'>,
  maxSlugLength = 120,
  keepCase = false
): [string, string] | null {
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

  const rawPairParam = searchParams.get('pair');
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

  const rawA = searchParams.get('slugA') ?? searchParams.get('a') ?? '';
  const rawB = searchParams.get('slugB') ?? searchParams.get('b') ?? '';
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
  const hideFakeRaw = searchParams.get('hideFake');
  const cleanedHideFake =
    typeof hideFakeRaw === 'string'
      ? trimEdgeControlAndWhitespace(hideFakeRaw).toLowerCase()
      : '';
  const hideFake = cleanedHideFake === '1' || cleanedHideFake === 'true';

  const rawStar = searchParams.get('star');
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

  const rawLimit = searchParams.get('limit');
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

  const rawCursor = searchParams.get('cursor');
  let cursor: ReviewKeysetCursor | null = null;
  if (rawCursor != null && trimEdgeControlAndWhitespace(rawCursor) !== '') {
    const parsedCursor = parseReviewCursor(rawCursor);
    if (!parsedCursor || !isReviewCursorInBounds(parsedCursor)) {
      return null;
    }
    cursor = parsedCursor;
  }

  const rawMasterId =
    searchParams.get('masterProductId') ?? searchParams.get('productId');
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

  const rawSlug = searchParams.get('slug');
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
  const safeMaxBrands =
    typeof maxBrands === 'number' &&
    Number.isFinite(maxBrands) &&
    maxBrands >= 1
      ? Math.min(50, Math.floor(maxBrands))
      : 15;
  const rawCategory = searchParams.get('category');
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
    searchParams.get('brands') || searchParams.get('brand'),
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
    parseOptionalVndPriceParam(searchParams.get('minPrice')) ?? undefined;
  const maxPrice =
    parseOptionalVndPriceParam(searchParams.get('maxPrice')) ?? undefined;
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
  let provinceCode: string | null = null;
  if (typeof raw.province === 'string') {
    const trimmed = trimEdgeControlAndWhitespace(raw.province);
    if (trimmed.length > 0) {
      const cleaned = sanitizePlaceAdminCode(trimmed.toLowerCase());
      if (!cleaned) {
        return { ok: false, error: 'Invalid province parameter' };
      }
      provinceCode = cleaned;
    }
  }

  let districtCode: string | null = null;
  if (typeof raw.district === 'string') {
    const trimmed = trimEdgeControlAndWhitespace(raw.district);
    if (trimmed.length > 0) {
      const cleaned = sanitizePlaceAdminCode(trimmed.toLowerCase());
      if (!cleaned) {
        return { ok: false, error: 'Invalid district parameter' };
      }
      districtCode = cleaned;
    }
  }

  let sectorSlug: string | null = null;
  if (typeof raw.sector === 'string') {
    const trimmed = trimEdgeControlAndWhitespace(raw.sector);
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
  if (typeof raw.bankType === 'string') {
    const trimmed = trimEdgeControlAndWhitespace(raw.bankType);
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
  if (!filters.provinceCode && !filters.sectorSlug && !filters.bankType) {
    return undefined;
  }

  const readPlaceIds =
    deps?.getPlaceItemIdsByLocation ?? getPlaceItemIdsByLocation;
  const readChainIds = deps?.getChainItemIdsBySector ?? getChainItemIdsBySector;
  const readBankIds = deps?.getBankItemIdsByType ?? getBankItemIdsByType;

  const locationIdsPromise: Promise<string[] | undefined> = filters.provinceCode
    ? isPlaceCategorySlug(categorySlug)
      ? readPlaceIds(categorySlug, filters.provinceCode, filters.districtCode)
      : Promise.all(
          ALL_PLACE_CATEGORY_SLUGS.map((placeCategory) =>
            readPlaceIds(
              placeCategory,
              filters.provinceCode!,
              filters.districtCode
            )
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

  const sectorIdsPromise: Promise<string[] | undefined> = filters.sectorSlug
    ? readChainIds(filters.sectorSlug)
    : Promise.resolve(undefined);

  const bankTypeIdsPromise: Promise<string[] | undefined> = filters.bankType
    ? readBankIds(filters.bankType)
    : Promise.resolve(undefined);

  const [locationIds, sectorIds, bankTypeIds] = await Promise.all([
    locationIdsPromise,
    sectorIdsPromise,
    bankTypeIdsPromise,
  ]);
  return intersectItemIdFilters(locationIds, sectorIds, bankTypeIds);
}
