import type {
  CrossPlatformDealRadarItem,
  CrossPlatformPriceSpreadItem,
} from './deal-radar';
import { resolveStoreBrand, type StoreBrandMeta } from './store-brands';

export interface RadarStoreOption {
  readonly key: string;
  readonly brand: StoreBrandMeta;
  readonly count: number;
  readonly genuineCount: number;
  readonly trapCount: number;
  readonly spreadCount: number;
}

/**
 * Normalizes a raw Deal Radar platform/store string to canonical `StoreBrandMeta`,
 * returning `null` for blank or unparseable values.
 */
export function normalizeRadarStoreKey(
  platform: unknown
): StoreBrandMeta | null {
  if (typeof platform !== 'string' || !platform.trim()) {
    return null;
  }
  const brand = resolveStoreBrand(platform);
  if (!brand.key || brand.key === 'store' || brand.key === 'all') {
    return null;
  }
  return brand;
}

/**
 * Aggregates distinct stores present in the category-filtered Deal Radar slices
 * with deterministic counts and ordering (total desc, genuine desc, label asc).
 */
export function summarizeRadarStores(
  genuineDeals: readonly Pick<CrossPlatformDealRadarItem, 'platform'>[],
  fakeSaleTraps: readonly Pick<CrossPlatformDealRadarItem, 'platform'>[],
  priceSpreadLeaders: readonly Pick<
    CrossPlatformPriceSpreadItem,
    'cheapestPlatform' | 'priciestPlatform'
  >[]
): RadarStoreOption[] {
  const buckets = new Map<
    string,
    {
      brand: StoreBrandMeta;
      genuineCount: number;
      trapCount: number;
      spreadCount: number;
    }
  >();

  const getBucket = (brand: StoreBrandMeta) => {
    let entry = buckets.get(brand.key);
    if (!entry) {
      entry = {
        brand,
        genuineCount: 0,
        trapCount: 0,
        spreadCount: 0,
      };
      buckets.set(brand.key, entry);
    }
    return entry;
  };

  for (const item of genuineDeals) {
    const brand = normalizeRadarStoreKey(item.platform);
    if (brand) {
      getBucket(brand).genuineCount += 1;
    }
  }

  for (const item of fakeSaleTraps) {
    const brand = normalizeRadarStoreKey(item.platform);
    if (brand) {
      getBucket(brand).trapCount += 1;
    }
  }

  for (const spread of priceSpreadLeaders) {
    const cheapest = normalizeRadarStoreKey(spread.cheapestPlatform);
    const priciest = normalizeRadarStoreKey(spread.priciestPlatform);
    if (cheapest) {
      getBucket(cheapest).spreadCount += 1;
    }
    if (priciest && priciest.key !== cheapest?.key) {
      getBucket(priciest).spreadCount += 1;
    }
  }

  return Array.from(buckets.entries())
    .map(([key, entry]) => ({
      key,
      brand: entry.brand,
      count: entry.genuineCount + entry.trapCount + entry.spreadCount,
      genuineCount: entry.genuineCount,
      trapCount: entry.trapCount,
      spreadCount: entry.spreadCount,
    }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (b.genuineCount !== a.genuineCount) {
        return b.genuineCount - a.genuineCount;
      }
      return a.brand.label.localeCompare(b.brand.label, 'en');
    });
}

/**
 * Filters Deal Radar genuine-deal or fake-sale-trap rows by canonical store key.
 */
export function filterRadarItemsByStore<
  T extends Pick<CrossPlatformDealRadarItem, 'platform'>,
>(items: readonly T[], storeKey: string): T[] {
  if (!storeKey || storeKey === 'all') {
    return [...items];
  }
  return items.filter(
    (item) => normalizeRadarStoreKey(item.platform)?.key === storeKey
  );
}

/**
 * Filters Deal Radar price-spread rows where either the cheapest or priciest
 * store matches the selected canonical store key.
 */
export function filterRadarSpreadsByStore<
  T extends Pick<
    CrossPlatformPriceSpreadItem,
    'cheapestPlatform' | 'priciestPlatform'
  >,
>(items: readonly T[], storeKey: string): T[] {
  if (!storeKey || storeKey === 'all') {
    return [...items];
  }
  return items.filter(
    (spread) =>
      normalizeRadarStoreKey(spread.cheapestPlatform)?.key === storeKey ||
      normalizeRadarStoreKey(spread.priciestPlatform)?.key === storeKey
  );
}

/**
 * Keeps the user's selected store when it still exists in the active category's
 * store list, otherwise falls back cleanly to `'all'`.
 */
export function resolveActiveRadarStore(
  selectedStore: string,
  options: readonly RadarStoreOption[]
): string {
  if (
    selectedStore !== 'all' &&
    options.some((opt) => opt.key === selectedStore)
  ) {
    return selectedStore;
  }
  return 'all';
}
