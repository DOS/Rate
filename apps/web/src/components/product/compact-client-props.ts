import type { KeySpecs, ProductSpecifications } from '@repo/shared-data';
import {
  EMPTY_RADAR_SIGNAL,
  normalizeRadarVerdict,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import type { OmnibusReferenceOfferInput } from '@/lib/omnibus-price-audit';
import type { OfferAvailability } from '@/lib/product-market-stats';
import type { StoredProductPointRow } from '@/lib/product-points-display';
import type {
  MasterProductPriceHistorySummary,
  MerchantOffer,
  OfferDiscountAnalysis,
  PriceHistoryPoint,
} from '@/lib/rate-domain';
import type { ReviewItem } from '@/lib/rate-domain-core';
import {
  hasReviewRiskEvidence,
  resolveMerchantPricingRisk,
} from '@/lib/rate-domain-shell';
import {
  isPlainOrDelegatedRecord,
  safeIsArray,
  setOwnProperty,
} from '@/lib/client-guards';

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
  'value_tier',
  'writer_verdict',
  'writer_pros',
  'writer_cons',
  'writer_criterion_points',
] as const;

// Optional/nullable review keys that can be omitted from serialized RSC JSON
// when null, empty string, empty array, or empty plain object (DOS/Rate#4633).
const OMIT_IF_EMPTY_REVIEW_KEYS: ReadonlySet<string> = new Set([
  'rating_exact',
  'variation',
  'edited_at',
  'seller_reply',
  'seller_reply_at',
  'origin',
  'criteria_ratings',
  'criteria_version',
  'verdict',
  'reason',
  'images',
  'value_tier',
  'writer_verdict',
  'writer_pros',
  'writer_cons',
  'writer_criterion_points',
]);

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

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

const NON_DECIMAL_RADIX_RE = /^[+-]?0[xbo]/i;

function finiteNumberOrNull(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || NON_DECIMAL_RADIX_RE.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    return Object.is(parsed, -0) ? 0 : parsed;
  }
  return null;
}

function finiteNumberOrZero(value: unknown): number {
  return finiteNumberOrNull(value) ?? 0;
}

function normalizeOfferAvailability(
  value: unknown
): OfferAvailability | undefined {
  return value === 'in_stock' ||
    value === 'out_of_stock' ||
    value === 'discontinued'
    ? value
    : undefined;
}

const NO_REVIEW_RISK_EVIDENCE_SENTINEL: Readonly<Record<string, number>> = {
  total_reviews: 0,
};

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
  if (!isPlainOrDelegatedRecord(signal)) return EMPTY_RADAR_SIGNAL;

  const verdict = normalizeRadarVerdict(ownProp(signal, 'verdict'));
  const rawCurrency = ownProp(signal, 'currency');
  const currency =
    rawCurrency === 'VND' || rawCurrency === 'PCT' ? rawCurrency : undefined;
  const rawGenuine = ownProp(signal, 'genuineDeal');
  let compactGenuine: RadarSignal['genuineDeal'] = null;
  if (isPlainOrDelegatedRecord(rawGenuine)) {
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
    if (!isPlainOrDelegatedRecord(rawRow)) continue;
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
    if (!isPlainOrDelegatedRecord(rawOffer)) return;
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
  if (!isPlainOrDelegatedRecord(byOffer)) return out;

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
    if (!isPlainOrDelegatedRecord(rawEntry)) continue;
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
 * Strips unused offer and merchant columns before crossing the RSC boundary
 * into `ProductOffersExplorer` (DOS/Rate#4044).
 *
 * Drops `stock`, `rating_star`, `rating_count`, `merchant.platform`,
 * `merchant.rating_star`, `merchant.follower_count`, `merchant.location`, and
 * replaces large `merchant.review_risk_breakdown` blobs with a minimal
 * `{ total_reviews: 0 }` sentinel when `hasReviewRiskEvidence(...)` is false
 * (and omits the field when true, preserving exact `hasReviewRiskEvidence`
 * parity).
 */
export function compactOffersForOffersExplorer(
  offers: readonly MerchantOffer[] | null | undefined
): MerchantOffer[] {
  const out: MerchantOffer[] = [];
  forEachOwnArrayItem(offers, (rawOffer) => {
    if (!isPlainOrDelegatedRecord(rawOffer)) return;
    const id = ownProp(rawOffer, 'id');
    if (typeof id !== 'string' || id.trim().length === 0) return;

    const rawPlatform = ownProp(rawOffer, 'platform');
    const rawTitle = ownProp(rawOffer, 'title');
    const rawUrl = ownProp(rawOffer, 'url');
    const rawCurrency = ownProp(rawOffer, 'currency');
    const currency =
      rawCurrency === 'VND' || rawCurrency === 'PCT' ? rawCurrency : undefined;
    const priceCurrent = finiteNumberOrZero(ownProp(rawOffer, 'price_current'));
    const priceOriginal = finiteNumberOrNull(
      ownProp(rawOffer, 'price_original')
    );
    const availability = normalizeOfferAvailability(
      ownProp(rawOffer, 'availability')
    );
    const rawObservedAt = ownProp(rawOffer, 'observed_at');
    const observedAt = hasUsableToken(rawObservedAt)
      ? rawObservedAt
      : undefined;

    const rawMerchant = ownProp(rawOffer, 'merchant');
    const merchantObj = isPlainOrDelegatedRecord(rawMerchant)
      ? rawMerchant
      : null;
    const rawMerchantId = merchantObj ? ownProp(merchantObj, 'id') : undefined;
    const rawMerchantName = merchantObj
      ? ownProp(merchantObj, 'name')
      : undefined;
    const isOfficial = merchantObj
      ? Boolean(ownProp(merchantObj, 'is_official'))
      : false;
    const riskScore = merchantObj
      ? finiteNumberOrNull(ownProp(merchantObj, 'risk_score'))
      : null;
    const dosafeRiskScore = merchantObj
      ? finiteNumberOrNull(ownProp(merchantObj, 'dosafe_risk_score'))
      : null;
    const pricingRisk = merchantObj
      ? resolveMerchantPricingRisk(merchantObj)
      : null;
    const reviewRiskScore = merchantObj
      ? finiteNumberOrNull(ownProp(merchantObj, 'review_risk_score'))
      : null;
    const rawBreakdown = merchantObj
      ? ownProp(merchantObj, 'review_risk_breakdown')
      : undefined;
    const hasEvidence = hasReviewRiskEvidence(
      rawBreakdown as { total_reviews?: unknown } | null | undefined
    );
    const baitPriceWarning =
      merchantObj !== null &&
      ownProp(merchantObj, 'bait_price_warning') === true;

    const compactMerchant = {
      id: typeof rawMerchantId === 'string' ? rawMerchantId : '',
      name: typeof rawMerchantName === 'string' ? rawMerchantName : '',
      is_official: isOfficial,
      ...(riskScore !== null ? { risk_score: riskScore } : {}),
      ...(dosafeRiskScore !== null
        ? { dosafe_risk_score: dosafeRiskScore }
        : {}),
      ...(pricingRisk !== null
        ? { pricing_risk_score: pricingRisk.score, pricing_risk: pricingRisk }
        : {}),
      ...(reviewRiskScore !== null
        ? { review_risk_score: reviewRiskScore }
        : {}),
      ...(!hasEvidence
        ? { review_risk_breakdown: { ...NO_REVIEW_RISK_EVIDENCE_SENTINEL } }
        : {}),
      ...(baitPriceWarning ? { bait_price_warning: true } : {}),
    };

    const compactOffer = {
      id,
      platform: typeof rawPlatform === 'string' ? rawPlatform : '',
      title: typeof rawTitle === 'string' ? rawTitle : '',
      price_current: priceCurrent,
      ...(priceOriginal !== null ? { price_original: priceOriginal } : {}),
      ...(currency !== undefined ? { currency } : {}),
      url: typeof rawUrl === 'string' ? rawUrl : '',
      ...(availability !== undefined ? { availability } : {}),
      ...(observedAt !== undefined ? { observed_at: observedAt } : {}),
      merchant: compactMerchant,
    } as unknown as MerchantOffer;

    out.push(compactOffer);
  });
  return out;
}

/**
 * Compacts `MasterProductPriceHistorySummary` before crossing the RSC boundary
 * into `PriceHistorySection` (DOS/Rate#4044).
 *
 * Strips unused `byOffer` prose and server metadata (`explanation`, `title`,
 * `badge_label`, `sample_count`, `window_days`, extra keys) and unused point
 * columns (`id`, `is_official`, null `price_original`/`source`) while
 * preserving every field consumed by the chart, Omnibus audit, merchant audit
 * table, and Markdown/CSV/JSON exports.
 */
export function compactPriceHistoryForClient(
  history: MasterProductPriceHistorySummary | null | undefined
): MasterProductPriceHistorySummary {
  const empty: MasterProductPriceHistorySummary = {
    points: [],
    byOffer: {},
    lowestEverPrice: null,
    lowestEverDate: null,
    lowestEverMerchant: null,
    highestEverPrice: null,
    currentMinPrice: null,
    fakeDiscountCount: 0,
    genuineDealCount: 0,
  };
  if (!isPlainOrDelegatedRecord(history)) return empty;

  const points: PriceHistoryPoint[] = [];
  forEachOwnArrayItem(ownProp(history, 'points'), (rawPoint) => {
    if (!isPlainOrDelegatedRecord(rawPoint)) return;
    const productId = ownProp(rawPoint, 'product_id');
    const recordedAt = ownProp(rawPoint, 'recorded_at');
    const price = finiteNumberOrNull(ownProp(rawPoint, 'price'));
    if (
      typeof productId !== 'string' ||
      productId.trim().length === 0 ||
      typeof recordedAt !== 'string' ||
      recordedAt.trim().length === 0 ||
      price === null
    ) {
      return;
    }
    const rawMerchantName = ownProp(rawPoint, 'merchant_name');
    const rawPlatform = ownProp(rawPoint, 'platform');
    const priceOriginal = finiteNumberOrNull(
      ownProp(rawPoint, 'price_original')
    );
    const rawCurrency = ownProp(rawPoint, 'currency');
    const currency =
      rawCurrency === 'VND' || rawCurrency === 'PCT' ? rawCurrency : undefined;
    const rawSource = ownProp(rawPoint, 'source');
    const source = hasUsableToken(rawSource) ? rawSource : undefined;

    points.push({
      product_id: productId,
      merchant_name: typeof rawMerchantName === 'string' ? rawMerchantName : '',
      platform: typeof rawPlatform === 'string' ? rawPlatform : '',
      price,
      ...(priceOriginal !== null ? { price_original: priceOriginal } : {}),
      ...(currency !== undefined ? { currency } : {}),
      recorded_at: recordedAt,
      ...(source !== undefined ? { source } : {}),
    } as unknown as PriceHistoryPoint);
  });

  const byOffer: Record<string, OfferDiscountAnalysis> = {};
  const rawByOffer = ownProp(history, 'byOffer');
  if (isPlainOrDelegatedRecord(rawByOffer)) {
    let keys: string[] = [];
    try {
      keys = Object.keys(rawByOffer);
    } catch {
      keys = [];
    }
    for (let i = 0; i < keys.length; i += 1) {
      const offerId = keys[i]!;
      if (UNSAFE_KEYS.has(offerId)) continue;
      const rawEntry = ownProp(rawByOffer, offerId);
      if (!isPlainOrDelegatedRecord(rawEntry)) continue;
      const verdict = ownProp(rawEntry, 'verdict');
      if (typeof verdict !== 'string' || verdict.trim().length === 0) continue;

      const rawProductId = ownProp(rawEntry, 'product_id');
      const productId =
        typeof rawProductId === 'string' && rawProductId.trim().length > 0
          ? rawProductId
          : offerId;
      const rawMerchantName = ownProp(rawEntry, 'merchant_name');
      const rawPlatform = ownProp(rawEntry, 'platform');
      const rawCurrency = ownProp(rawEntry, 'currency');
      const currency =
        rawCurrency === 'VND' || rawCurrency === 'PCT'
          ? rawCurrency
          : undefined;
      const priceOriginal = finiteNumberOrNull(
        ownProp(rawEntry, 'price_original')
      );
      const availability = normalizeOfferAvailability(
        ownProp(rawEntry, 'availability')
      );

      const compactEntry = {
        product_id: productId,
        merchant_name:
          typeof rawMerchantName === 'string' ? rawMerchantName : '',
        platform: typeof rawPlatform === 'string' ? rawPlatform : '',
        price_current: finiteNumberOrZero(ownProp(rawEntry, 'price_current')),
        ...(priceOriginal !== null ? { price_original: priceOriginal } : {}),
        ...(currency !== undefined ? { currency } : {}),
        claimed_discount_pct: finiteNumberOrZero(
          ownProp(rawEntry, 'claimed_discount_pct')
        ),
        real_discount_vs_median_pct: finiteNumberOrZero(
          ownProp(rawEntry, 'real_discount_vs_median_pct')
        ),
        historical_min_price: finiteNumberOrZero(
          ownProp(rawEntry, 'historical_min_price')
        ),
        historical_max_price: finiteNumberOrZero(
          ownProp(rawEntry, 'historical_max_price')
        ),
        historical_median_price: finiteNumberOrZero(
          ownProp(rawEntry, 'historical_median_price')
        ),
        observation_count: finiteNumberOrZero(
          ownProp(rawEntry, 'observation_count')
        ),
        verdict,
        ...(availability !== undefined ? { availability } : {}),
      } as unknown as OfferDiscountAnalysis;

      setOwnProperty(byOffer, offerId, compactEntry);
    }
  }

  const rawLowestDate = ownProp(history, 'lowestEverDate');
  const rawLowestMerchant = ownProp(history, 'lowestEverMerchant');

  return {
    points,
    byOffer,
    lowestEverPrice: finiteNumberOrNull(ownProp(history, 'lowestEverPrice')),
    lowestEverDate: hasUsableToken(rawLowestDate) ? rawLowestDate : null,
    lowestEverMerchant: hasUsableToken(rawLowestMerchant)
      ? rawLowestMerchant
      : null,
    highestEverPrice: finiteNumberOrNull(ownProp(history, 'highestEverPrice')),
    currentMinPrice: finiteNumberOrNull(ownProp(history, 'currentMinPrice')),
    fakeDiscountCount: finiteNumberOrZero(
      ownProp(history, 'fakeDiscountCount')
    ),
    genuineDealCount: finiteNumberOrZero(ownProp(history, 'genuineDealCount')),
  };
}

function isEmptyOptionalReviewValue(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === 'string') return val.length === 0;
  if (safeIsArray(val)) {
    try {
      return val.length === 0;
    } catch {
      return true;
    }
  }
  if (isPlainOrDelegatedRecord(val)) {
    try {
      return Object.keys(val).length === 0;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Strips unused raw analysis columns (`signals` JSONB blobs and
 * `fake_probability`), client-derivable `trust_assessment`, and empty/null
 * optional fields from initial reviews passed to `JReviewsSection` while
 * preserving every field rendered, edited, or needed to re-derive
 * `trust_assessment` on the client (DOS/Rate#3844, DOS/Rate#4633).
 */
export function compactReviewsForClient(
  reviews: readonly ReviewItem[] | null | undefined
): ReviewItem[] {
  const out: ReviewItem[] = [];
  forEachOwnArrayItem(reviews, (rawReview) => {
    if (!isPlainOrDelegatedRecord(rawReview)) return;
    const id = ownProp(rawReview, 'id');
    if (typeof id !== 'string' || id.trim().length === 0) return;

    const compact: Record<string, unknown> = {};
    for (let i = 0; i < CLIENT_REVIEW_KEYS.length; i += 1) {
      const key = CLIENT_REVIEW_KEYS[i]!;
      const val = ownProp(rawReview, key);
      if (val === undefined) continue;
      if (
        OMIT_IF_EMPTY_REVIEW_KEYS.has(key) &&
        isEmptyOptionalReviewValue(val)
      ) {
        continue;
      }
      setOwnProperty(compact, key, val);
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
  if (isPlainOrDelegatedRecord(value)) {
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
  if (!isPlainOrDelegatedRecord(specs)) return {} as T;
  const compacted = compactSpecValue(specs, 0, new Set<object>());
  return (isPlainOrDelegatedRecord(compacted) ? compacted : {}) as T;
}
