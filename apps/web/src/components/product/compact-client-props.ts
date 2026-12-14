import type { KeySpecs, ProductSpecifications } from '@repo/shared-data';
import {
  EMPTY_RADAR_SIGNAL,
  normalizeRadarVerdict,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import type { OmnibusReferenceOfferInput } from '@/lib/omnibus-price-audit';
import type { OfferAvailability } from '@/lib/product-market-stats';
import type { StoredProductPointRow } from '@/lib/product-points-display';
import type { OfferDiscountAnalysis } from '@/lib/rate-domain';
import type { ReviewItem } from '@/lib/rate-domain-core';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_COMPACT_DEPTH = 6;

function hasUsableToken(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return (
    value.replace(CONTROL_CHAR_RE, '').replace(LONE_SURROGATE_RE, '').trim()
      .length > 0
  );
}

const CLIENT_REVIEW_KEYS = [
  'id',
  'author_name',
  'rating_star',
  'rating_exact',
  'comment',
  'variation',
  'created_at',
  'edited_at',
  'seller_reply',
  'seller_reply_at',
  'origin',
  'reviewer_type',
  'upvotes',
  'downvotes',
  'report_count',
  'helpfulness_weight',
  'include_in_rating',
  'criteria_ratings',
  'criteria_version',
  'verdict',
  'flag_category',
  'reason',
  'images',
  'trust_assessment',
  'value_tier',
  'writer_verdict',
  'writer_pros',
  'writer_cons',
  'writer_criterion_points',
] as const;

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function forEachOwnArrayItem(
  list: unknown,
  visit: (item: unknown) => void
): void {
  if (!safeIsArray(list)) return;
  let length = 0;
  try {
    length = list.length;
  } catch {
    return;
  }
  if (!Number.isSafeInteger(length) || length <= 0) return;

  let keys: string[];
  try {
    keys = Object.keys(list);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const idxKey = keys[i]!;
    if (!ARRAY_INDEX_RE.test(idxKey)) continue;
    const idx = Number(idxKey);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= length) continue;
    let item: unknown;
    try {
      item = list[idx];
    } catch {
      continue;
    }
    visit(item);
  }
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
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      typeof proto === 'object' &&
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function finiteNumberOrZero(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Strips server-only Deal Radar fields before crossing the RSC boundary into
 * Product Detail Client Components (DOS/Rate#3740).
 *
 * Client widgets (`RadarBadge`, `ProductShareAuditButton`, `PriceHistorySection`,
 * `ProductOffersExplorer`, `ProductValueCalculator`) only read the flat verdict
 * and percentage fields plus `genuineDeal.verdict`, `genuineDeal.merchantName`,
 * and `genuineDeal.platform`. Omitting `fakeSaleTrap`, `priceSpread`, and the
 * rest of `genuineDeal` saves ~2.5 KB of serialized RSC flight JSON per signal.
 */
export function compactRadarSignalForClient(
  signal: RadarSignal | null | undefined
): RadarSignal {
  if (!isPlainRecord(signal)) return EMPTY_RADAR_SIGNAL;

  const verdict = normalizeRadarVerdict(ownProp(signal, 'verdict'));
  const rawCurrency = ownProp(signal, 'currency');
  const currency =
    rawCurrency === 'VND' || rawCurrency === 'PCT' ? rawCurrency : undefined;
  const rawGenuine = ownProp(signal, 'genuineDeal');
  let compactGenuine: RadarSignal['genuineDeal'] = null;
  if (isPlainRecord(rawGenuine)) {
    const dealVerdict = ownProp(rawGenuine, 'verdict');
    const merchantName = ownProp(rawGenuine, 'merchantName');
    const platform = ownProp(rawGenuine, 'platform');
    compactGenuine = {
      verdict: typeof dealVerdict === 'string' ? dealVerdict : '',
      merchantName: typeof merchantName === 'string' ? merchantName : '',
      platform: typeof platform === 'string' ? platform : '',
    } as unknown as RadarSignal['genuineDeal'];
  }

  return {
    verdict,
    ...(currency !== undefined ? { currency } : {}),
    savingsPct: finiteNumberOrZero(ownProp(signal, 'savingsPct')),
    fakeMarkupPct: finiteNumberOrZero(ownProp(signal, 'fakeMarkupPct')),
    spreadPct: finiteNumberOrZero(ownProp(signal, 'spreadPct')),
    genuineDeal: compactGenuine,
    fakeSaleTrap: null,
    priceSpread: null,
  };
}

/**
 * Strips database-only columns (`master_id`, `first_seen`) from stored product
 * point rows before passing them to `JReviewsSection` / `ProductPointsBlock`.
 */
export function compactProductPointsForClient(
  rows: readonly StoredProductPointRow[] | null | undefined
): StoredProductPointRow[] {
  if (!safeIsArray(rows)) return [];
  let length = 0;
  try {
    length = rows.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(length) || length <= 0) return [];

  const out: StoredProductPointRow[] = [];
  let keys: string[];
  try {
    keys = Object.keys(rows);
  } catch {
    return [];
  }
  for (let i = 0; i < keys.length; i += 1) {
    const idxKey = keys[i]!;
    if (!/^(?:0|[1-9]\d*)$/.test(idxKey)) continue;
    const idx = Number(idxKey);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= length) continue;
    let rawRow: unknown;
    try {
      rawRow = rows[idx];
    } catch {
      continue;
    }
    if (!isPlainRecord(rawRow)) continue;
    const id = ownProp(rawRow, 'id');
    const kind = ownProp(rawRow, 'kind');
    const label = ownProp(rawRow, 'label');
    const method = ownProp(rawRow, 'method');
    const updatedAt = ownProp(rawRow, 'updated_at');
    if (
      typeof id !== 'string' ||
      typeof kind !== 'string' ||
      typeof label !== 'string' ||
      typeof method !== 'string' ||
      typeof updatedAt !== 'string'
    ) {
      continue;
    }
    const criterionKey = ownProp(rawRow, 'criterion_key');
    const support = ownProp(rawRow, 'support');
    const reviewerCount = ownProp(rawRow, 'reviewer_count');
    const hasExpert = ownProp(rawRow, 'has_expert');
    const hasOwnWords = ownProp(rawRow, 'has_own_words');
    const lastSeen = ownProp(rawRow, 'last_seen');

    out.push({
      id,
      criterion_key: typeof criterionKey === 'string' ? criterionKey : null,
      kind,
      label,
      support:
        typeof support === 'number' || typeof support === 'string'
          ? support
          : 0,
      reviewer_count:
        typeof reviewerCount === 'number' || typeof reviewerCount === 'string'
          ? reviewerCount
          : 0,
      has_expert: Boolean(hasExpert),
      ...(typeof hasOwnWords === 'boolean'
        ? { has_own_words: hasOwnWords }
        : {}),
      ...(typeof lastSeen === 'string' ? { last_seen: lastSeen } : {}),
      method,
      updated_at: updatedAt,
    });
  }
  return out;
}

/**
 * Keeps only the `OmnibusReferenceOfferInput` fields consumed by
 * `PriceHistorySection` and `evaluateOmnibusPriceAudit` (DOS/Rate#3844).
 *
 * Strips large per-offer metadata (`merchant`, `title`, `url`, `platform`,
 * `images`, etc.) so RSC flight HTML does not duplicate offer payloads passed
 * separately to `ProductOffersExplorer`.
 */
export function compactOffersForPriceHistory(
  offers: readonly OmnibusReferenceOfferInput[] | null | undefined
): OmnibusReferenceOfferInput[] {
  const out: OmnibusReferenceOfferInput[] = [];
  forEachOwnArrayItem(offers, (rawOffer) => {
    if (!isPlainRecord(rawOffer)) return;
    const rawPrice = ownProp(rawOffer, 'price_current');
    if (typeof rawPrice !== 'number' || !Number.isFinite(rawPrice)) return;
    const priceCurrent = Object.is(rawPrice, -0) ? 0 : rawPrice;
    const rawId = ownProp(rawOffer, 'id');
    const rawProductId = ownProp(rawOffer, 'product_id');
    const rawAvailability = ownProp(rawOffer, 'availability');
    const rawImplausible = ownProp(rawOffer, 'implausiblyLow');

    const id = hasUsableToken(rawId) ? rawId : undefined;
    const productId =
      id === undefined && hasUsableToken(rawProductId)
        ? rawProductId
        : undefined;
    const availability = hasUsableToken(rawAvailability)
      ? (rawAvailability as OfferAvailability)
      : undefined;

    out.push({
      ...(id !== undefined ? { id } : {}),
      ...(productId !== undefined ? { product_id: productId } : {}),
      price_current: priceCurrent,
      ...(availability !== undefined ? { availability } : {}),
      ...(typeof rawImplausible === 'boolean'
        ? { implausiblyLow: rawImplausible }
        : {}),
    });
  });
  return out;
}

/**
 * Compacts `priceHistory.byOffer` entries for `ProductOffersExplorer`
 * (DOS/Rate#3844).
 *
 * Keeps only the fields read by `ProductOffersExplorer` and
 * `discountVerdictCopy` (`verdict`, `currency`, `price_current`,
 * `price_original`, `claimed_discount_pct`, `real_discount_vs_median_pct`,
 * `historical_max_price`, `historical_median_price`), omitting unused prose
 * (`explanation`, `badge_label`), duplicate merchant/offer metadata, and any
 * per-offer `points[]` arrays.
 */
export function compactByOfferForOffersExplorer(
  byOffer: Record<string, OfferDiscountAnalysis> | null | undefined
): Record<string, OfferDiscountAnalysis> {
  const out: Record<string, OfferDiscountAnalysis> = {};
  if (!isPlainRecord(byOffer)) return out;

  let keys: string[];
  try {
    keys = Object.keys(byOffer);
  } catch {
    return out;
  }

  for (let i = 0; i < keys.length; i += 1) {
    const offerId = keys[i]!;
    if (UNSAFE_KEYS.has(offerId)) continue;
    const rawEntry = ownProp(byOffer, offerId);
    if (!isPlainRecord(rawEntry)) continue;
    const verdict = ownProp(rawEntry, 'verdict');
    if (typeof verdict !== 'string' || verdict.trim().length === 0) continue;

    const rawCurrency = ownProp(rawEntry, 'currency');
    const currency =
      rawCurrency === 'VND' || rawCurrency === 'PCT' ? rawCurrency : undefined;
    const rawOriginal = ownProp(rawEntry, 'price_original');
    const priceOriginal =
      typeof rawOriginal === 'number' && Number.isFinite(rawOriginal)
        ? Object.is(rawOriginal, -0)
          ? 0
          : rawOriginal
        : null;

    const compactEntry = {
      verdict,
      ...(currency !== undefined ? { currency } : {}),
      price_current: finiteNumberOrZero(ownProp(rawEntry, 'price_current')),
      price_original: priceOriginal,
      claimed_discount_pct: finiteNumberOrZero(
        ownProp(rawEntry, 'claimed_discount_pct')
      ),
      real_discount_vs_median_pct: finiteNumberOrZero(
        ownProp(rawEntry, 'real_discount_vs_median_pct')
      ),
      historical_max_price: finiteNumberOrZero(
        ownProp(rawEntry, 'historical_max_price')
      ),
      historical_median_price: finiteNumberOrZero(
        ownProp(rawEntry, 'historical_median_price')
      ),
    } as unknown as OfferDiscountAnalysis;

    setOwnProperty(out, offerId, compactEntry);
  }

  return out;
}

/**
 * Strips unused raw analysis columns (`signals` JSONB blobs and
 * `fake_probability`) from initial reviews passed to `JReviewsSection` while
 * preserving `trust_assessment` and every field rendered or edited on the
 * client (DOS/Rate#3844).
 */
export function compactReviewsForClient(
  reviews: readonly ReviewItem[] | null | undefined
): ReviewItem[] {
  const out: ReviewItem[] = [];
  forEachOwnArrayItem(reviews, (rawReview) => {
    if (!isPlainRecord(rawReview)) return;
    const id = ownProp(rawReview, 'id');
    if (typeof id !== 'string' || id.trim().length === 0) return;

    const compact: Record<string, unknown> = {};
    for (let i = 0; i < CLIENT_REVIEW_KEYS.length; i += 1) {
      const key = CLIENT_REVIEW_KEYS[i]!;
      const val = ownProp(rawReview, key);
      if (val !== undefined) {
        setOwnProperty(compact, key, val);
      }
    }
    out.push(compact as unknown as ReviewItem);
  });
  return out;
}

function compactSpecValue(
  value: unknown,
  depth: number,
  seen: Set<object>
): unknown {
  if (depth >= MAX_COMPACT_DEPTH || value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0 ? value : undefined;
  }
  if (safeIsArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const items: unknown[] = [];
    try {
      forEachOwnArrayItem(value, (entry) => {
        const compacted = compactSpecValue(entry, depth + 1, seen);
        if (compacted !== undefined) {
          items.push(compacted);
        }
      });
    } finally {
      seen.delete(value);
    }
    return items.length > 0 ? items : undefined;
  }
  if (isPlainRecord(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const out: Record<string, unknown> = {};
    let hasKeys = false;
    try {
      let keys: string[];
      try {
        keys = Object.keys(value);
      } catch {
        return undefined;
      }
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!;
        if (UNSAFE_KEYS.has(key)) continue;
        const propVal = ownProp(value, key);
        const compacted = compactSpecValue(propVal, depth + 1, seen);
        if (compacted !== undefined) {
          setOwnProperty(out, key, compacted);
          hasKeys = true;
        }
      }
    } finally {
      seen.delete(value);
    }
    return hasKeys ? out : undefined;
  }
  return undefined;
}

/**
 * Recursively strips empty values (`null`, `undefined`, blank strings, empty
 * arrays, and empty nested records) from `specifications` or `keySpecs` before
 * passing them to `ProductSpecsExportToolbar` (DOS/Rate#3844).
 */
export function compactSpecsForExport<
  T extends ProductSpecifications | KeySpecs | Record<string, unknown>,
>(specs: T | null | undefined): T {
  if (!isPlainRecord(specs)) return {} as T;
  const compacted = compactSpecValue(specs, 0, new Set<object>());
  return (isPlainRecord(compacted) ? compacted : {}) as T;
}
