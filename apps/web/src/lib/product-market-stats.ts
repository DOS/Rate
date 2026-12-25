/**
 * One source of truth for a product's "from" price, price range and seller
 * count (DOS/Rate#1141): the stored master stats. The database writes them in
 * rate.refresh_master_market_stats from crawled, in-stock listings, without
 * bait prices (DOS/Rate#802), and the catalogue cards, compare, versus, the
 * catalogue search and sort and the public API all read them. The product
 * page, its metadata and its JSON-LD read them through this helper too.
 *
 * The product page's offer list is not that source: it also holds sold-out
 * and discontinued listings at their last price, so computing from it showed
 * a lower price and more sellers than every other page.
 */
import {
  IMPLAUSIBLY_LOW_RATIO,
  MIN_OFFERS_FOR_OUTLIER,
  isNonNewListingTitle,
  isObservationStale,
  plausibleMinPrice,
} from '@repo/shared-data/rules';
import { MAX_VALID_VND_PRICE } from './category-entity-slugs';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
} from './client-guards';

export interface ProductMarketStats {
  /** Lowest price of an in-stock listing, 0 when none is known. */
  minPrice: number;
  /** Highest price of an in-stock listing, never below minPrice. */
  maxPrice: number;
  /** Distinct merchants with a priced in-stock listing. */
  sellerCount: number;
}

/** Listing states rate.products.availability can hold. */
export type OfferAvailability = 'in_stock' | 'out_of_stock' | 'discontinued';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const MAX_ARRAY_SCAN = 5_000;
const MAX_STRING_LEN = 256;
const MAX_RAW_NUMBER_LEN = 64;
const NON_DECIMAL_RADIX_RE = /^[+-]?0[xbo]/i;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function readDenseOwnArray(raw: unknown, maxItems = MAX_ARRAY_SCAN): unknown[] {
  if (!safeIsArray(raw)) return [];
  let length: number;
  try {
    length = raw.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(length) || length <= 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const items: unknown[] = [];
  for (let i = 0; i < keys.length && items.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(items, raw[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return items;
}

function readSafeString(raw: unknown): string | null {
  return typeof raw === 'string' &&
    raw.length <= MAX_STRING_LEN &&
    !HAS_LONE_SURROGATE_RE.test(raw)
    ? raw
    : null;
}

function parseStrictFiniteNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : NaN;
  }
  if (typeof raw === 'string') {
    if (
      raw.length > MAX_RAW_NUMBER_LEN ||
      HAS_LONE_SURROGATE_RE.test(raw) ||
      CONTROL_CHAR_RE.test(raw)
    ) {
      return NaN;
    }
    const trimmed = raw.trim();
    if (
      trimmed === '' ||
      trimmed.length > 32 ||
      NON_DECIMAL_RADIX_RE.test(trimmed)
    ) {
      return NaN;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) ? normalizeZero(n) : NaN;
  }
  return NaN;
}

function toStoredPrice(raw: unknown): number {
  const n = parseStrictFiniteNumber(raw);
  return Number.isFinite(n) && n > 0 && n <= MAX_VALID_VND_PRICE ? n : 0;
}

function fallbackPlausibleMinPrice(prices: readonly number[]): number {
  const sorted: number[] = [];
  for (let i = 0; i < prices.length; i += 1) {
    const p = prices[i]!;
    if (Number.isFinite(p) && p > 0 && p <= MAX_VALID_VND_PRICE) {
      appendItem(sorted, p);
    }
  }
  const m = sorted.length;
  if (m === 0) return 0;
  sorted.sort((a, b) => a - b);
  if (m < MIN_OFFERS_FOR_OUTLIER) {
    return normalizeZero(sorted[0]!);
  }
  const lowerMedianIndex = Math.floor((m - 2) / 2);
  for (let k = 0; k < m; k += 1) {
    const reference =
      sorted[lowerMedianIndex < k ? lowerMedianIndex : lowerMedianIndex + 1]!;
    if (sorted[k]! >= reference * IMPLAUSIBLY_LOW_RATIO) {
      return normalizeZero(sorted[k]!);
    }
  }
  return 0;
}

function resolvePlausibleMinPrice(
  currentForMin: readonly { price_current: number }[],
  currentPrices: readonly number[]
): number {
  let rawMin: number;
  try {
    rawMin = plausibleMinPrice(0, currentForMin);
  } catch {
    rawMin = fallbackPlausibleMinPrice(currentPrices);
  }
  return typeof rawMin === 'number' &&
    Number.isFinite(rawMin) &&
    rawMin > 0 &&
    rawMin <= MAX_VALID_VND_PRICE
    ? normalizeZero(rawMin)
    : 0;
}

export function productMarketStats(
  product: {
    min_price?: unknown;
    max_price?: unknown;
    merchant_count?: unknown;
  } | null
): ProductMarketStats {
  if (!isPlainRecord(product)) {
    return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  }
  const minPrice = toStoredPrice(ownProp(product, 'min_price'));
  const storedMax = toStoredPrice(ownProp(product, 'max_price'));
  const rawCount = parseStrictFiniteNumber(ownProp(product, 'merchant_count'));
  // A stored price has at least one seller, even with a stale or null count.
  const sellerCount =
    minPrice > 0
      ? Number.isFinite(rawCount) && rawCount >= 1
        ? Math.min(Math.floor(rawCount), 100_000)
        : 1
      : 0;
  return {
    minPrice: normalizeZero(minPrice),
    maxPrice: minPrice > 0 ? normalizeZero(Math.max(minPrice, storedMax)) : 0,
    sellerCount: normalizeZero(sellerCount),
  };
}

/**
 * Whether the retailer last reported the listing as not buyable. Such a
 * listing keeps its last price but is not counted in the stored stats. An
 * unknown availability (not read) counts as in stock, as the database's
 * default does.
 */
export function isOfferUnavailable(offer: {
  availability?: OfferAvailability | null;
}): boolean {
  const availability = ownProp(offer, 'availability');
  return availability === 'out_of_stock' || availability === 'discontinued';
}

export function toOfferAvailability(raw: unknown): OfferAvailability | null {
  return raw === 'in_stock' || raw === 'out_of_stock' || raw === 'discontinued'
    ? raw
    : null;
}

/** What an offer needs for the freshness check (DOS/Rate#2531). */
export interface OfferFreshnessInput {
  availability?: OfferAvailability | null;
  platform?: string | null;
  /** ISO time the crawler last observed the listing (`rate.products.last_crawled_at`). */
  observed_at?: string | null;
}

/**
 * Whether an in-stock offer was last observed longer ago than its platform's
 * threshold (14 days by default, `OFFER_STALE_AFTER_DAYS_BY_PLATFORM` for a
 * slower one). Its last price is kept on the offer table with its date and a
 * "price may be out of date" label, but it is not counted as current. A sold-out
 * offer is not stale, it is unavailable; an offer with no known observation time
 * is not stale either, as unknown counts as in stock.
 */
export function isOfferStale(
  offer: OfferFreshnessInput,
  now: number = Date.now()
): boolean {
  if (
    !isPlainRecord(offer) ||
    typeof now !== 'number' ||
    !Number.isFinite(now)
  ) {
    return false;
  }
  if (isOfferUnavailable(offer)) return false;
  const observedAt = readSafeString(ownProp(offer, 'observed_at'));
  const platform = readSafeString(ownProp(offer, 'platform'));
  try {
    return isObservationStale(observedAt, platform, normalizeZero(now));
  } catch {
    return false;
  }
}

/** In stock and recently observed: the offers the min price, seller count and best price count. */
export function isOfferCurrent(
  offer: OfferFreshnessInput,
  now: number = Date.now()
): boolean {
  if (!isPlainRecord(offer)) return false;
  return !isOfferUnavailable(offer) && !isOfferStale(offer, now);
}

/**
 * Whether a listing title indicates an already-activated, like-new, open-box,
 * refurbished, or used unit (DOS/Rate#4818 defense in depth). Such listings
 * must not set the product's "from" price, cheapest seller highlight, or
 * cross-store spread even before re-ingest removes them.
 */
export function isOfferNonNew(
  offer: { title?: unknown } | null | undefined
): boolean {
  const title = ownProp(offer, 'title');
  if (typeof title !== 'string' || title.trim().length === 0) return false;
  try {
    return isNonNewListingTitle(title);
  } catch {
    return false;
  }
}

/**
 * The stored stats, minus stale and non-new/already-activated offers. The
 * database rolls the stats up without an age limit until the DOS-Me change in
 * `Docs/Proposals/2026-12-03-offer-freshness-market-stats.md` lands, and may
 * also retain legacy non-new rows until crawlers re-ingest them
 * (DOS/Rate#4818). The page recomputes stats from its own current new offers
 * whenever at least one in-stock offer is stale or non-new. With no stale or
 * non-new offer the stored stats are returned as they are, so every product
 * whose listings are all fresh and new reads the same figures as before.
 */
export function freshMarketStats(
  stored: ProductMarketStats,
  offers: readonly (OfferFreshnessInput & {
    title?: unknown;
    price_current: number;
    merchant?: { id?: string | null } | null;
  })[],
  now: number = Date.now()
): ProductMarketStats {
  const fallbackStored: ProductMarketStats = isPlainRecord(stored)
    ? stored
    : { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  const denseOffers = readDenseOwnArray(offers);
  let needsRecompute = false;
  for (let i = 0; i < denseOffers.length; i += 1) {
    const candidate = denseOffers[i];
    if (
      isPlainRecord(candidate) &&
      (isOfferStale(candidate, now) ||
        (!isOfferUnavailable(candidate) && isOfferNonNew(candidate)))
    ) {
      needsRecompute = true;
      break;
    }
  }
  if (!needsRecompute) return fallbackStored;

  const currentForMin: { price_current: number }[] = [];
  const currentPrices: number[] = [];
  const merchants = new Set<string>();
  for (let i = 0; i < denseOffers.length; i += 1) {
    const candidate = denseOffers[i];
    if (
      !isPlainRecord(candidate) ||
      !isOfferCurrent(candidate, now) ||
      isOfferNonNew(candidate)
    ) {
      continue;
    }
    const price = toStoredPrice(ownProp(candidate, 'price_current'));
    if (price <= 0) continue;
    const idx = currentForMin.length;
    appendItem(currentForMin, { price_current: price });
    appendItem(currentPrices, price);
    const merchant = ownProp(candidate, 'merchant');
    const merchantId = readSafeString(
      isPlainRecord(merchant) ? ownProp(merchant, 'id') : undefined
    );
    merchants.add(merchantId ?? `offer:${idx}`);
  }
  if (currentPrices.length === 0) {
    return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  }
  const minPrice = resolvePlausibleMinPrice(currentForMin, currentPrices);
  if (minPrice <= 0) return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  let maxPrice = minPrice;
  for (let i = 0; i < currentPrices.length; i += 1) {
    const price = currentPrices[i]!;
    if (price > maxPrice) maxPrice = price;
  }
  return {
    minPrice,
    maxPrice: normalizeZero(maxPrice),
    sellerCount: merchants.size,
  };
}
