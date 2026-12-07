/**
 * Whether a published model can be bought in Vietnam now, from data the site
 * already has (DOS/Rate#1188). A model with no in-stock listing used to show
 * "0 ₫" on its card and no reason on its page.
 */
export type SaleState =
  | 'on_sale'
  | 'sold_out'
  | 'discontinued'
  | 'coming_soon'
  | 'not_listed'
  | 'no_stock';

export const SALE_STATES: readonly SaleState[] = Object.freeze([
  'on_sale',
  'sold_out',
  'discontinued',
  'coming_soon',
  'not_listed',
  'no_stock',
]);

/** Values JOY can set in `master_products.metadata.vn_sale_state`. */
const CURATED_STATES: ReadonlySet<string> = new Set<SaleState>([
  'discontinued',
  'coming_soon',
]);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

// GSMArena-style launch status, e.g. "Discontinued" or "Coming soon. Exp.
// release 2026, Q4".
const DISCONTINUED_STATUS_RE = /\b(?:discontinued|cancell?ed)\b/i;
// "Announced" is left out: free-text statuses say "Announced 2024,
// available" for models long on sale.
const COMING_STATUS_RE = /\b(?:coming soon|rumou?red)\b/i;
// Unpaired UTF-16 surrogate halves (stateless regex for .test(), /g strictly for .replace()).
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export interface SaleStateInput {
  /** The lowest plausible in-stock price; 0 or less when none. */
  minPrice: number | null | undefined;
  /**
   * Linked listings, in stock or not; undefined when unknown, as for a
   * master row, whose `merchant_count` counts in-stock stores only.
   */
  listingCount?: number;
  metadata?: unknown;
  /** `specifications.availability.status`. */
  availabilityStatus?: unknown;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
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
  if (proto === Object.prototype || proto === null) {
    return true;
  }
  if (typeof proto === 'object') {
    try {
      return (
        Object.getPrototypeOf(proto) === Object.prototype &&
        !Object.hasOwn(proto, 'constructor')
      );
    } catch {
      return false;
    }
  }
  return false;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (Set.prototype.has.call(UNSAFE_KEYS, key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

const MAX_PRICE_STRING_LENGTH = 64;
const MAX_AVAILABILITY_STATUS_LENGTH = 512;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;

function readSafeFinitePrice(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (
    typeof value === 'string' &&
    value.length <= MAX_PRICE_STRING_LENGTH &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    !HAS_CONTROL_CHAR_RE.test(value)
  ) {
    const trimmed = value.trim();
    if (!trimmed || RADIX_PREFIX_RE.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? normalizeZero(parsed) : null;
  }
  return null;
}

function readSafeListingCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const normalized = normalizeZero(value);
  return normalized >= 0 ? normalized : undefined;
}

function curatedState(metadata: unknown): SaleState | null {
  if (!isPlainRecord(metadata)) return null;
  const value = ownProp(metadata, 'vn_sale_state');
  return typeof value === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    Set.prototype.has.call(CURATED_STATES, value)
    ? (value as SaleState)
    : null;
}

function resolveSaleState(
  rawMinPrice: unknown,
  rawListingCount: unknown,
  metadata: unknown,
  availabilityStatus: unknown
): SaleState {
  const minPrice = readSafeFinitePrice(rawMinPrice);
  if (minPrice !== null && minPrice > 0) return 'on_sale';

  const curated = curatedState(metadata);
  if (curated) return curated;

  const listingCount = readSafeListingCount(rawListingCount);
  if (listingCount !== undefined && listingCount > 0) return 'sold_out';

  const status =
    typeof availabilityStatus === 'string'
      ? availabilityStatus
          .slice(0, MAX_AVAILABILITY_STATUS_LENGTH)
          .replace(LONE_SURROGATE_RE, '')
      : '';
  if (DISCONTINUED_STATUS_RE.test(status)) return 'discontinued';
  if (COMING_STATUS_RE.test(status)) return 'coming_soon';

  return listingCount === 0 ? 'not_listed' : 'no_stock';
}

/**
 * In order:
 * - `on_sale`: an in-stock price exists.
 * - the curated `metadata.vn_sale_state` (`discontinued`, `coming_soon`).
 * - `sold_out`: stores list it, none has stock.
 * - the launch status: `discontinued`, `coming_soon`.
 * - `not_listed` when no store lists it, `no_stock` when that is unknown.
 */
export function masterSaleState(input: SaleStateInput): SaleState {
  if (!isPlainRecord(input)) return 'no_stock';
  return resolveSaleState(
    ownProp(input, 'minPrice'),
    ownProp(input, 'listingCount'),
    ownProp(input, 'metadata'),
    ownProp(input, 'availabilityStatus')
  );
}

/** The `saleState` locale key for a state other than `on_sale`. */
export function saleStateLabelKey(
  state: Exclude<SaleState, 'on_sale'>
): 'soldOut' | 'discontinued' | 'comingSoon' | 'notListed' | 'noStock' {
  switch (state) {
    case 'sold_out':
      return 'soldOut';
    case 'discontinued':
      return 'discontinued';
    case 'coming_soon':
      return 'comingSoon';
    case 'not_listed':
      return 'notListed';
    default:
      return 'noStock';
  }
}

/**
 * The listing count `masterSaleState` may rely on: unknown while some listing
 * is in stock, since the stored price counts crawled, priced listings only and
 * "sold out" would then contradict the offer table.
 */
export function listingCountForSaleState(
  listings: number,
  inStockListings: number
): number | undefined {
  if (
    typeof inStockListings !== 'number' ||
    !Number.isFinite(inStockListings) ||
    inStockListings < 0
  ) {
    return undefined;
  }
  if (normalizeZero(inStockListings) > 0) return undefined;
  if (
    typeof listings !== 'number' ||
    !Number.isFinite(listings) ||
    listings < 0
  ) {
    return undefined;
  }
  return normalizeZero(listings);
}

/**
 * `masterSaleState` read from a master product row, which carries no count of
 * sold-out listings; pass `listingCount` when the listings are at hand.
 */
export function saleStateOfMaster(
  master: {
    min_price?: number | null;
    metadata?: unknown;
    specifications?: unknown;
  },
  listingCount?: number
): SaleState {
  if (!isPlainRecord(master)) return 'no_stock';
  const rawSpecs = ownProp(master, 'specifications');
  const rawAvailability = isPlainRecord(rawSpecs)
    ? ownProp(rawSpecs, 'availability')
    : undefined;
  const availabilityStatus = isPlainRecord(rawAvailability)
    ? ownProp(rawAvailability, 'status')
    : undefined;

  return resolveSaleState(
    ownProp(master, 'min_price'),
    listingCount,
    ownProp(master, 'metadata'),
    availabilityStatus
  );
}
