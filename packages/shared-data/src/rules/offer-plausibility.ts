/**
 * Bait-price detection (DOS/Rate#797). A listing far below what every other
 * store asks for the same model is almost never a real deal: it is a
 * counterfeit, an accessory or a bait listing. Such offers must not set a
 * product's "from" price or the deal radar's market floor.
 *
 * The database applies the same rule to rate.master_products.min_price in
 * rate.refresh_master_market_stats (DOS-Me migration
 * 20261024060000_rate_master_min_price_plausible.sql): change both together.
 */
import { MAX_VALID_VND_PRICE } from './price-limits.js';

/** An offer below this share of the other offers' median is implausible. */
export const IMPLAUSIBLY_LOW_RATIO = 0.4;
/** Fewer offers than this are too few to call one an outlier. */
export const MIN_OFFERS_FOR_OUTLIER = 3;
/** Maximum plausible VND listing price: the shared 1B VND ceiling. */
export const MAX_PLAUSIBLE_VND_PRICE = MAX_VALID_VND_PRICE;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeOwnProp(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function safeOwnIndex<T>(arr: readonly T[], index: number): T | undefined {
  try {
    return Object.hasOwn(arr, index) ? arr[index] : undefined;
  } catch {
    return undefined;
  }
}

function toSafePlausiblePrice(raw: unknown): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') return NaN;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return NaN;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 && n <= MAX_PLAUSIBLE_VND_PRICE
      ? n
      : NaN;
  }
  return Number.isFinite(raw) && raw > 0 && raw <= MAX_PLAUSIBLE_VND_PRICE
    ? raw
    : NaN;
}

function isValidPlausiblePrice(price: unknown): price is number {
  return (
    typeof price === 'number' &&
    Number.isFinite(price) &&
    price > 0 &&
    price <= MAX_PLAUSIBLE_VND_PRICE
  );
}

/**
 * Indexes of the prices that are implausibly low against the lower median of
 * the other prices: the lower median, so one overpriced listing cannot pull
 * the reference up and hide a real deal. Non-positive or non-finite prices
 * are ignored, never flagged. Sorts once: O(n log n).
 */
export function implausiblyLowIndexes(prices: readonly number[]): Set<number> {
  if (!Array.isArray(prices)) return new Set<number>();
  const len = safeArrayLength(prices);
  const sorted: { price: number; index: number }[] = [];
  for (let index = 0; index < len; index++) {
    const price = toSafePlausiblePrice(safeOwnIndex(prices, index));
    if (isValidPlausiblePrice(price)) {
      sorted.push({ price, index });
    }
  }
  sorted.sort((a, b) => a.price - b.price);
  const flagged = new Set<number>();
  const m = sorted.length;
  if (m < MIN_OFFERS_FOR_OUTLIER) return flagged;
  // Lower median of the m - 1 others: position L of the others, which is
  // position L of the sorted list before k and L + 1 from k on.
  const L = Math.floor((m - 2) / 2);
  for (let k = 0; k < m; k++) {
    const reference = sorted[L < k ? L : L + 1]!.price;
    if (sorted[k]!.price < reference * IMPLAUSIBLY_LOW_RATIO) {
      flagged.add(sorted[k]!.index);
    }
  }
  return flagged;
}

/**
 * Whether a price seen outside the offer list (a shopper's page, an inspect
 * query) is implausibly low against the lower median of the given offers.
 * Needs at least two priced offers to compare with.
 */
export function isImplausiblyLowPrice(
  price: number,
  offers: readonly { price_current: number }[]
): boolean {
  const numPrice = toSafePlausiblePrice(price);
  if (!isValidPlausiblePrice(numPrice) || !Array.isArray(offers)) return false;
  const len = safeArrayLength(offers);
  const sorted: number[] = [];
  for (let i = 0; i < len; i++) {
    const item = safeOwnIndex(offers, i);
    if (!isPlainRecord(item)) continue;
    const p = toSafePlausiblePrice(safeOwnProp(item, 'price_current'));
    if (isValidPlausiblePrice(p)) {
      sorted.push(p);
    }
  }
  sorted.sort((a, b) => a - b);
  if (sorted.length < MIN_OFFERS_FOR_OUTLIER - 1) return false;
  const lowerMedian = sorted[Math.floor((sorted.length - 1) / 2)]!;
  return numPrice < lowerMedian * IMPLAUSIBLY_LOW_RATIO;
}

/** The offers minus the implausibly low ones, in their original order. */
export function plausibleOffers<T extends { price_current: number }>(
  offers: readonly T[]
): T[] {
  if (!Array.isArray(offers)) return [];
  const len = safeArrayLength(offers);
  const prices: number[] = new Array<number>(len);
  const entries: { item: T; index: number }[] = [];
  for (let i = 0; i < len; i++) {
    const item = safeOwnIndex(offers, i);
    if (!isPlainRecord(item)) {
      prices[i] = NaN;
      continue;
    }
    prices[i] = toSafePlausiblePrice(safeOwnProp(item, 'price_current'));
    entries.push({ item: item as unknown as T, index: i });
  }
  const flagged = implausiblyLowIndexes(prices);
  const out: T[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!flagged.has(entry.index)) {
      out.push(entry.item);
    }
  }
  return out;
}

function trimOfferString(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\p{Cc}+/gu, '').trim() : '';
}

function cleanOfferId(raw: unknown): string {
  const id = trimOfferString(raw);
  if (
    !id ||
    !/^[a-zA-Z0-9:._-]{1,256}$/.test(id) ||
    !/[a-zA-Z0-9]/.test(id) ||
    /^[.:]|[.:]$/.test(id) ||
    id.includes('..') ||
    id.includes('::') ||
    /^(?:0+|null|undefined|nan|infinity|-infinity|true|false|__proto__|constructor|prototype|tostring|valueof)$/i.test(
      id
    )
  ) {
    return '';
  }
  return id;
}

function isNativeSet(value: unknown): value is ReadonlySet<string> {
  if (value === null || typeof value !== 'object') return false;
  try {
    Set.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function hasSetLookup(
  flaggedIds: ReadonlySet<string> | null | undefined
): flaggedIds is ReadonlySet<string> {
  if (flaggedIds === null || typeof flaggedIds !== 'object') return false;
  if (isNativeSet(flaggedIds)) return true;
  try {
    return (
      Object.hasOwn(flaggedIds, 'has') &&
      typeof (flaggedIds as { has?: unknown }).has === 'function'
    );
  } catch {
    return false;
  }
}

function safeSetHas(
  flaggedIds: ReadonlySet<string> | null | undefined,
  id: string
): boolean {
  if (!id || flaggedIds === null || typeof flaggedIds !== 'object') {
    return false;
  }
  try {
    if (isNativeSet(flaggedIds)) {
      return Set.prototype.has.call(flaggedIds, id);
    }
    if (
      Object.hasOwn(flaggedIds, 'has') &&
      typeof (flaggedIds as { has?: unknown }).has === 'function'
    ) {
      return Boolean((flaggedIds as ReadonlySet<string>).has(id));
    }
  } catch {
    return false;
  }
  return false;
}

interface PrecomputedReferenceBait {
  length: number;
  flaggedObjects: WeakSet<object>;
  nonFlaggedObjects: WeakSet<object>;
  naturalBaitIds: Set<string>;
  presentCanonicalIds: Set<string>;
  presentTrimmedIds: Set<string>;
  flaggedTrimmedIds: Set<string>;
  plausibleCutoff: number;
}

const referenceBaitCache = new WeakMap<
  readonly unknown[],
  PrecomputedReferenceBait
>();

function getPrecomputedReferenceBait(
  referenceOffers: readonly { id?: string | null; price_current: number }[]
): PrecomputedReferenceBait {
  const len = safeArrayLength(referenceOffers);
  const cached = referenceBaitCache.get(referenceOffers);
  if (cached && cached.length === len) return cached;

  const prices: number[] = new Array<number>(len);
  const items: (Record<string, unknown> | undefined)[] = new Array<
    Record<string, unknown> | undefined
  >(len);
  for (let i = 0; i < len; i++) {
    const item = safeOwnIndex(referenceOffers, i);
    if (!isPlainRecord(item)) {
      prices[i] = NaN;
      continue;
    }
    items[i] = item;
    prices[i] = toSafePlausiblePrice(safeOwnProp(item, 'price_current'));
  }

  const flaggedIndexes = implausiblyLowIndexes(prices);
  const flaggedObjects = new WeakSet<object>();
  const nonFlaggedObjects = new WeakSet<object>();
  const naturalBaitIds = new Set<string>();
  const presentCanonicalIds = new Set<string>();
  const presentTrimmedIds = new Set<string>();
  const flaggedTrimmedIds = new Set<string>();
  const plausiblePrices: number[] = [];

  for (let i = 0; i < len; i++) {
    const item = items[i];
    if (!item) continue;
    const rawId = safeOwnProp(item, 'id');
    const canonical = cleanOfferId(rawId);
    const trimmed = trimOfferString(rawId);
    if (canonical) presentCanonicalIds.add(canonical);
    if (trimmed) presentTrimmedIds.add(trimmed);
    if (flaggedIndexes.has(i)) {
      flaggedObjects.add(item);
      if (canonical) naturalBaitIds.add(canonical);
      if (trimmed) flaggedTrimmedIds.add(trimmed);
    } else {
      nonFlaggedObjects.add(item);
      const p = prices[i]!;
      if (isValidPlausiblePrice(p)) plausiblePrices.push(p);
    }
  }

  plausiblePrices.sort((a, b) => a - b);
  const plausibleCutoff =
    plausiblePrices.length >= MIN_OFFERS_FOR_OUTLIER - 1
      ? plausiblePrices[Math.floor((plausiblePrices.length - 1) / 2)]! *
        IMPLAUSIBLY_LOW_RATIO
      : 0;

  const entry: PrecomputedReferenceBait = {
    length: len,
    flaggedObjects,
    nonFlaggedObjects,
    naturalBaitIds,
    presentCanonicalIds,
    presentTrimmedIds,
    flaggedTrimmedIds,
    plausibleCutoff,
  };
  try {
    referenceBaitCache.set(referenceOffers, entry);
  } catch {
    // Ignore uncacheable exotic references.
  }
  return entry;
}

/**
 * Canonicalizes an offer identifier so Set lookups match implausiblyLowOfferIds
 * even when raw IDs carry whitespace, control characters, or composite colons.
 * Returns '' for empty, path-traversal, or sentinel tokens.
 */
export function normalizeOfferId(raw: unknown): string {
  return cleanOfferId(raw);
}

/** Canonicalized membership check against a set from implausiblyLowOfferIds. */
export function hasImplausiblyLowOfferId(
  flaggedIds: ReadonlySet<string> | null | undefined,
  rawId: unknown
): boolean {
  if (!hasSetLookup(flaggedIds)) return false;
  const id = cleanOfferId(rawId);
  return safeSetHas(flaggedIds, id);
}

/** Ids of the implausibly low offers. */
export function implausiblyLowOfferIds<
  T extends { id: string; price_current: number },
>(offers: readonly T[]): Set<string> {
  if (!Array.isArray(offers)) return new Set<string>();
  const len = safeArrayLength(offers);
  const prices: number[] = new Array<number>(len);
  const items: (Record<string, unknown> | undefined)[] = new Array<
    Record<string, unknown> | undefined
  >(len);
  for (let i = 0; i < len; i++) {
    const item = safeOwnIndex(offers, i);
    if (!isPlainRecord(item)) {
      prices[i] = NaN;
      continue;
    }
    items[i] = item;
    prices[i] = toSafePlausiblePrice(safeOwnProp(item, 'price_current'));
  }
  const flagged = implausiblyLowIndexes(prices);
  const result = new Set<string>();
  for (const index of flagged) {
    const item = items[index];
    if (!item) continue;
    const id = cleanOfferId(safeOwnProp(item, 'id'));
    if (id) result.add(id);
  }
  return result;
}

/**
 * Whether an offer (in-stock or out_of_stock/discontinued) has a bait price
 * judged against the in-stock market offers. Falls back to price comparison
 * when offer.id cannot be canonicalized, preventing fail-open mismatches
 * between plausibleOffers and implausiblyLowOfferIds.
 */
export function isOfferImplausiblyLowAgainstInStock(
  offer:
    | {
        id?: string | null;
        price_current: number;
        availability?: string | null;
      }
    | null
    | undefined,
  inStockOffers: readonly {
    id?: string | null;
    price_current: number;
  }[],
  inStockBaitIds?: ReadonlySet<string> | null
): boolean {
  if (!isPlainRecord(offer)) return false;
  const rawId = safeOwnProp(offer, 'id');
  if (hasImplausiblyLowOfferId(inStockBaitIds, rawId)) {
    return true;
  }
  if (!Array.isArray(inStockOffers) || safeArrayLength(inStockOffers) === 0) {
    return false;
  }
  const pre = getPrecomputedReferenceBait(inStockOffers);
  const canonicalId = cleanOfferId(rawId);
  const hasCustomSet = hasSetLookup(inStockBaitIds);
  if (pre.flaggedObjects.has(offer)) {
    return !(hasCustomSet && Boolean(canonicalId));
  }
  if (pre.nonFlaggedObjects.has(offer)) {
    return false;
  }
  if (Boolean(canonicalId) && pre.presentCanonicalIds.has(canonicalId)) {
    return hasCustomSet ? false : pre.naturalBaitIds.has(canonicalId);
  }
  const trimmedId = trimOfferString(rawId);
  if (Boolean(trimmedId) && pre.presentTrimmedIds.has(trimmedId)) {
    return pre.flaggedTrimmedIds.has(trimmedId);
  }
  const numPrice = toSafePlausiblePrice(safeOwnProp(offer, 'price_current'));
  return (
    isValidPlausiblePrice(numPrice) &&
    pre.plausibleCutoff > 0 &&
    numPrice < pre.plausibleCutoff
  );
}

/**
 * The lowest plausible offer price, or the stored minimum when there are no
 * priced offers to judge.
 */
export function plausibleMinPrice(
  storedMinPrice: number,
  offers: readonly { price_current: number }[]
): number {
  const plausible = plausibleOffers(offers);
  let min = Infinity;
  for (let i = 0; i < plausible.length; i++) {
    const item = plausible[i];
    if (!isPlainRecord(item)) continue;
    const price = toSafePlausiblePrice(safeOwnProp(item, 'price_current'));
    if (isValidPlausiblePrice(price) && price < min) {
      min = price;
    }
  }
  if (Number.isFinite(min)) return min;
  const safeStored = toSafePlausiblePrice(storedMinPrice);
  return isValidPlausiblePrice(safeStored) ? safeStored : 0;
}
