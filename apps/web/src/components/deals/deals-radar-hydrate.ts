import type { MasterProduct } from '@repo/shared-data';
import type { CrossPlatformDealRadarResponse } from '@/lib/deal-radar-client';
import {
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';

type RadarEntryKind = 'deal' | 'spread';

interface FieldSpec {
  readonly entryKey: string;
  readonly metaKey: keyof SharedRadarMeta;
  readonly kinds: readonly RadarEntryKind[];
}

interface SharedRadarMeta {
  productName?: unknown;
  brand?: unknown;
  categorySlug?: unknown;
  imageUrl?: unknown;
  itemSlug?: unknown;
  expertRating?: unknown;
  minPrice?: unknown;
  maxPrice?: unknown;
  medianPrice?: unknown;
}

const SHARED_FIELD_SPECS: readonly FieldSpec[] = [
  {
    entryKey: 'productName',
    metaKey: 'productName',
    kinds: ['deal', 'spread'],
  },
  { entryKey: 'brand', metaKey: 'brand', kinds: ['deal', 'spread'] },
  {
    entryKey: 'categorySlug',
    metaKey: 'categorySlug',
    kinds: ['deal', 'spread'],
  },
  { entryKey: 'imageUrl', metaKey: 'imageUrl', kinds: ['deal', 'spread'] },
  { entryKey: 'itemSlug', metaKey: 'itemSlug', kinds: ['deal', 'spread'] },
  { entryKey: 'jreviewsScore10', metaKey: 'expertRating', kinds: ['deal'] },
  { entryKey: 'priceCurrent', metaKey: 'minPrice', kinds: ['deal'] },
  { entryKey: 'minPrice', metaKey: 'minPrice', kinds: ['spread'] },
  { entryKey: 'maxPrice', metaKey: 'maxPrice', kinds: ['spread'] },
  { entryKey: 'marketMedianPrice', metaKey: 'medianPrice', kinds: ['deal'] },
  { entryKey: 'medianPrice', metaKey: 'medianPrice', kinds: ['spread'] },
];

const DEAL_FIELD_SPECS = SHARED_FIELD_SPECS.filter((spec) =>
  spec.kinds.includes('deal')
);
const SPREAD_FIELD_SPECS = SHARED_FIELD_SPECS.filter((spec) =>
  spec.kinds.includes('spread')
);

function safeSlugKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (UNSAFE_OBJECT_KEYS.has(value)) return null;
  return value;
}

function hasOwnSafe(obj: Record<string, unknown>, key: string): boolean {
  if (UNSAFE_OBJECT_KEYS.has(key)) return false;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function readProductMeta(product: unknown): {
  slug: string;
  meta: SharedRadarMeta;
} | null {
  if (!isPlainRecord(product)) return null;
  const slug = safeSlugKey(readSafeOwnProp(product, 'slug'));
  if (!slug) return null;

  const meta: SharedRadarMeta = {};
  const name = readSafeOwnProp(product, 'name');
  if (typeof name === 'string' && name.length > 0) meta.productName = name;

  const brand = readSafeOwnProp(product, 'brand');
  if (typeof brand === 'string' && brand.length > 0) meta.brand = brand;

  const metadata = readSafeOwnProp(product, 'metadata');
  const categorySlug = isPlainRecord(metadata)
    ? readSafeOwnProp(metadata, 'category_slug')
    : undefined;
  if (typeof categorySlug === 'string' && categorySlug.length > 0) {
    meta.categorySlug = categorySlug;
  }

  const thumb = readSafeOwnProp(product, 'thumbnail');
  const images = readSafeOwnProp(product, 'images');
  const imageUrl =
    typeof thumb === 'string' && thumb.length > 0
      ? thumb
      : safeIsArray(images) &&
          images.length > 0 &&
          typeof images[0] === 'string' &&
          images[0].length > 0
        ? images[0]
        : undefined;
  if (imageUrl !== undefined) meta.imageUrl = imageUrl;

  const itemSlug = readSafeOwnProp(product, 'item_slug');
  if (typeof itemSlug === 'string' && itemSlug.length > 0) {
    meta.itemSlug = itemSlug;
  }

  const expertRating = readSafeOwnProp(product, 'expert_rating');
  if (typeof expertRating === 'number' && Number.isFinite(expertRating)) {
    meta.expertRating = expertRating;
  }

  const minPrice = readSafeOwnProp(product, 'min_price');
  if (typeof minPrice === 'number' && Number.isFinite(minPrice)) {
    meta.minPrice = minPrice;
  }

  const maxPrice = readSafeOwnProp(product, 'max_price');
  if (typeof maxPrice === 'number' && Number.isFinite(maxPrice)) {
    meta.maxPrice = maxPrice;
  }

  return { slug, meta };
}

function seedMetaBySlug(
  products: readonly MasterProduct[] | null | undefined
): Map<string, SharedRadarMeta> {
  const map = new Map<string, SharedRadarMeta>();
  if (!safeIsArray(products)) return map;
  for (let i = 0; i < products.length; i += 1) {
    const parsed = readProductMeta(products[i]);
    if (!parsed || map.has(parsed.slug)) continue;
    map.set(parsed.slug, parsed.meta);
  }
  return map;
}

function isSameScalar(a: unknown, b: unknown): boolean {
  if (a === b) {
    return typeof a !== 'number' || (!Object.is(a, -0) && !Object.is(b, -0));
  }
  return false;
}

function copySafeOwnProperties(
  source: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_OBJECT_KEYS.has(key)) continue;
    const value = readSafeOwnProp(source, key);
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function dedupeEntries(
  rawEntries: unknown,
  specs: readonly FieldSpec[],
  metaBySlug: Map<string, SharedRadarMeta>
): unknown[] {
  if (!safeIsArray(rawEntries)) return [];
  const out: unknown[] = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i];
    if (!isPlainRecord(entry)) {
      out.push(entry);
      continue;
    }
    const slug = safeSlugKey(readSafeOwnProp(entry, 'productSlug'));
    if (!slug) {
      out.push(entry);
      continue;
    }
    let meta = metaBySlug.get(slug);
    if (!meta) {
      meta = {};
      metaBySlug.set(slug, meta);
    }

    const cloned = copySafeOwnProperties(entry);
    let changed = false;
    for (let j = 0; j < specs.length; j += 1) {
      const { entryKey, metaKey } = specs[j]!;
      const value = hasOwnSafe(entry, entryKey)
        ? readSafeOwnProp(entry, entryKey)
        : undefined;
      const metaValue = meta[metaKey];

      if (value !== undefined && value !== null) {
        if (metaValue === undefined) {
          meta[metaKey] = value;
        } else if (isSameScalar(value, metaValue)) {
          delete cloned[entryKey];
          changed = true;
        }
      } else if (metaValue !== undefined) {
        // Explicit null sentinel distinguishes an originally absent field from
        // a deduped field omitted because it matched `meta[metaKey]`.
        if (!hasOwnSafe(entry, entryKey) || value !== null) {
          cloned[entryKey] = null;
          changed = true;
        }
      }
    }
    out.push(changed ? cloned : entry);
  }
  return out;
}

function hydrateEntries(
  rawEntries: unknown,
  specs: readonly FieldSpec[],
  metaBySlug: Map<string, SharedRadarMeta>
): { readonly entries: unknown[]; readonly changed: boolean } {
  if (!safeIsArray(rawEntries)) return { entries: [], changed: false };
  const out: unknown[] = [];
  let anyChanged = false;
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i];
    if (!isPlainRecord(entry)) {
      out.push(entry);
      continue;
    }
    const slug = safeSlugKey(readSafeOwnProp(entry, 'productSlug'));
    if (!slug) {
      out.push(entry);
      continue;
    }
    let meta = metaBySlug.get(slug);
    if (!meta) {
      meta = {};
      metaBySlug.set(slug, meta);
    }

    let cloned: Record<string, unknown> | null = null;
    for (let j = 0; j < specs.length; j += 1) {
      const { entryKey, metaKey } = specs[j]!;
      if (hasOwnSafe(entry, entryKey)) {
        const value = readSafeOwnProp(entry, entryKey);
        if (value === null) {
          if (cloned === null) cloned = copySafeOwnProperties(entry);
          delete cloned[entryKey];
        } else if (value !== undefined && meta[metaKey] === undefined) {
          meta[metaKey] = value;
        }
      } else if (meta[metaKey] !== undefined) {
        if (cloned === null) cloned = copySafeOwnProperties(entry);
        cloned[entryKey] = meta[metaKey];
      }
    }
    if (cloned !== null) {
      anyChanged = true;
      out.push(cloned);
    } else {
      out.push(entry);
    }
  }
  return { entries: out, changed: anyChanged };
}

/**
 * Removes fields from `/deals` Deal Radar items that duplicate either the
 * matching `products` row (by `productSlug`) or an earlier radar item for the
 * same slug (DOS/Rate#7081). Losslessly restored by
 * `hydrateDealsRadarFromProducts` on both server facade and client workspace.
 */
export function dedupeDealsRadarAgainstProducts(
  radar: CrossPlatformDealRadarResponse | null | undefined,
  products: readonly MasterProduct[] | null | undefined
): CrossPlatformDealRadarResponse | null {
  if (!isPlainRecord(radar)) return null;
  const metaBySlug = seedMetaBySlug(products);
  const genuineDeals = dedupeEntries(
    readSafeOwnProp(radar, 'genuineDeals'),
    DEAL_FIELD_SPECS,
    metaBySlug
  );
  const fakeSaleTraps = dedupeEntries(
    readSafeOwnProp(radar, 'fakeSaleTraps'),
    DEAL_FIELD_SPECS,
    metaBySlug
  );
  const priceSpreadLeaders = dedupeEntries(
    readSafeOwnProp(radar, 'priceSpreadLeaders'),
    SPREAD_FIELD_SPECS,
    metaBySlug
  );

  const out = copySafeOwnProperties(radar);
  out.genuineDeals = genuineDeals;
  out.fakeSaleTraps = fakeSaleTraps;
  out.priceSpreadLeaders = priceSpreadLeaders;
  return out as unknown as CrossPlatformDealRadarResponse;
}

/**
 * Restores fields omitted by `dedupeDealsRadarAgainstProducts` using the
 * matching `products` row and earlier radar items in canonical order
 * (`genuineDeals` -> `fakeSaleTraps` -> `priceSpreadLeaders`).
 *
 * Expects the output of `dedupeDealsRadarAgainstProducts` (single pass): do
 * not pass un-deduped payloads or re-hydrate an already-hydrated result,
 * because explicit `null` sentinels for originally absent fields are stripped
 * during hydration and would be indistinguishable from omitted matches on a
 * second pass.
 */
export function hydrateDealsRadarFromProducts(
  radar: CrossPlatformDealRadarResponse | null | undefined,
  products: readonly MasterProduct[] | null | undefined
): CrossPlatformDealRadarResponse | null {
  if (!isPlainRecord(radar)) return radar == null ? null : radar;
  const metaBySlug = seedMetaBySlug(products);
  const genuine = hydrateEntries(
    readSafeOwnProp(radar, 'genuineDeals'),
    DEAL_FIELD_SPECS,
    metaBySlug
  );
  const traps = hydrateEntries(
    readSafeOwnProp(radar, 'fakeSaleTraps'),
    DEAL_FIELD_SPECS,
    metaBySlug
  );
  const spreads = hydrateEntries(
    readSafeOwnProp(radar, 'priceSpreadLeaders'),
    SPREAD_FIELD_SPECS,
    metaBySlug
  );

  if (!genuine.changed && !traps.changed && !spreads.changed) {
    return radar;
  }

  const out = copySafeOwnProperties(radar);
  out.genuineDeals = genuine.entries;
  out.fakeSaleTraps = traps.entries;
  out.priceSpreadLeaders = spreads.entries;
  return out as unknown as CrossPlatformDealRadarResponse;
}
