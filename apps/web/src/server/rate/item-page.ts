import 'server-only';
import { createHash } from 'node:crypto';
import { cache } from 'react';
import {
  getItemUnknownVariantOffers as _getItemUnknownVariantOffers,
  getMasterProductPriceHistory as _getPriceHistoryForOffers,
  ItemModelUnavailableError,
  type CatalogSlugResolution,
  type MasterProduct,
  type MerchantOffer,
  type MasterProductPriceHistorySummary,
  type OfferDiscountAnalysis,
  type RateItem,
  type RateItemVariant,
} from '../../lib/rate-api';
import {
  computeProductRadarSignal,
  getCachedMasterProductBySlug,
  getCachedMasterProductOffers,
  getCachedMasterProductPriceHistory,
} from '@/server/rate';
import { EMPTY_RADAR_SIGNAL, type RadarSignal } from '@/lib/deal-radar';
import {
  freshMarketStats,
  isOfferCurrent,
  isOfferNonNew,
  productMarketStats,
  toOfferAvailability,
} from '@/lib/product-market-stats';
import type { ItemSizePanelData } from '@/lib/item-size-panel';
import {
  listingCountForSaleState,
  masterSaleState,
  saleStateLabelKey,
} from '@/lib/sale-state';
import {
  resolveMerchantPricingRisk,
  usableImageUrls,
} from '@/lib/rate-domain-core';
import { buildLocalizedDisplayNames } from '@/lib/product-display-title';
import { getCachedCatalogSlugResolution } from './item-route';
import { createLogger } from '@/lib/logger';
import {
  RATE_CACHE_TAGS,
  productCacheTag,
  withRateDataCache,
} from './cache-tags';
import { isPlainRecord } from '@/lib/client-guards';

const log = createLogger('server.item-page');

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);
const MAX_SAFE_COPY_DEPTH = 6;

function ownProp(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function hasOwnIndex(arr: readonly unknown[], index: number): boolean {
  return Object.prototype.hasOwnProperty.call(arr, index);
}

function denseArrayElements(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (hasOwnIndex(value, i)) {
      out.push(value[i]);
    }
  }
  return out;
}

function copySafeOwnValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_SAFE_COPY_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of denseArrayElements(value)) {
      const copied = copySafeOwnValue(item, depth + 1);
      if (copied !== undefined) out.push(copied);
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const entries = new Map<string, unknown>();
    for (const key of Object.keys(value)) {
      if (UNSAFE_OBJECT_KEYS.has(key)) continue;
      const copied = copySafeOwnValue(ownProp(value, key), depth + 1);
      if (copied !== undefined) {
        entries.set(key, copied);
      }
    }
    return Object.fromEntries(entries);
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  return undefined;
}

function copySafeOwnRecord(
  record: Record<string, unknown>
): Record<string, unknown> {
  const entries = new Map<string, unknown>();
  for (const key of Object.keys(record)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) continue;
    const copied = copySafeOwnValue(ownProp(record, key), 1);
    if (copied !== undefined) {
      entries.set(key, copied);
    }
  }
  return Object.fromEntries(entries);
}

function readStringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readFiniteNumberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readNullableFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readFinitePrice(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

function readErrorDetails(error: unknown): {
  code: string | undefined;
  message: string;
  status: number | undefined;
} {
  if (error instanceof Error) {
    return {
      code: undefined,
      message: error.message || error.name || 'Error',
      status: undefined,
    };
  }
  if (isPlainRecord(error)) {
    const rawCode = ownProp(error, 'code');
    const rawMessage = ownProp(error, 'message');
    const rawStatus = ownProp(error, 'status');
    const code = typeof rawCode === 'string' && rawCode ? rawCode : undefined;
    const message =
      typeof rawMessage === 'string' && rawMessage
        ? rawMessage
        : (code ?? 'Unknown error');
    const status =
      typeof rawStatus === 'number' && Number.isFinite(rawStatus)
        ? rawStatus
        : undefined;
    return { code, message, status };
  }
  return {
    code: undefined,
    message: typeof error === 'string' && error ? error : 'Unknown error',
    status: undefined,
  };
}

function emptyRateItem(): RateItem {
  return {
    id: '',
    item_key: '',
    slug: '',
    name: '',
    brand: '',
    model: '',
    category_id: null,
    default_variant_id: null,
    min_price: 0,
    max_price: 0,
    price_variant_count: 0,
    merchant_count: 0,
    listing_count: 0,
    unknown_variant_listing_count: 0,
    updated_at: null,
  };
}

function normalizeRateItem(raw: unknown): RateItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug) return null;
  return {
    id,
    item_key: readStringOrEmpty(ownProp(raw, 'item_key')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model: readStringOrEmpty(ownProp(raw, 'model')),
    category_id: readNullableString(ownProp(raw, 'category_id')),
    default_variant_id: readNullableString(ownProp(raw, 'default_variant_id')),
    min_price: readFiniteNumberOrZero(ownProp(raw, 'min_price')),
    max_price: readFiniteNumberOrZero(ownProp(raw, 'max_price')),
    price_variant_count: readFiniteNumberOrZero(
      ownProp(raw, 'price_variant_count')
    ),
    merchant_count: readFiniteNumberOrZero(ownProp(raw, 'merchant_count')),
    listing_count: readFiniteNumberOrZero(ownProp(raw, 'listing_count')),
    unknown_variant_listing_count: readFiniteNumberOrZero(
      ownProp(raw, 'unknown_variant_listing_count')
    ),
    updated_at: readNullableString(ownProp(raw, 'updated_at')),
  };
}

function normalizeRateItemVariant(raw: unknown): RateItemVariant | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug) return null;
  return {
    id,
    item_id: readStringOrEmpty(ownProp(raw, 'item_id')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    variant_key: readStringOrEmpty(ownProp(raw, 'variant_key')),
    variant_name: readNullableString(ownProp(raw, 'variant_name')),
    sort_order: readNullableFiniteNumber(ownProp(raw, 'sort_order')),
    storage_gb: readNullableFiniteNumber(ownProp(raw, 'storage_gb')),
    min_price: readFiniteNumberOrZero(ownProp(raw, 'min_price')),
    max_price: readFiniteNumberOrZero(ownProp(raw, 'max_price')),
    merchant_count: readFiniteNumberOrZero(ownProp(raw, 'merchant_count')),
  };
}

function normalizeMasterProduct(raw: unknown): MasterProduct | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug) return null;
  const safeBase = copySafeOwnRecord(raw);
  const rawImages = ownProp(raw, 'images');
  const rawMetadata = ownProp(raw, 'metadata');
  const rawSpecs = ownProp(raw, 'specifications');
  const rawDisplayNames = ownProp(raw, 'display_names');

  const safeImages = Array.isArray(rawImages)
    ? denseArrayElements(rawImages).filter(
        (item): item is string => typeof item === 'string'
      )
    : [];
  if (!isPlainRecord(rawDisplayNames)) {
    delete safeBase.display_names;
  }

  return {
    ...safeBase,
    id,
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model_key: readStringOrEmpty(ownProp(raw, 'model_key')),
    min_price: readFiniteNumberOrZero(ownProp(raw, 'min_price')),
    max_price: readFiniteNumberOrZero(ownProp(raw, 'max_price')),
    merchant_count: readFiniteNumberOrZero(ownProp(raw, 'merchant_count')),
    thumbnail: readNullableString(ownProp(raw, 'thumbnail')),
    images: safeImages,
    metadata: isPlainRecord(rawMetadata) ? copySafeOwnRecord(rawMetadata) : {},
    specifications: isPlainRecord(rawSpecs) ? copySafeOwnRecord(rawSpecs) : {},
    ...(isPlainRecord(rawDisplayNames)
      ? { display_names: copySafeOwnRecord(rawDisplayNames) }
      : {}),
  } as unknown as MasterProduct;
}

function normalizeOfferMerchant(raw: unknown): MerchantOffer['merchant'] {
  if (!isPlainRecord(raw)) {
    return {
      id: '',
      name: '',
      platform: '',
      is_official: false,
      rating_star: null,
      follower_count: 0,
      location: null,
      risk_score: null,
      dosafe_risk_score: null,
      review_risk_score: null,
      review_risk_breakdown: null,
    };
  }
  const rawBreakdown = ownProp(raw, 'review_risk_breakdown');
  const pricingRisk = resolveMerchantPricingRisk(raw);
  return {
    id: readStringOrEmpty(ownProp(raw, 'id')),
    name: readStringOrEmpty(ownProp(raw, 'name')),
    platform: readStringOrEmpty(ownProp(raw, 'platform')),
    is_official: ownProp(raw, 'is_official') === true,
    rating_star: readNullableFiniteNumber(ownProp(raw, 'rating_star')),
    follower_count: readFiniteNumberOrZero(ownProp(raw, 'follower_count')),
    location: readNullableString(ownProp(raw, 'location')),
    risk_score: readNullableFiniteNumber(ownProp(raw, 'risk_score')),
    dosafe_risk_score:
      ownProp(raw, 'dosafe_risk_known') === false
        ? null
        : readNullableFiniteNumber(ownProp(raw, 'dosafe_risk_score')),
    pricing_risk_score: pricingRisk?.score ?? null,
    pricing_risk: pricingRisk,
    review_risk_score: readNullableFiniteNumber(
      ownProp(raw, 'review_risk_score')
    ),
    review_risk_breakdown: isPlainRecord(rawBreakdown)
      ? copySafeOwnRecord(rawBreakdown)
      : null,
    ...(ownProp(raw, 'bait_price_warning') === true
      ? { bait_price_warning: true }
      : {}),
  };
}

function normalizeOffer(raw: unknown): MerchantOffer | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  if (!id) return null;
  const safeBase = copySafeOwnRecord(raw);
  const rawCurrency = ownProp(raw, 'currency');
  const currency =
    rawCurrency === 'PCT' || rawCurrency === 'VND' ? rawCurrency : undefined;
  if (!currency) {
    delete safeBase.currency;
  }
  return {
    ...safeBase,
    id,
    platform: readStringOrEmpty(ownProp(raw, 'platform')),
    title: readStringOrEmpty(ownProp(raw, 'title')),
    price_current: readFiniteNumberOrZero(ownProp(raw, 'price_current')),
    price_original: readNullableFiniteNumber(ownProp(raw, 'price_original')),
    ...(currency ? { currency } : {}),
    stock: readFiniteNumberOrZero(ownProp(raw, 'stock')),
    rating_star: readFiniteNumberOrZero(ownProp(raw, 'rating_star')),
    rating_count: readFiniteNumberOrZero(ownProp(raw, 'rating_count')),
    url: readStringOrEmpty(ownProp(raw, 'url')),
    availability: toOfferAvailability(ownProp(raw, 'availability')),
    observed_at: readNullableString(ownProp(raw, 'observed_at')),
    merchant: normalizeOfferMerchant(ownProp(raw, 'merchant')),
  } as MerchantOffer;
}

function normalizeOfferList(raw: unknown): MerchantOffer[] {
  const out: MerchantOffer[] = [];
  for (const item of denseArrayElements(raw)) {
    const normalized = normalizeOffer(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

function normalizeByOfferMap(
  raw: unknown
): MasterProductPriceHistorySummary['byOffer'] {
  if (!isPlainRecord(raw)) return {};
  const entries = new Map<string, OfferDiscountAnalysis>();
  for (const key of Object.keys(raw)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) continue;
    const entry = ownProp(raw, key);
    if (!isPlainRecord(entry)) continue;
    entries.set(
      key,
      copySafeOwnRecord(entry) as unknown as OfferDiscountAnalysis
    );
  }
  return Object.fromEntries(
    entries
  ) as MasterProductPriceHistorySummary['byOffer'];
}

function normalizePriceHistorySummary(
  raw: unknown
): MasterProductPriceHistorySummary {
  if (!isPlainRecord(raw)) {
    return {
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
  }
  const points = denseArrayElements(ownProp(raw, 'points'))
    .filter(isPlainRecord)
    .map((point) => copySafeOwnRecord(point));
  return {
    points: points as unknown as MasterProductPriceHistorySummary['points'],
    byOffer: normalizeByOfferMap(ownProp(raw, 'byOffer')),
    lowestEverPrice: readNullableFiniteNumber(ownProp(raw, 'lowestEverPrice')),
    lowestEverDate: readNullableString(ownProp(raw, 'lowestEverDate')),
    lowestEverMerchant: readNullableString(ownProp(raw, 'lowestEverMerchant')),
    highestEverPrice: readNullableFiniteNumber(
      ownProp(raw, 'highestEverPrice')
    ),
    currentMinPrice: readNullableFiniteNumber(ownProp(raw, 'currentMinPrice')),
    fakeDiscountCount: readFiniteNumberOrZero(
      ownProp(raw, 'fakeDiscountCount')
    ),
    genuineDealCount: readFiniteNumberOrZero(ownProp(raw, 'genuineDealCount')),
  };
}

function normalizeRadarSignal(raw: unknown): RadarSignal {
  if (!isPlainRecord(raw)) {
    return { ...EMPTY_RADAR_SIGNAL };
  }
  const rawVerdict = ownProp(raw, 'verdict');
  const verdict =
    rawVerdict === 'genuine_deal' ||
    rawVerdict === 'fake_sale_trap' ||
    rawVerdict === 'none'
      ? rawVerdict
      : 'none';
  const rawCurrency = ownProp(raw, 'currency');
  const currency =
    rawCurrency === 'PCT' || rawCurrency === 'VND' ? rawCurrency : undefined;
  const rawGenuineDeal = ownProp(raw, 'genuineDeal');
  const rawFakeSaleTrap = ownProp(raw, 'fakeSaleTrap');
  const rawPriceSpread = ownProp(raw, 'priceSpread');

  return {
    verdict,
    ...(currency ? { currency } : {}),
    savingsPct: readFiniteNumberOrZero(ownProp(raw, 'savingsPct')),
    fakeMarkupPct: readFiniteNumberOrZero(ownProp(raw, 'fakeMarkupPct')),
    spreadPct: readFiniteNumberOrZero(ownProp(raw, 'spreadPct')),
    genuineDeal: isPlainRecord(rawGenuineDeal)
      ? (copySafeOwnRecord(
          rawGenuineDeal
        ) as unknown as RadarSignal['genuineDeal'])
      : null,
    fakeSaleTrap: isPlainRecord(rawFakeSaleTrap)
      ? (copySafeOwnRecord(
          rawFakeSaleTrap
        ) as unknown as RadarSignal['fakeSaleTrap'])
      : null,
    priceSpread: isPlainRecord(rawPriceSpread)
      ? (copySafeOwnRecord(
          rawPriceSpread
        ) as unknown as RadarSignal['priceSpread'])
      : null,
  };
}

function normalizeCatalogSlugResolution(
  raw: unknown
): { kind: 'variant'; retired: false } | null {
  if (!isPlainRecord(raw)) return null;
  if (ownProp(raw, 'kind') !== 'variant') return null;
  if (ownProp(raw, 'retired')) return null;
  return { kind: 'variant', retired: false };
}

function safeJsonByteLength(value: unknown, fallback: string): number {
  try {
    const serialized = JSON.stringify(value);
    return Buffer.byteLength(
      typeof serialized === 'string' ? serialized : fallback,
      'utf8'
    );
  } catch {
    return Buffer.byteLength(fallback, 'utf8');
  }
}

export interface ItemPageDeps {
  readonly getCatalogSlugResolution?: (
    slug: string
  ) => Promise<CatalogSlugResolution | null>;
  readonly getMasterProductBySlug?: (
    slug: string
  ) => Promise<MasterProduct | null>;
  readonly getMasterProductOffers?: (
    masterProductId: string
  ) => Promise<MerchantOffer[]>;
  readonly getMasterProductPriceHistory?: (
    masterProductId: string,
    offers?: MerchantOffer[]
  ) => Promise<MasterProductPriceHistorySummary>;
  readonly getItemUnknownVariantOffers?: (
    itemId: string
  ) => Promise<MerchantOffer[]>;
  readonly getUnknownPriceHistory?: (
    itemId: string,
    offers: MerchantOffer[]
  ) => Promise<MasterProductPriceHistorySummary['byOffer']>;
  readonly computeRadarSignal?: (
    product: MasterProduct,
    inStockOffers: MerchantOffer[]
  ) => RadarSignal;
}

interface ResolvedItemPageDeps {
  getCatalogSlugResolution: (
    slug: string
  ) => Promise<CatalogSlugResolution | null>;
  getMasterProductBySlug: (slug: string) => Promise<MasterProduct | null>;
  getMasterProductOffers: (masterProductId: string) => Promise<MerchantOffer[]>;
  getMasterProductPriceHistory: (
    masterProductId: string,
    offers?: MerchantOffer[]
  ) => Promise<MasterProductPriceHistorySummary>;
  getItemUnknownVariantOffers: (
    itemId: string,
    itemSlug: string
  ) => Promise<MerchantOffer[]>;
  getUnknownPriceHistory: (
    itemId: string,
    itemSlug: string,
    offers: MerchantOffer[]
  ) => Promise<MasterProductPriceHistorySummary['byOffer']>;
  computeRadarSignal: (
    product: MasterProduct,
    inStockOffers: MerchantOffer[]
  ) => RadarSignal;
}

function readDepFn<T extends (...args: never[]) => unknown>(
  deps: Record<string, unknown> | null,
  key: string
): T | null {
  if (!deps) return null;
  const candidate = ownProp(deps, key);
  return typeof candidate === 'function' ? (candidate as T) : null;
}

function resolveDeps(deps?: ItemPageDeps): ResolvedItemPageDeps {
  const safeDeps = isPlainRecord(deps) ? deps : null;
  const customUnknownOffers = readDepFn<
    NonNullable<ItemPageDeps['getItemUnknownVariantOffers']>
  >(safeDeps, 'getItemUnknownVariantOffers');
  const customUnknownHistory = readDepFn<
    NonNullable<ItemPageDeps['getUnknownPriceHistory']>
  >(safeDeps, 'getUnknownPriceHistory');

  return {
    getCatalogSlugResolution:
      readDepFn<NonNullable<ItemPageDeps['getCatalogSlugResolution']>>(
        safeDeps,
        'getCatalogSlugResolution'
      ) ?? getCachedCatalogSlugResolution,
    getMasterProductBySlug:
      readDepFn<NonNullable<ItemPageDeps['getMasterProductBySlug']>>(
        safeDeps,
        'getMasterProductBySlug'
      ) ?? getCachedMasterProductBySlug,
    getMasterProductOffers:
      readDepFn<NonNullable<ItemPageDeps['getMasterProductOffers']>>(
        safeDeps,
        'getMasterProductOffers'
      ) ?? getCachedMasterProductOffers,
    getMasterProductPriceHistory:
      readDepFn<NonNullable<ItemPageDeps['getMasterProductPriceHistory']>>(
        safeDeps,
        'getMasterProductPriceHistory'
      ) ?? getCachedMasterProductPriceHistory,
    getItemUnknownVariantOffers: customUnknownOffers
      ? (itemId: string) => customUnknownOffers(itemId)
      : _getCachedUnknownOffers,
    getUnknownPriceHistory: customUnknownHistory
      ? (itemId: string, _itemSlug: string, offers: MerchantOffer[]) =>
          customUnknownHistory(itemId, offers)
      : _getCachedUnknownByOffer,
    computeRadarSignal:
      readDepFn<NonNullable<ItemPageDeps['computeRadarSignal']>>(
        safeDeps,
        'computeRadarSignal'
      ) ?? computeProductRadarSignal,
  };
}

/** One size of an Item with the data its offers and history panels need. */
export interface ItemPageVariant {
  variant: RateItemVariant;
  product: MasterProduct;
  offers: MerchantOffer[];
  priceHistory: MasterProductPriceHistorySummary;
  radarSignal: RadarSignal;
}

export interface ItemPageContext {
  item: RateItem;
  /** Sizes with a published master, in display order. */
  variants: ItemPageVariant[];
  /** Listings of the Item whose size is not stated (Q2): never a "from". */
  unknownOffers: MerchantOffer[];
  /** The price-history verdict of each of those listings (DOS/Rate#1281). */
  unknownByOffer: MasterProductPriceHistorySummary['byOffer'];
}

/**
 * The size an Item URL renders: the planned one while its read succeeded,
 * else the first loaded size with a price, else the first loaded size. Null
 * when no size loaded, and the page reads the planned size as before.
 */
export function pickRenderedSize(
  loaded: readonly ItemPageVariant[],
  plannedSlug: string
): ItemPageVariant | null {
  const entries = denseArrayElements(loaded);
  const bySlug = new Map<string, ItemPageVariant>();
  let firstPriced: ItemPageVariant | null = null;
  let firstLoaded: ItemPageVariant | null = null;

  for (const entry of entries) {
    if (!isPlainRecord(entry)) continue;
    const rawVariant = ownProp(entry, 'variant');
    const rawProduct = ownProp(entry, 'product');
    if (!isPlainRecord(rawVariant) || !isPlainRecord(rawProduct)) continue;
    const slug = readNonEmptyString(ownProp(rawVariant, 'slug'));
    if (!slug) continue;
    const candidate = entry as unknown as ItemPageVariant;
    if (!firstLoaded) firstLoaded = candidate;
    if (!bySlug.has(slug)) {
      bySlug.set(slug, candidate);
    }
    if (!firstPriced && readFinitePrice(ownProp(rawProduct, 'min_price')) > 0) {
      firstPriced = candidate;
    }
  }

  const cleanPlanned =
    typeof plannedSlug === 'string' ? plannedSlug.trim() : '';
  if (cleanPlanned && bySlug.has(cleanPlanned)) {
    return bySlug.get(cleanPlanned) ?? null;
  }
  return firstPriced ?? firstLoaded ?? null;
}

const _getCachedUnknownOffers = cache((itemId: string, itemSlug: string) =>
  withRateDataCache(
    _getItemUnknownVariantOffers,
    ['rate-item-unknown-v3', itemId],
    {
      revalidate: 1800,
      tags: [
        RATE_CACHE_TAGS.PRODUCTS,
        RATE_CACHE_TAGS.OFFERS,
        productCacheTag(itemSlug),
      ],
    }
  )(itemId)
);

// The history verdicts of the unknown-size listings, keyed by Item and by the
// listings' current prices, like a variant's history (DOS/Rate#1281). Only
// `byOffer` is used, so the all-time low/high reads are skipped.
const _getCachedUnknownByOffer = cache(
  (itemId: string, itemSlug: string, offers: MerchantOffer[]) => {
    const safeOffers = normalizeOfferList(offers);
    return withRateDataCache(
      async (id: string) =>
        normalizeByOfferMap(
          ownProp(
            (await _getPriceHistoryForOffers(id, safeOffers, {
              allTime: false,
            })) as unknown as Record<string, unknown>,
            'byOffer'
          )
        ),
      [
        // v2: exclude non-new/already-activated listing titles from price history (DOS/Rate#4818).
        'rate-item-unknown-history-v2',
        itemId,
        // A hash, so the key stays short however many listings there are.
        createHash('sha256')
          .update(
            safeOffers
              .map(
                (o) =>
                  `${o.id}:${o.price_current}:${o.price_original ?? ''}:${toOfferAvailability(o.availability) ?? ''}:${isOfferNonNew(o) ? '1' : '0'}`
              )
              .join('|')
          )
          .digest('hex'),
      ],
      {
        revalidate: 1800,
        tags: [
          RATE_CACHE_TAGS.PRICE_HISTORY,
          RATE_CACHE_TAGS.OFFERS,
          productCacheTag(itemSlug),
        ],
      }
    )(itemId);
  }
);

const ITEM_PAGE_CONTEXT_DEP_KEYS = [
  'getMasterProductBySlug',
  'getMasterProductOffers',
  'getMasterProductPriceHistory',
  'getItemUnknownVariantOffers',
  'getUnknownPriceHistory',
  'computeRadarSignal',
] as const;

function hasCustomContextDeps(deps?: ItemPageDeps): boolean {
  const safeDeps = isPlainRecord(deps) ? deps : null;
  if (!safeDeps) return false;
  for (const key of ITEM_PAGE_CONTEXT_DEP_KEYS) {
    if (readDepFn(safeDeps, key) !== null) return true;
  }
  return false;
}

async function _loadItemPageContextImpl(
  safeItem: RateItem,
  safeVariants: readonly RateItemVariant[],
  resolvedDeps: ResolvedItemPageDeps
): Promise<ItemPageContext> {
  const [loaded, { unknownOffers, unknownByOffer }] = await Promise.all([
    Promise.all(
      safeVariants.map(async (variant): Promise<ItemPageVariant | null> => {
        try {
          const product = normalizeMasterProduct(
            await resolvedDeps.getMasterProductBySlug(variant.slug)
          );
          if (!product) return null;
          const offers = normalizeOfferList(
            await resolvedDeps.getMasterProductOffers(product.id)
          );
          const priceHistory = normalizePriceHistorySummary(
            await resolvedDeps.getMasterProductPriceHistory(product.id, offers)
          );
          const inStock = offers.filter((o) => isOfferCurrent(o));
          const radarSignal = normalizeRadarSignal(
            resolvedDeps.computeRadarSignal(product, inStock)
          );
          return {
            variant,
            product,
            offers,
            priceHistory,
            radarSignal,
          };
        } catch (err) {
          const details = readErrorDetails(err);
          log.error('item size read failed; size left out', {
            item: safeItem.slug,
            variant: variant.slug,
            message: details.message,
            ...(details.code ? { code: details.code } : {}),
          });
          return null;
        }
      })
    ),
    // Chain unknownOffers -> unknownByOffer in parallel with variant reads so
    // unknown-size history verdicts never wait for every variant to settle.
    resolvedDeps
      .getItemUnknownVariantOffers(safeItem.id, safeItem.slug)
      .then(normalizeOfferList)
      .catch((err: unknown) => {
        const details = readErrorDetails(err);
        log.error('unknown-size offers read failed; group left out', {
          item: safeItem.slug,
          message: details.message,
          ...(details.code ? { code: details.code } : {}),
        });
        return [] as MerchantOffer[];
      })
      .then(async (offers) => {
        const byOffer =
          offers.length === 0
            ? {}
            : await resolvedDeps
                .getUnknownPriceHistory(safeItem.id, safeItem.slug, offers)
                .then(normalizeByOfferMap)
                .catch((err: unknown) => {
                  const details = readErrorDetails(err);
                  log.error('unknown-size history read failed; no verdicts', {
                    item: safeItem.slug,
                    message: details.message,
                    ...(details.code ? { code: details.code } : {}),
                  });
                  return {};
                });
        return { unknownOffers: offers, unknownByOffer: byOffer };
      }),
  ]);
  return {
    item: safeItem,
    variants: loaded.filter((v): v is ItemPageVariant => v !== null),
    unknownOffers,
    unknownByOffer,
  };
}

// Request-scoped deduplication keyed on primitive serialized item + variants
// so generateMetadata and ProductDetailView share a single lookup even when
// resolveItemRoute produces distinct normalized object references per call.
const _loadCachedItemPageContext = cache(
  (itemJson: string, variantsJson: string): Promise<ItemPageContext> => {
    const safeItem = JSON.parse(itemJson) as RateItem;
    const safeVariants = JSON.parse(variantsJson) as RateItemVariant[];
    return _loadItemPageContextImpl(
      safeItem,
      safeVariants,
      resolveDeps(undefined)
    );
  }
);

/**
 * Everything the Item page shows per size, read through the same cached
 * per-master readers as the variant pages (DOS/Rate#1154). A size whose
 * master is gone, or whose read fails, is left out rather than shown with no
 * offers; so is the "storage not stated" group when its read fails. The size
 * the page renders is read again by the page itself, which fails as before.
 */
export async function loadItemPageContext(
  item: RateItem,
  variants: readonly RateItemVariant[],
  deps?: ItemPageDeps
): Promise<ItemPageContext> {
  const safeItem = normalizeRateItem(item);
  if (!safeItem) {
    return {
      item: emptyRateItem(),
      variants: [],
      unknownOffers: [],
      unknownByOffer: {},
    };
  }
  const safeVariants: RateItemVariant[] = [];
  for (const rawVariant of denseArrayElements(variants)) {
    const normalized = normalizeRateItemVariant(rawVariant);
    if (normalized) safeVariants.push(normalized);
  }
  if (hasCustomContextDeps(deps)) {
    return _loadItemPageContextImpl(safeItem, safeVariants, resolveDeps(deps));
  }
  return _loadCachedItemPageContext(
    JSON.stringify(safeItem),
    JSON.stringify(safeVariants)
  );
}

/**
 * One size's panels as plain data (DOS/Rate#1285): what the price strip, the
 * history chart and the offer table need, with the same stats and sale state
 * the server-rendered panels use.
 */
function toItemSizePanelData(v: {
  product: MasterProduct;
  offers: MerchantOffer[];
  priceHistory: MasterProductPriceHistorySummary;
  radarSignal: RadarSignal;
}): ItemSizePanelData {
  const productRecord = v.product as unknown as Record<string, unknown>;
  const inStock = v.offers.filter((o) => isOfferCurrent(o));
  const stats = freshMarketStats(productMarketStats(v.product), v.offers);
  const rawMetadata = ownProp(productRecord, 'metadata');
  const rawSpecs = ownProp(productRecord, 'specifications');
  const rawAvailability = isPlainRecord(rawSpecs)
    ? ownProp(rawSpecs, 'availability')
    : undefined;
  const rawStatus = isPlainRecord(rawAvailability)
    ? ownProp(rawAvailability, 'status')
    : undefined;
  const safeMetadata = isPlainRecord(rawMetadata)
    ? Object.assign(Object.create(null), copySafeOwnRecord(rawMetadata))
    : undefined;
  const saleState = masterSaleState({
    minPrice: stats.minPrice,
    listingCount: listingCountForSaleState(v.offers.length, inStock.length),
    metadata: safeMetadata,
    availabilityStatus: typeof rawStatus === 'string' ? rawStatus : undefined,
  });
  const rawDisplayNames = buildLocalizedDisplayNames(v.product);
  const displayNames = isPlainRecord(rawDisplayNames)
    ? (copySafeOwnRecord(
        rawDisplayNames as Record<string, unknown>
      ) as ItemSizePanelData['product']['display_names'])
    : undefined;
  const validImages = usableImageUrls([
    v.product.thumbnail,
    ...denseArrayElements(v.product.images),
  ]);
  const image =
    hasOwnIndex(validImages, 0) && typeof validImages[0] === 'string'
      ? validImages[0]
      : null;
  return {
    product: {
      id: v.product.id,
      slug: v.product.slug,
      name: v.product.name,
      ...(displayNames ? { display_names: displayNames } : {}),
      brand: v.product.brand,
      model_key: v.product.model_key,
      image,
    },
    offers: v.offers,
    priceHistory: v.priceHistory,
    radarSignal: v.radarSignal,
    stats: {
      minPrice: stats.minPrice,
      maxPrice: stats.maxPrice,
      sellerCount: stats.sellerCount,
    },
    saleState,
    saleStateKey: saleState === 'on_sale' ? null : saleStateLabelKey(saleState),
  };
}

/** About how many bytes the given sizes' panel data adds to a page. */
export function itemSizePanelBytes(
  variants: readonly ItemPageVariant[]
): number {
  let total = 0;
  for (const entry of denseArrayElements(variants)) {
    if (!isPlainRecord(entry)) continue;
    const rawOffers = ownProp(entry, 'offers');
    const safeOffers = Array.isArray(rawOffers)
      ? denseArrayElements(rawOffers)
      : [];
    const rawHistory = ownProp(entry, 'priceHistory');
    const safeHistory = isPlainRecord(rawHistory)
      ? copySafeOwnRecord(rawHistory)
      : {};
    total +=
      // UTF-8 bytes, as sent: Vietnamese titles take more than one each.
      safeJsonByteLength(safeOffers, '[]') +
      safeJsonByteLength(safeHistory, '{}');
  }
  return total;
}

/**
 * One size's panel data for `/api/v1/rate/item-size/{slug}`, through the same
 * cached readers as the page. Null when the Item tables are missing, and for a
 * slug that is no published size of a published Item (a draft Item, a retired
 * size, a master with no Item).
 */
export async function loadItemSizePanel(
  variantSlug: string,
  deps?: ItemPageDeps
): Promise<ItemSizePanelData | null> {
  const cleanSlug = readNonEmptyString(variantSlug);
  if (!cleanSlug) return null;
  const resolvedDeps = resolveDeps(deps);
  let rawResolution: unknown;
  try {
    rawResolution = await resolvedDeps.getCatalogSlugResolution(cleanSlug);
  } catch (err) {
    if (err instanceof ItemModelUnavailableError) return null;
    throw err;
  }
  const resolution = normalizeCatalogSlugResolution(rawResolution);
  if (!resolution) return null;
  const product = normalizeMasterProduct(
    await resolvedDeps.getMasterProductBySlug(cleanSlug)
  );
  if (!product) return null;
  const offers = normalizeOfferList(
    await resolvedDeps.getMasterProductOffers(product.id)
  );
  const priceHistory = normalizePriceHistorySummary(
    await resolvedDeps.getMasterProductPriceHistory(product.id, offers)
  );
  const inStock = offers.filter((o) => isOfferCurrent(o));
  const radarSignal = normalizeRadarSignal(
    resolvedDeps.computeRadarSignal(product, inStock)
  );
  return toItemSizePanelData({
    product,
    offers,
    priceHistory,
    radarSignal,
  });
}
