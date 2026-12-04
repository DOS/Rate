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
import { isObservationStale, plausibleMinPrice } from '@repo/shared-data/rules';
import { MAX_VALID_VND_PRICE } from './rate-domain-core';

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

function toStoredPrice(raw: unknown): number {
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  return Number.isFinite(n) && n > 0 && n <= MAX_VALID_VND_PRICE ? n : 0;
}

export function productMarketStats(
  product: {
    min_price?: unknown;
    max_price?: unknown;
    merchant_count?: unknown;
  } | null
): ProductMarketStats {
  const minPrice = toStoredPrice(product?.min_price);
  const storedMax = toStoredPrice(product?.max_price);
  const rawCount = Number(product?.merchant_count);
  // A stored price has at least one seller, even with a stale or null count.
  const sellerCount =
    minPrice > 0
      ? Number.isFinite(rawCount) && rawCount >= 1
        ? Math.min(Math.floor(rawCount), 100_000)
        : 1
      : 0;
  return {
    minPrice,
    maxPrice: minPrice > 0 ? Math.max(minPrice, storedMax) : 0,
    sellerCount,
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
  return (
    offer?.availability === 'out_of_stock' ||
    offer?.availability === 'discontinued'
  );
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
  return (
    !isOfferUnavailable(offer) &&
    isObservationStale(offer?.observed_at, offer?.platform, now)
  );
}

/** In stock and recently observed: the offers the min price, seller count and best price count. */
export function isOfferCurrent(
  offer: OfferFreshnessInput,
  now: number = Date.now()
): boolean {
  return !isOfferUnavailable(offer) && !isOfferStale(offer, now);
}

/**
 * The stored stats, minus stale offers. The database rolls the stats up without
 * an age limit until the DOS-Me change in
 * `Docs/Proposals/2026-12-03-offer-freshness-market-stats.md` lands, so the page
 * recomputes them from its own current offers whenever at least one in-stock offer
 * is stale. With no stale offer the stored stats are returned as they are, so every
 * product whose listings are all fresh reads the same figures as before.
 */
export function freshMarketStats(
  stored: ProductMarketStats,
  offers: readonly (OfferFreshnessInput & {
    price_current: number;
    merchant?: { id?: string | null } | null;
  })[],
  now: number = Date.now()
): ProductMarketStats {
  if (!offers.some((o) => isOfferStale(o, now))) return stored;
  const current = offers.filter(
    (o) => isOfferCurrent(o, now) && toStoredPrice(o.price_current) > 0
  );
  const prices = current.map((o) => toStoredPrice(o.price_current));
  if (prices.length === 0) return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  const minPrice = plausibleMinPrice(0, current);
  if (minPrice <= 0) return { minPrice: 0, maxPrice: 0, sellerCount: 0 };
  const merchants = new Set(
    current.map((o, i) => o.merchant?.id ?? `offer:${i}`)
  );
  return {
    minPrice,
    maxPrice: Math.max(minPrice, ...prices),
    sellerCount: merchants.size,
  };
}
