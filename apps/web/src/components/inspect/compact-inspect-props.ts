import {
  compactByOfferForOffersExplorer,
  compactOffersForOffersExplorer,
  compactRadarSignalForClient,
} from '@/components/product/compact-client-props';
import {
  isPlainOrDelegatedRecord,
  safeIsArray,
  setOwnProperty,
} from '@/lib/client-guards';
import type { RadarSignal } from '@/lib/deal-radar-format';
import { extractMerchantLogoUrl } from '@/lib/merchant-logo';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import type {
  MasterProduct,
  MasterProductPriceHistorySummary,
  MerchantOffer,
  MerchantSummary,
  OfferDiscountAnalysis,
  ParsedEcommerceUrl,
  PriceHistoryPoint,
  ReviewAnalysisSummary,
  UrlInspectionResult,
} from '@/lib/rate-domain';
import {
  getMasterProductCategorySlug,
  hasReviewRiskEvidence,
  productImageUrl,
  resolveMerchantPricingRisk,
} from '@/lib/rate-domain-shell';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const NON_DECIMAL_RADIX_RE = /^[+-]?0[xbo]/i;

const NO_REVIEW_RISK_EVIDENCE_SENTINEL: Readonly<Record<string, number>> = {
  total_reviews: 0,
};

const VALID_MATCHED_TYPES: ReadonlySet<string> = new Set<
  UrlInspectionResult['matchedType']
>([
  'product_listing',
  'master_product',
  'merchant',
  'search_suggestions',
  'not_found',
]);

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function hasUsableToken(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return (
    value.replace(CONTROL_CHAR_RE, '').replace(LONE_SURROGATE_RE, '').trim()
      .length > 0
  );
}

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

function normalizeCurrency(value: unknown): 'VND' | 'PCT' | undefined {
  return value === 'VND' || value === 'PCT' ? value : undefined;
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

/**
 * Compacts a single merchant offer for `/inspect` by reusing
 * `compactOffersForOffersExplorer` and preserving the `/inspect`-specific
 * fields (`implausiblyLow`, `merchant.platform`, `merchant.logo_url`, and
 * `merchant.dosafe_risk_known` when false) while stripping raw DB columns and
 * merchant risk/metadata blobs (DOS/Rate#4626).
 */
export function compactInspectOffer(
  rawOffer: MerchantOffer | null | undefined
): MerchantOffer | null {
  if (!isPlainOrDelegatedRecord(rawOffer)) return null;
  const [base] = compactOffersForOffersExplorer([rawOffer]);
  if (!base) return null;

  const implausiblyLow = ownProp(rawOffer, 'implausiblyLow') === true;
  const rawMerchant = ownProp(rawOffer, 'merchant');
  const merchantObj = isPlainOrDelegatedRecord(rawMerchant)
    ? rawMerchant
    : null;
  const rawMerchantPlatform = merchantObj
    ? ownProp(merchantObj, 'platform')
    : undefined;
  const merchantPlatform = hasUsableToken(rawMerchantPlatform)
    ? rawMerchantPlatform
    : undefined;
  const merchantLogoUrl = merchantObj
    ? extractMerchantLogoUrl(merchantObj)
    : null;
  const dosafeRiskKnownFalse =
    merchantObj !== null && ownProp(merchantObj, 'dosafe_risk_known') === false;

  const compactMerchant = {
    ...base.merchant,
    ...(merchantPlatform !== undefined ? { platform: merchantPlatform } : {}),
    ...(merchantLogoUrl ? { logo_url: merchantLogoUrl } : {}),
    ...(dosafeRiskKnownFalse ? { dosafe_risk_known: false } : {}),
  };

  return {
    ...base,
    ...(implausiblyLow ? { implausiblyLow: true } : {}),
    merchant: compactMerchant,
  } as unknown as MerchantOffer;
}

/**
 * Compacts `allOffers` for `/inspect` (DOS/Rate#4626).
 */
export function compactInspectOffers(
  offers: readonly MerchantOffer[] | null | undefined
): MerchantOffer[] {
  const out: MerchantOffer[] = [];
  forEachOwnArrayItem(offers, (rawOffer) => {
    const compacted = compactInspectOffer(rawOffer as MerchantOffer);
    if (compacted) out.push(compacted);
  });
  return out;
}

/**
 * Compacts `priceHistory` for `/inspect` (DOS/Rate#4626).
 *
 * `/inspect` only uses `priceHistory.points` for the EU Omnibus 30-day audit
 * and 90-day cycle (`product_id`, `price`, `recorded_at`, plus rare filter
 * flags `source: 'live_listing'`, `implausiblyLow: true`, and unavailable
 * `availability` so live-only products keep `points.length > 0` and show the
 * "Collecting history" Omnibus card). Stripping raw DB columns (`id`,
 * `merchant_name`, `platform`, `price_original`, `currency`, `is_official`,
 * and non-live `source`) from every point cuts the ~42 KB points payload by
 * >70% while keeping Omnibus audit results byte-identical.
 *
 * `byOffer` is compacted via `compactByOfferForOffersExplorer`.
 */
export function compactInspectPriceHistory(
  history: MasterProductPriceHistorySummary | null | undefined
): MasterProductPriceHistorySummary | null {
  if (!isPlainOrDelegatedRecord(history)) return null;

  const points: PriceHistoryPoint[] = [];
  forEachOwnArrayItem(ownProp(history, 'points'), (rawPoint) => {
    if (!isPlainOrDelegatedRecord(rawPoint)) return;

    const price = finiteNumberOrNull(ownProp(rawPoint, 'price'));
    const recordedAt = ownProp(rawPoint, 'recorded_at');
    if (price === null || !hasUsableToken(recordedAt)) return;

    const rawProductId = ownProp(rawPoint, 'product_id');
    const productId = hasUsableToken(rawProductId) ? rawProductId : undefined;
    const isLiveListing = ownProp(rawPoint, 'source') === 'live_listing';
    const implausiblyLow = ownProp(rawPoint, 'implausiblyLow') === true;
    const rawAvailability = ownProp(rawPoint, 'availability');
    const unavailableStatus =
      rawAvailability === 'out_of_stock' || rawAvailability === 'discontinued'
        ? rawAvailability
        : undefined;

    points.push({
      ...(productId !== undefined ? { product_id: productId } : {}),
      price,
      recorded_at: recordedAt,
      ...(isLiveListing ? { source: 'live_listing' } : {}),
      ...(implausiblyLow ? { implausiblyLow: true } : {}),
      ...(unavailableStatus !== undefined
        ? { availability: unavailableStatus }
        : {}),
    } as unknown as PriceHistoryPoint);
  });

  const rawByOffer = ownProp(history, 'byOffer');
  const byOffer = compactByOfferForOffersExplorer(
    rawByOffer as Record<string, OfferDiscountAnalysis>
  );
  // Preserve `observation_count` on `/inspect` `byOffer` entries so CSV export
  // verdict labels keep parity with the page's limited-history badge gate
  // without bloating product-page `byOffer` payloads (DOS/Rate#4690).
  if (isPlainOrDelegatedRecord(rawByOffer)) {
    for (const key of Object.keys(byOffer)) {
      if (!Object.hasOwn(byOffer, key)) continue;
      const compactedEntry = ownProp(
        byOffer as unknown as Record<string, unknown>,
        key
      );
      const rawEntry = ownProp(rawByOffer, key);
      if (
        isPlainOrDelegatedRecord(compactedEntry) &&
        isPlainOrDelegatedRecord(rawEntry)
      ) {
        setOwnProperty(
          compactedEntry,
          'observation_count',
          finiteNumberOrZero(ownProp(rawEntry, 'observation_count'))
        );
      }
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

/**
 * Compacts `radarSignal` for `/inspect` by reusing `compactRadarSignalForClient`
 * for flat fields while keeping the exact subfields rendered in the `/inspect`
 * Deal Radar verdict pills and Markdown/CSV/JSON exports (`genuineDeal`,
 * `fakeSaleTrap`, `priceSpread`) (DOS/Rate#4626).
 */
export function compactInspectRadarSignal(
  signal: RadarSignal | null | undefined
): RadarSignal | null {
  if (!isPlainOrDelegatedRecord(signal)) return null;
  const base = compactRadarSignalForClient(signal);

  const rawGenuine = ownProp(signal, 'genuineDeal');
  let compactGenuine: RadarSignal['genuineDeal'] = null;
  if (isPlainOrDelegatedRecord(rawGenuine)) {
    const dealVerdict = ownProp(rawGenuine, 'verdict');
    const merchantName = ownProp(rawGenuine, 'merchantName');
    const platform = ownProp(rawGenuine, 'platform');
    const currency = normalizeCurrency(ownProp(rawGenuine, 'currency'));
    compactGenuine = {
      verdict: typeof dealVerdict === 'string' ? dealVerdict : '',
      merchantName: typeof merchantName === 'string' ? merchantName : '',
      platform: typeof platform === 'string' ? platform : '',
      ...(currency !== undefined ? { currency } : {}),
      priceCurrent: finiteNumberOrZero(ownProp(rawGenuine, 'priceCurrent')),
      savingsVsMedianPct: finiteNumberOrZero(
        ownProp(rawGenuine, 'savingsVsMedianPct')
      ),
    } as unknown as RadarSignal['genuineDeal'];
  }

  const rawFakeTrap = ownProp(signal, 'fakeSaleTrap');
  let compactFakeTrap: RadarSignal['fakeSaleTrap'] = null;
  if (isPlainOrDelegatedRecord(rawFakeTrap)) {
    const platform = ownProp(rawFakeTrap, 'platform');
    compactFakeTrap = {
      platform: typeof platform === 'string' ? platform : '',
      fakeMarkupPct: finiteNumberOrZero(ownProp(rawFakeTrap, 'fakeMarkupPct')),
    } as unknown as RadarSignal['fakeSaleTrap'];
  }

  const rawSpread = ownProp(signal, 'priceSpread');
  let compactSpread: RadarSignal['priceSpread'] = null;
  if (isPlainOrDelegatedRecord(rawSpread)) {
    const currency = normalizeCurrency(ownProp(rawSpread, 'currency'));
    const cheapestPlatform = ownProp(rawSpread, 'cheapestPlatform');
    const priciestPlatform = ownProp(rawSpread, 'priciestPlatform');
    compactSpread = {
      ...(currency !== undefined ? { currency } : {}),
      spreadVnd: finiteNumberOrZero(ownProp(rawSpread, 'spreadVnd')),
      spreadPct: finiteNumberOrZero(ownProp(rawSpread, 'spreadPct')),
      cheapestPlatform:
        typeof cheapestPlatform === 'string' ? cheapestPlatform : '',
      priciestPlatform:
        typeof priciestPlatform === 'string' ? priciestPlatform : '',
    } as unknown as RadarSignal['priceSpread'];
  }

  return {
    ...base,
    genuineDeal: compactGenuine,
    fakeSaleTrap: compactFakeTrap,
    priceSpread: compactSpread,
  };
}

function compactMasterMetadata(
  rawMeta: unknown
): Record<string, unknown> | undefined {
  if (!isPlainOrDelegatedRecord(rawMeta)) return undefined;
  const out: Record<string, unknown> = {};
  let hasKeys = false;
  const categorySlug = ownProp(rawMeta, 'category_slug');
  if (hasUsableToken(categorySlug)) {
    out.category_slug = categorySlug;
    hasKeys = true;
  }
  const currency = ownProp(rawMeta, 'currency');
  if (hasUsableToken(currency)) {
    out.currency = currency;
    hasKeys = true;
  }
  return hasKeys ? out : undefined;
}

function compactMasterSpecs(
  rawSpecs: unknown,
  includeHardwareAndBattery: boolean
): Record<string, unknown> | undefined {
  if (!isPlainOrDelegatedRecord(rawSpecs)) return undefined;
  const out: Record<string, unknown> = {};
  let hasKeys = false;

  const categorySlug = ownProp(rawSpecs, 'category_slug');
  if (hasUsableToken(categorySlug)) {
    out.category_slug = categorySlug;
    hasKeys = true;
  }

  if (includeHardwareAndBattery) {
    const rawHardware = ownProp(rawSpecs, 'hardware');
    if (isPlainOrDelegatedRecord(rawHardware)) {
      const hw: Record<string, unknown> = {};
      let hasHw = false;
      const chipset = ownProp(rawHardware, 'chipset');
      if (hasUsableToken(chipset)) {
        hw.chipset = chipset;
        hasHw = true;
      }
      const ramGb = finiteNumberOrNull(ownProp(rawHardware, 'ram_gb'));
      if (ramGb !== null && ramGb > 0) {
        hw.ram_gb = ramGb;
        hasHw = true;
      }
      const storageGb = finiteNumberOrNull(ownProp(rawHardware, 'storage_gb'));
      if (storageGb !== null && storageGb > 0) {
        hw.storage_gb = storageGb;
        hasHw = true;
      }
      if (hasHw) {
        out.hardware = hw;
        hasKeys = true;
      }
    }

    const rawBattery = ownProp(rawSpecs, 'battery');
    if (isPlainOrDelegatedRecord(rawBattery)) {
      const capacityMah = finiteNumberOrNull(
        ownProp(rawBattery, 'capacity_mah')
      );
      if (capacityMah !== null && capacityMah > 0) {
        out.battery = { capacity_mah: capacityMah };
        hasKeys = true;
      }
    }
  }

  return hasKeys ? out : undefined;
}

function compactKeySpecs(
  rawKeySpecs: unknown
): Record<string, string> | undefined {
  if (!isPlainOrDelegatedRecord(rawKeySpecs)) return undefined;
  const out: Record<string, string> = {};
  let hasKeys = false;
  for (const field of ['chip', 'ram', 'storage', 'battery'] as const) {
    const val = ownProp(rawKeySpecs, field);
    if (hasUsableToken(val)) {
      out[field] = val;
      hasKeys = true;
    }
  }
  return hasKeys ? out : undefined;
}

/**
 * Compacts `masterProduct` for `/inspect` while preserving every field read by
 * `DeepInspectSsrFacade`, `DeepInspectWorkspace`, rating helpers, spec strip,
 * and exports. When `locale` is supplied, pre-resolves `display_name` via
 * `formatProductDisplayTitle` so bulky `specifications.custom` / `metadata`
 * blobs can be stripped losslessly (DOS/Rate#4626).
 */
export function compactInspectMasterProduct(
  rawMaster: MasterProduct | null | undefined,
  locale?: string | null
): MasterProduct | null {
  if (!isPlainOrDelegatedRecord(rawMaster)) return null;
  const id = ownProp(rawMaster, 'id');
  const slug = ownProp(rawMaster, 'slug');
  if (!hasUsableToken(id) && !hasUsableToken(slug)) return null;

  const rawDisplayName = ownProp(rawMaster, 'display_name');
  let displayName = hasUsableToken(rawDisplayName)
    ? rawDisplayName.trim()
    : undefined;
  if (!displayName && hasUsableToken(locale)) {
    const categorySlug = getMasterProductCategorySlug(
      rawMaster as unknown as Parameters<typeof getMasterProductCategorySlug>[0]
    );
    const formatted = formatProductDisplayTitle(
      rawMaster as unknown as Parameters<typeof formatProductDisplayTitle>[0],
      locale,
      { categorySlug }
    );
    if (hasUsableToken(formatted)) {
      displayName = formatted.trim();
    }
  }

  const name = ownProp(rawMaster, 'name');
  const brand = ownProp(rawMaster, 'brand');
  const model = ownProp(rawMaster, 'model');
  const modelKey = ownProp(rawMaster, 'model_key');
  const entityType = ownProp(rawMaster, 'entity_type');
  const categoryId = ownProp(rawMaster, 'category_id');
  const categorySlugProp = ownProp(rawMaster, 'category_slug');
  const expertScoreOrigin =
    ownProp(rawMaster, 'expert_score_origin') ??
    ownProp(rawMaster, 'expertScoreOrigin');

  const minPrice = finiteNumberOrNull(ownProp(rawMaster, 'min_price'));
  const maxPrice = finiteNumberOrNull(ownProp(rawMaster, 'max_price'));
  const totalReviews = finiteNumberOrNull(ownProp(rawMaster, 'total_reviews'));
  const authenticReviewCount = finiteNumberOrNull(
    ownProp(rawMaster, 'authentic_review_count')
  );
  const ratingScore = finiteNumberOrNull(ownProp(rawMaster, 'rating_score'));
  const averageRating = finiteNumberOrNull(
    ownProp(rawMaster, 'average_rating')
  );
  const userRatingWeighted = finiteNumberOrNull(
    ownProp(rawMaster, 'user_rating_weighted')
  );
  const expertRating = finiteNumberOrNull(ownProp(rawMaster, 'expert_rating'));
  const ramGb = finiteNumberOrNull(ownProp(rawMaster, 'ram_gb'));
  const storageGb = finiteNumberOrNull(ownProp(rawMaster, 'storage_gb'));
  const batteryMah = finiteNumberOrNull(ownProp(rawMaster, 'battery_mah'));

  const keySpecs = compactKeySpecs(ownProp(rawMaster, 'key_specs'));
  const specifications = compactMasterSpecs(
    ownProp(rawMaster, 'specifications'),
    true
  );
  const metadata = compactMasterMetadata(ownProp(rawMaster, 'metadata'));
  const thumbnail = productImageUrl(
    rawMaster as unknown as Parameters<typeof productImageUrl>[0]
  );

  return {
    id: typeof id === 'string' ? id : '',
    slug: typeof slug === 'string' ? slug : '',
    name: typeof name === 'string' ? name : '',
    ...(displayName !== undefined ? { display_name: displayName } : {}),
    ...(thumbnail ? { thumbnail } : {}),
    ...(typeof brand === 'string' ? { brand } : {}),
    ...(typeof model === 'string' ? { model } : {}),
    ...(typeof modelKey === 'string' ? { model_key: modelKey } : {}),
    ...(typeof entityType === 'string' ? { entity_type: entityType } : {}),
    ...(hasUsableToken(categoryId) ? { category_id: categoryId } : {}),
    ...(hasUsableToken(categorySlugProp)
      ? { category_slug: categorySlugProp }
      : {}),
    ...(minPrice !== null ? { min_price: minPrice } : {}),
    ...(maxPrice !== null ? { max_price: maxPrice } : {}),
    ...(totalReviews !== null ? { total_reviews: totalReviews } : {}),
    ...(authenticReviewCount !== null
      ? { authentic_review_count: authenticReviewCount }
      : {}),
    ...(ratingScore !== null ? { rating_score: ratingScore } : {}),
    ...(averageRating !== null ? { average_rating: averageRating } : {}),
    ...(userRatingWeighted !== null
      ? { user_rating_weighted: userRatingWeighted }
      : {}),
    ...(expertRating !== null ? { expert_rating: expertRating } : {}),
    ...(hasUsableToken(expertScoreOrigin)
      ? { expert_score_origin: expertScoreOrigin }
      : {}),
    ...(ramGb !== null && ramGb > 0 ? { ram_gb: ramGb } : {}),
    ...(storageGb !== null && storageGb > 0 ? { storage_gb: storageGb } : {}),
    ...(batteryMah !== null && batteryMah > 0
      ? { battery_mah: batteryMah }
      : {}),
    ...(keySpecs !== undefined ? { key_specs: keySpecs } : {}),
    ...(specifications !== undefined ? { specifications } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  } as unknown as MasterProduct;
}

function compactInspectSuggestion(
  rawItem: unknown,
  locale?: string | null
): MasterProduct | null {
  if (!isPlainOrDelegatedRecord(rawItem)) return null;
  const id = ownProp(rawItem, 'id');
  const slug = ownProp(rawItem, 'slug');
  if (!hasUsableToken(id) && !hasUsableToken(slug)) return null;

  const rawDisplayName = ownProp(rawItem, 'display_name');
  let displayName = hasUsableToken(rawDisplayName)
    ? rawDisplayName.trim()
    : undefined;
  if (!displayName && hasUsableToken(locale)) {
    const categorySlug = getMasterProductCategorySlug(
      rawItem as unknown as Parameters<typeof getMasterProductCategorySlug>[0]
    );
    const formatted = formatProductDisplayTitle(
      rawItem as unknown as Parameters<typeof formatProductDisplayTitle>[0],
      locale,
      { categorySlug }
    );
    if (hasUsableToken(formatted)) {
      displayName = formatted.trim();
    }
  }

  const name = ownProp(rawItem, 'name');
  const model = ownProp(rawItem, 'model');
  const brand = ownProp(rawItem, 'brand');
  const categoryId = ownProp(rawItem, 'category_id');
  const minPrice = finiteNumberOrNull(ownProp(rawItem, 'min_price'));
  const metadata = compactMasterMetadata(ownProp(rawItem, 'metadata'));
  const specifications = compactMasterSpecs(
    ownProp(rawItem, 'specifications'),
    false
  );

  return {
    id: typeof id === 'string' ? id : '',
    slug: typeof slug === 'string' ? slug : '',
    name: typeof name === 'string' ? name : '',
    ...(displayName !== undefined ? { display_name: displayName } : {}),
    ...(typeof brand === 'string' ? { brand } : {}),
    ...(typeof model === 'string' ? { model } : {}),
    ...(hasUsableToken(categoryId) ? { category_id: categoryId } : {}),
    ...(minPrice !== null ? { min_price: minPrice } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(specifications !== undefined ? { specifications } : {}),
  } as unknown as MasterProduct;
}

/**
 * Compacts `merchantProfile` for `/inspect` while preserving risk scores,
 * official flag, shop ID, and validated HTTPS `logo_url` (DOS/Rate#4626).
 */
export function compactInspectMerchantProfile(
  rawMerchant: MerchantSummary | null | undefined
): MerchantSummary | null {
  if (!isPlainOrDelegatedRecord(rawMerchant)) return null;
  const id = ownProp(rawMerchant, 'id');
  const name = ownProp(rawMerchant, 'name');
  const platform = ownProp(rawMerchant, 'platform');
  const platformShopId = ownProp(rawMerchant, 'platform_shop_id');
  const isOfficial = Boolean(ownProp(rawMerchant, 'is_official'));
  const logoUrl = extractMerchantLogoUrl(rawMerchant);
  const trustScore = finiteNumberOrNull(ownProp(rawMerchant, 'trust_score'));
  const riskScore = finiteNumberOrNull(ownProp(rawMerchant, 'risk_score'));
  const dosafeRiskScore = finiteNumberOrNull(
    ownProp(rawMerchant, 'dosafe_risk_score')
  );
  const dosafeRiskKnownFalse =
    ownProp(rawMerchant, 'dosafe_risk_known') === false;
  const pricingRisk = resolveMerchantPricingRisk(rawMerchant);
  const reviewRiskScore = finiteNumberOrNull(
    ownProp(rawMerchant, 'review_risk_score')
  );
  const rawBreakdown = ownProp(rawMerchant, 'review_risk_breakdown');
  const hasEvidence = hasReviewRiskEvidence(
    rawBreakdown as { total_reviews?: unknown } | null | undefined
  );

  return {
    id: typeof id === 'string' ? id : '',
    name: typeof name === 'string' ? name : '',
    platform: typeof platform === 'string' ? platform : '',
    is_official: isOfficial,
    ...(typeof platformShopId === 'string'
      ? { platform_shop_id: platformShopId }
      : {}),
    ...(logoUrl ? { logo_url: logoUrl } : {}),
    ...(trustScore !== null ? { trust_score: trustScore } : {}),
    ...(riskScore !== null ? { risk_score: riskScore } : {}),
    ...(dosafeRiskScore !== null ? { dosafe_risk_score: dosafeRiskScore } : {}),
    ...(dosafeRiskKnownFalse ? { dosafe_risk_known: false } : {}),
    ...(pricingRisk !== null
      ? { pricing_risk_score: pricingRisk.score, pricing_risk: pricingRisk }
      : {}),
    ...(reviewRiskScore !== null ? { review_risk_score: reviewRiskScore } : {}),
    ...(!hasEvidence
      ? { review_risk_breakdown: { ...NO_REVIEW_RISK_EVIDENCE_SENTINEL } }
      : {}),
  } as unknown as MerchantSummary;
}

/**
 * Compacts `discountAnalysis` for `/inspect`, keeping all fields consumed by
 * `discountVerdictCopy`, verdict badges, and `discount?.explanation`
 * (DOS/Rate#4626).
 */
export function compactInspectDiscountAnalysis(
  rawDiscount: OfferDiscountAnalysis | null | undefined
): OfferDiscountAnalysis | null {
  if (!isPlainOrDelegatedRecord(rawDiscount)) return null;
  const verdict = ownProp(rawDiscount, 'verdict');
  if (!hasUsableToken(verdict)) return null;

  const currency = normalizeCurrency(ownProp(rawDiscount, 'currency'));
  const priceOriginal = finiteNumberOrNull(
    ownProp(rawDiscount, 'price_original')
  );
  const explanation = ownProp(rawDiscount, 'explanation');

  return {
    verdict,
    ...(currency !== undefined ? { currency } : {}),
    price_current: finiteNumberOrZero(ownProp(rawDiscount, 'price_current')),
    price_original: priceOriginal,
    claimed_discount_pct: finiteNumberOrZero(
      ownProp(rawDiscount, 'claimed_discount_pct')
    ),
    real_discount_vs_median_pct: finiteNumberOrZero(
      ownProp(rawDiscount, 'real_discount_vs_median_pct')
    ),
    historical_min_price: finiteNumberOrZero(
      ownProp(rawDiscount, 'historical_min_price')
    ),
    historical_max_price: finiteNumberOrZero(
      ownProp(rawDiscount, 'historical_max_price')
    ),
    historical_median_price: finiteNumberOrZero(
      ownProp(rawDiscount, 'historical_median_price')
    ),
    observation_count: finiteNumberOrZero(
      ownProp(rawDiscount, 'observation_count')
    ),
    ...(hasUsableToken(explanation) ? { explanation } : {}),
  } as unknown as OfferDiscountAnalysis;
}

/**
 * Compacts `reviewSummary` for `/inspect`, keeping only taxonomy counts,
 * percentages, and `ai_summary` while dropping `recentReviewsSample` and other
 * unrendered blobs (DOS/Rate#4626).
 */
export function compactInspectReviewSummary(
  rawSummary: ReviewAnalysisSummary | null | undefined
): ReviewAnalysisSummary | null {
  if (!isPlainOrDelegatedRecord(rawSummary)) return null;
  const totalAnalyzed = finiteNumberOrZero(
    ownProp(rawSummary, 'total_analyzed')
  );
  const authenticPct = finiteNumberOrZero(ownProp(rawSummary, 'authentic_pct'));
  const suspiciousPct = finiteNumberOrZero(
    ownProp(rawSummary, 'suspicious_pct')
  );
  const fakePct = finiteNumberOrZero(ownProp(rawSummary, 'fake_pct'));
  const aiSummary = ownProp(rawSummary, 'ai_summary');

  return {
    total_analyzed: totalAnalyzed,
    authentic_pct: authenticPct,
    suspicious_pct: suspiciousPct,
    fake_pct: fakePct,
    ...(hasUsableToken(aiSummary) ? { ai_summary: aiSummary } : {}),
  } as unknown as ReviewAnalysisSummary;
}

function compactParsedUrl(rawParsed: unknown): ParsedEcommerceUrl {
  const out: Record<string, unknown> = {};
  if (!isPlainOrDelegatedRecord(rawParsed)) {
    return out as unknown as ParsedEcommerceUrl;
  }
  let keys: string[];
  try {
    keys = Object.keys(rawParsed);
  } catch {
    return out as unknown as ParsedEcommerceUrl;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    const val = ownProp(rawParsed, key);
    if (
      typeof val === 'string' ||
      typeof val === 'boolean' ||
      (typeof val === 'number' && Number.isFinite(val)) ||
      val === null
    ) {
      setOwnProperty(out, key, val);
    }
  }
  return out as unknown as ParsedEcommerceUrl;
}

function compactCanonicalHrefs(
  rawHrefs: unknown
): Record<string, string> | undefined {
  if (!isPlainOrDelegatedRecord(rawHrefs)) return undefined;
  let keys: string[];
  try {
    keys = Object.keys(rawHrefs);
  } catch {
    return undefined;
  }
  const out: Record<string, string> = {};
  let hasKeys = false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    const val = ownProp(rawHrefs, key);
    if (hasUsableToken(val)) {
      setOwnProperty(out, key, val);
      hasKeys = true;
    }
  }
  return hasKeys ? out : undefined;
}

/**
 * Compacts `UrlInspectionResult` before crossing the `/inspect` RSC boundary
 * into `LazyDeepInspectWorkspace` and `DeepInspectSsrFacade` (DOS/Rate#4626).
 *
 * Strips raw database bloat from `priceHistory.points`, `allOffers`,
 * `matchedOffer`, `masterProduct`, `merchantProfile`, `reviewSummary`,
 * `discountAnalysis`, `radarSignal`, and `suggestions` while preserving all
 * fields needed by SSR facade rendering, client workspace hydration (including
 * `thumbnail` for compare/watchlist toggles), EU Omnibus 30d/90d audit, Deal
 * Radar pills, Markdown/CSV exports, and compact JSON export.
 */
export function compactInspectionForClient(
  inspection: UrlInspectionResult | null | undefined,
  locale?: string | null
): UrlInspectionResult | null {
  if (!isPlainOrDelegatedRecord(inspection)) return null;

  const rawQuery = ownProp(inspection, 'query');
  const rawMatchedType = ownProp(inspection, 'matchedType');
  const matchedType: UrlInspectionResult['matchedType'] =
    typeof rawMatchedType === 'string' &&
    VALID_MATCHED_TYPES.has(rawMatchedType)
      ? (rawMatchedType as UrlInspectionResult['matchedType'])
      : 'not_found';

  const suggestions: MasterProduct[] = [];
  forEachOwnArrayItem(ownProp(inspection, 'suggestions'), (item) => {
    const compacted = compactInspectSuggestion(item, locale);
    if (compacted) suggestions.push(compacted);
  });

  const radarSignal = compactInspectRadarSignal(
    ownProp(inspection, 'radarSignal') as RadarSignal | null | undefined
  );
  const canonicalHrefs = compactCanonicalHrefs(
    ownProp(inspection, 'canonicalHrefs')
  );

  return {
    query: typeof rawQuery === 'string' ? rawQuery : '',
    matchedType,
    parsedUrl: compactParsedUrl(ownProp(inspection, 'parsedUrl')),
    masterProduct: compactInspectMasterProduct(
      ownProp(inspection, 'masterProduct') as MasterProduct | null | undefined,
      locale
    ),
    matchedOffer: compactInspectOffer(
      ownProp(inspection, 'matchedOffer') as MerchantOffer | null | undefined
    ),
    allOffers: compactInspectOffers(
      ownProp(inspection, 'allOffers') as readonly MerchantOffer[] | undefined
    ),
    discountAnalysis: compactInspectDiscountAnalysis(
      ownProp(inspection, 'discountAnalysis') as
        OfferDiscountAnalysis | null | undefined
    ),
    priceHistory: compactInspectPriceHistory(
      ownProp(inspection, 'priceHistory') as
        MasterProductPriceHistorySummary | null | undefined
    ),
    reviewSummary: compactInspectReviewSummary(
      ownProp(inspection, 'reviewSummary') as
        ReviewAnalysisSummary | null | undefined
    ),
    merchantProfile: compactInspectMerchantProfile(
      ownProp(inspection, 'merchantProfile') as
        MerchantSummary | null | undefined
    ),
    suggestions,
    ...(radarSignal !== null ? { radarSignal } : {}),
    ...(canonicalHrefs !== undefined ? { canonicalHrefs } : {}),
  };
}
