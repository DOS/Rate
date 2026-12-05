import 'server-only';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  getItemById,
  getItemOffers,
  getRateClient,
  getItemVariants,
  getItemVariantsBatch,
  listItems,
  resolveCatalogSlug,
  type ItemListParams,
  type MerchantOffer,
  type RateItem,
  type RateItemVariant,
} from '../../lib/rate-api';
import { createLogger } from '@/lib/logger';
import { sanitizeVariantParam } from './item-model';

const log = createLogger('server.item-api');

/**
 * API v1 and the extension under the Item model (DOS/Rate#1158, design doc
 * 5.2). Everything here is additive: with `RATE_ITEM_MODEL` off, or while the
 * Item tables are missing, callers get null and answer exactly as before.
 */

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SAFE_COPY_DEPTH = 6;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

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

function hasClientFromMethod(value: object): boolean {
  let cur: object | null = value;
  while (cur && cur !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(cur, 'from')) {
      return typeof (cur as Record<string, unknown>).from === 'function';
    }
    cur = Object.getPrototypeOf(cur);
  }
  return false;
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
  return value;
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
  const variantKey = readNonEmptyString(ownProp(raw, 'variant_key'));
  if (!id || !slug || !variantKey) return null;
  return {
    id,
    item_id: readStringOrEmpty(ownProp(raw, 'item_id')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    variant_key: variantKey,
    variant_name: readNullableString(ownProp(raw, 'variant_name')),
    sort_order: readNullableFiniteNumber(ownProp(raw, 'sort_order')),
    storage_gb: readNullableFiniteNumber(ownProp(raw, 'storage_gb')),
    min_price: readFiniteNumberOrZero(ownProp(raw, 'min_price')),
    max_price: readFiniteNumberOrZero(ownProp(raw, 'max_price')),
    merchant_count: readFiniteNumberOrZero(ownProp(raw, 'merchant_count')),
  };
}

function normalizeVariantList(rawVariants: unknown): RateItemVariant[] {
  const normalized: RateItemVariant[] = [];
  for (const entry of denseArrayElements(rawVariants)) {
    const variant = normalizeRateItemVariant(entry);
    if (variant) normalized.push(variant);
  }
  return normalized;
}

function readDbResponse(raw: unknown): {
  data: unknown;
  error: unknown;
  hasError: boolean;
} {
  if (!isPlainRecord(raw)) {
    return { data: null, error: null, hasError: false };
  }
  const rawError = ownProp(raw, 'error');
  const hasError = Boolean(rawError);
  return {
    data: ownProp(raw, 'data'),
    error: hasError ? rawError : null,
    hasError,
  };
}

function readErrorDetails(error: unknown): {
  code?: string;
  message: string;
} {
  if (!isPlainRecord(error)) {
    return {
      message:
        typeof error === 'string' && error.length > 0 ? error : 'unknown error',
    };
  }
  const rawCode = ownProp(error, 'code');
  const rawMessage = ownProp(error, 'message');
  return {
    ...(typeof rawCode === 'string' && rawCode.length > 0
      ? { code: rawCode }
      : {}),
    message:
      typeof rawMessage === 'string' && rawMessage.length > 0
        ? rawMessage
        : 'unknown error',
  };
}

function firstOwnVariantInput(rawVariant: unknown): unknown {
  if (!Array.isArray(rawVariant)) return rawVariant;
  return hasOwnIndex(rawVariant, 0) ? rawVariant[0] : undefined;
}

function cleanSlugInput(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\p{Cc}+/gu, '').trim();
}

/** Optional injected dependencies for testing `item-api` helpers. */
export interface ItemApiDeps {
  readonly client?: ReturnType<typeof getRateClient> | null;
  readonly resolveCatalogSlug?: typeof resolveCatalogSlug;
  readonly getItemVariants?: typeof getItemVariants;
  readonly getItemOffers?: typeof getItemOffers;
  readonly getItemById?: typeof getItemById;
  readonly listItems?: typeof listItems;
  readonly getItemVariantsBatch?: typeof getItemVariantsBatch;
}

function resolveDeps(deps: unknown): {
  readClient: () => ReturnType<typeof getRateClient> | null;
  resolveCatalogSlug: typeof resolveCatalogSlug;
  getItemVariants: typeof getItemVariants;
  getItemOffers: typeof getItemOffers;
  getItemById: typeof getItemById;
  listItems: typeof listItems;
  getItemVariantsBatch: typeof getItemVariantsBatch;
} {
  const record = isPlainRecord(deps) ? deps : null;
  const pickFn = <T extends (...args: never[]) => unknown>(
    key: string,
    fallback: T
  ): T => {
    if (!record) return fallback;
    const candidate = ownProp(record, key);
    return typeof candidate === 'function' ? (candidate as T) : fallback;
  };
  return {
    readClient: () => {
      if (record && Object.prototype.hasOwnProperty.call(record, 'client')) {
        const candidate = ownProp(record, 'client');
        return typeof candidate === 'object' &&
          candidate !== null &&
          !Array.isArray(candidate) &&
          hasClientFromMethod(candidate)
          ? (candidate as ReturnType<typeof getRateClient>)
          : null;
      }
      const defaultClient = getRateClient() as unknown;
      return typeof defaultClient === 'object' &&
        defaultClient !== null &&
        !Array.isArray(defaultClient) &&
        hasClientFromMethod(defaultClient)
        ? (defaultClient as ReturnType<typeof getRateClient>)
        : null;
    },
    resolveCatalogSlug: pickFn('resolveCatalogSlug', resolveCatalogSlug),
    getItemVariants: pickFn('getItemVariants', getItemVariants),
    getItemOffers: pickFn('getItemOffers', getItemOffers),
    getItemById: pickFn('getItemById', getItemById),
    listItems: pickFn('listItems', listItems),
    getItemVariantsBatch: pickFn('getItemVariantsBatch', getItemVariantsBatch),
  };
}

/** A catalogue slug read as an Item, with the variant a response is about. */
export interface ApiItemContext {
  item: RateItem;
  variants: RateItemVariant[];
  /** The variant the response's `product` is: `?v=`, the slug's, the default, the first. */
  selected: RateItemVariant;
  /** True when the slug or `?v=` named the size; false for a default pick. */
  sizeChosen: boolean;
  /** The page states a size the Item does not have: no variant may be judged. */
  sizeMismatch?: boolean;
}

/** The public Item object of API v1. */
export interface ApiItem {
  id: string;
  item_key: string;
  slug: string;
  name: string;
  brand: string;
  model: string;
  category_id: string | null;
  min_price: number;
  max_price: number;
  price_variant_count: number;
  merchant_count: number;
  listing_count: number;
  unknown_variant_listing_count: number;
}

/** A public variant of an Item. */
interface ApiItemVariant {
  id: string;
  slug: string;
  name: string;
  variant_key: string;
  variant_name: string | null;
  storage_gb: number | null;
  min_price: number;
  max_price: number;
  merchant_count: number;
}

/** The fields `/products/{slug}` adds under the Item model. */
export interface ApiItemFields {
  item: ApiItem;
  variants: ApiItemVariant[];
  selected_variant: string | null;
  unknown_variant_offers: MerchantOffer[];
}

/** Projects a `RateItem` record into the public API v1 `ApiItem` shape. */
export function toApiItem(item: RateItem): ApiItem {
  if (!isPlainRecord(item)) {
    return {
      id: '',
      item_key: '',
      slug: '',
      name: '',
      brand: '',
      model: '',
      category_id: null,
      min_price: 0,
      max_price: 0,
      price_variant_count: 0,
      merchant_count: 0,
      listing_count: 0,
      unknown_variant_listing_count: 0,
    };
  }
  return {
    id: readStringOrEmpty(ownProp(item, 'id')),
    item_key: readStringOrEmpty(ownProp(item, 'item_key')),
    slug: readStringOrEmpty(ownProp(item, 'slug')),
    name: readStringOrEmpty(ownProp(item, 'name')),
    brand: readStringOrEmpty(ownProp(item, 'brand')),
    model: readStringOrEmpty(ownProp(item, 'model')),
    category_id: readNullableString(ownProp(item, 'category_id')),
    min_price: readFiniteNumberOrZero(ownProp(item, 'min_price')),
    max_price: readFiniteNumberOrZero(ownProp(item, 'max_price')),
    price_variant_count: readFiniteNumberOrZero(
      ownProp(item, 'price_variant_count')
    ),
    merchant_count: readFiniteNumberOrZero(ownProp(item, 'merchant_count')),
    listing_count: readFiniteNumberOrZero(ownProp(item, 'listing_count')),
    unknown_variant_listing_count: readFiniteNumberOrZero(
      ownProp(item, 'unknown_variant_listing_count')
    ),
  };
}

function toApiItemVariant(variant: RateItemVariant): ApiItemVariant {
  if (!isPlainRecord(variant)) {
    return {
      id: '',
      slug: '',
      name: '',
      variant_key: '',
      variant_name: null,
      storage_gb: null,
      min_price: 0,
      max_price: 0,
      merchant_count: 0,
    };
  }
  return {
    id: readStringOrEmpty(ownProp(variant, 'id')),
    slug: readStringOrEmpty(ownProp(variant, 'slug')),
    name: readStringOrEmpty(ownProp(variant, 'name')),
    variant_key: readStringOrEmpty(ownProp(variant, 'variant_key')),
    variant_name: readNullableString(ownProp(variant, 'variant_name')),
    storage_gb: readNullableFiniteNumber(ownProp(variant, 'storage_gb')),
    min_price: readFiniteNumberOrZero(ownProp(variant, 'min_price')),
    max_price: readFiniteNumberOrZero(ownProp(variant, 'max_price')),
    merchant_count: readFiniteNumberOrZero(ownProp(variant, 'merchant_count')),
  };
}

/** Runs an Item read; null when the Item tables are missing (M1+M2 not applied). */
async function orUnavailable<T>(
  what: string,
  read: () => Promise<T>
): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof ItemModelUnavailableError) {
      log.warn('item model on but its tables are missing', {
        what,
        message: err.message,
      });
      return null;
    }
    throw err;
  }
}

/**
 * The Item a catalogue slug belongs to, and the variant to answer with: the
 * one `?v=` names, else the old variant slug's own size, else the Item's
 * default variant, else its first. Null while the flag is off, the tables are
 * missing, or the slug is no published Item or variant of one (callers then
 * answer as before).
 */
export async function resolveApiItemContext(
  slug: string,
  rawVariant?: unknown,
  deps?: ItemApiDeps
): Promise<ApiItemContext | null> {
  const cleanSlug = cleanSlugInput(slug);
  if (!cleanSlug || UNSAFE_OBJECT_KEYS.has(cleanSlug.toLowerCase())) {
    return null;
  }
  const resolvedDeps = resolveDeps(deps);
  return orUnavailable('slug', async () => {
    const rawResolution: unknown =
      await resolvedDeps.resolveCatalogSlug(cleanSlug);
    if (!isPlainRecord(rawResolution)) return null;
    const kind = ownProp(rawResolution, 'kind');
    if (kind !== 'item' && kind !== 'variant') return null;

    const item = normalizeRateItem(ownProp(rawResolution, 'item'));
    if (!item) return null;

    const variants = normalizeVariantList(
      await resolvedDeps.getItemVariants(item.id)
    );
    if (variants.length === 0) return null;

    const variantsByKey = new Map<string, RateItemVariant>();
    const variantsById = new Map<string, RateItemVariant>();
    for (const variant of variants) {
      if (!variantsByKey.has(variant.variant_key)) {
        variantsByKey.set(variant.variant_key, variant);
      }
      if (!variantsById.has(variant.id)) {
        variantsById.set(variant.id, variant);
      }
    }

    const requested = sanitizeVariantParam(firstOwnVariantInput(rawVariant));
    const safeRequested =
      requested && !UNSAFE_OBJECT_KEYS.has(requested) ? requested : null;
    const byParam = safeRequested
      ? variantsByKey.get(safeRequested)
      : undefined;

    const retired = ownProp(rawResolution, 'retired') === true;
    const resVariant =
      kind === 'variant' && !retired
        ? normalizeRateItemVariant(ownProp(rawResolution, 'variant'))
        : null;
    const bySlug = resVariant ? variantsById.get(resVariant.id) : undefined;
    const byDefault =
      typeof item.default_variant_id === 'string'
        ? variantsById.get(item.default_variant_id)
        : undefined;

    const selected = byParam ?? bySlug ?? byDefault ?? variants[0];
    if (!selected) return null;
    return {
      item,
      variants,
      selected,
      sizeChosen: Boolean(byParam ?? bySlug),
    };
  });
}

/**
 * The Item fields of `/products/{slug}` for a resolved context, or null when
 * the Item columns turn out to be missing (the route then answers as before).
 */
export async function buildApiItemFields(
  context: ApiItemContext,
  deps?: ItemApiDeps
): Promise<ApiItemFields | null> {
  if (!isPlainRecord(context)) return null;
  const item = normalizeRateItem(ownProp(context, 'item'));
  if (!item) return null;
  const variants = normalizeVariantList(ownProp(context, 'variants'));
  const selected = normalizeRateItemVariant(ownProp(context, 'selected'));
  const resolvedDeps = resolveDeps(deps);
  const offers: unknown = await orUnavailable('offers', () =>
    resolvedDeps.getItemOffers(item.id, [])
  );
  if (!isPlainRecord(offers)) return null;
  const rawUnknownVariant = ownProp(offers, 'unknownVariant');
  const unknownVariantOffers: MerchantOffer[] = [];
  for (const entry of denseArrayElements(rawUnknownVariant)) {
    if (!isPlainRecord(entry)) continue;
    unknownVariantOffers.push(
      copySafeOwnRecord(entry) as unknown as MerchantOffer
    );
  }
  return {
    item: toApiItem(item),
    variants: variants.map(toApiItemVariant),
    selected_variant: selected ? selected.variant_key : null,
    unknown_variant_offers: unknownVariantOffers,
  };
}

/** The Item URL on rate.vn, with the variant preselected when one is known. */
export function itemProductPath(
  categoryPath: string,
  itemSlug: string,
  variantKey?: string | null
): string {
  const cleanCategory = cleanSlugInput(categoryPath).replace(/^\/+|\/+$/g, '');
  const cleanSlug = cleanSlugInput(itemSlug);
  const encodedSlug = cleanSlug ? encodeURIComponent(cleanSlug) : '';
  const base = cleanCategory
    ? encodedSlug
      ? `/${cleanCategory}/${encodedSlug}`
      : `/${cleanCategory}`
    : encodedSlug
      ? `/${encodedSlug}`
      : '/';
  const cleanVariant = cleanSlugInput(variantKey);
  if (!cleanVariant || UNSAFE_OBJECT_KEYS.has(cleanVariant.toLowerCase())) {
    return base;
  }
  return `${base}?v=${encodeURIComponent(cleanVariant)}`;
}

// undefined_table, undefined_column, and PostgREST's schema-cache misses.
const MISSING_SCHEMA_CODES = new Set([
  '42P01',
  '42703',
  'PGRST204',
  'PGRST205',
]);

/**
 * The variant an extension lookup answers with (design doc 4.4, 5.2):
 * - the listing's own variant when the listing has one (`listingVariantId`);
 * - else the one variant of the size the page states, when exactly one has it;
 *   a stated size the Item lacks (or shares between variants) chooses none and
 *   sets `sizeMismatch` when no variant has it;
 * - else the Item's only variant, when it has one;
 * - else none: the default variant is shown with no size chosen.
 */
export function chooseItemVariant(
  context: ApiItemContext,
  page: { storageGb: number | null; listingVariantId: string | null }
): ApiItemContext {
  const ctxRecord = isPlainRecord(context) ? context : null;
  const item =
    (ctxRecord ? normalizeRateItem(ownProp(ctxRecord, 'item')) : null) ??
    emptyRateItem();
  const variants = ctxRecord
    ? normalizeVariantList(ownProp(ctxRecord, 'variants'))
    : [];
  const rawSelected = ctxRecord
    ? normalizeRateItemVariant(ownProp(ctxRecord, 'selected'))
    : null;
  const fallbackSelected: RateItemVariant = rawSelected ??
    variants[0] ?? {
      id: '',
      item_id: item.id,
      slug: '',
      name: '',
      variant_key: '',
      variant_name: null,
      sort_order: null,
      storage_gb: null,
      min_price: 0,
      max_price: 0,
      merchant_count: 0,
    };

  const base: ApiItemContext = {
    item,
    variants,
    selected: fallbackSelected,
    sizeChosen: false,
    sizeMismatch: false,
  };

  const variantsById = new Map<string, RateItemVariant>();
  const variantsByStorage = new Map<number, RateItemVariant[]>();
  for (const variant of variants) {
    if (!variantsById.has(variant.id)) {
      variantsById.set(variant.id, variant);
    }
    if (
      typeof variant.storage_gb === 'number' &&
      Number.isFinite(variant.storage_gb)
    ) {
      const bucket = variantsByStorage.get(variant.storage_gb);
      if (bucket) {
        bucket.push(variant);
      } else {
        variantsByStorage.set(variant.storage_gb, [variant]);
      }
    }
  }

  const pageRecord = isPlainRecord(page) ? page : null;
  const listingVariantId = pageRecord
    ? readNonEmptyString(ownProp(pageRecord, 'listingVariantId'))
    : null;
  const rawStorageGb = pageRecord ? ownProp(pageRecord, 'storageGb') : null;
  const storageGb =
    typeof rawStorageGb === 'number' &&
    Number.isFinite(rawStorageGb) &&
    rawStorageGb > 0
      ? rawStorageGb
      : null;

  const own = listingVariantId ? variantsById.get(listingVariantId) : undefined;
  if (own) return { ...base, selected: own, sizeChosen: true };
  if (storageGb !== null) {
    const sized = variantsByStorage.get(storageGb) ?? [];
    if (sized.length === 1) {
      return { ...base, selected: sized[0]!, sizeChosen: true };
    }
    return { ...base, sizeMismatch: sized.length === 0 };
  }
  if (variants.length === 1) {
    return { ...base, selected: variants[0]!, sizeChosen: true };
  }
  return base;
}

/**
 * The Item of a marketplace listing with no variant (`cluster_id` NULL,
 * `item_id` set, design doc 4.4), with the Item's default variant and no
 * size chosen yet. `'no_variant'` when the listing's Item is known but has no
 * published variant (or is not published): the lookup must not guess another
 * product then. Null while the flag is off, the columns are missing, or no
 * such listing exists.
 */
export async function resolveListingItemContext(
  platformItemIds: readonly string[],
  platform?: string | null,
  deps?: ItemApiDeps
): Promise<ApiItemContext | 'no_variant' | null> {
  const idRank = new Map<string, number>();
  const cleanIds: string[] = [];
  for (const rawId of denseArrayElements(platformItemIds)) {
    const cleanId = readNonEmptyString(rawId);
    if (!cleanId || idRank.has(cleanId)) continue;
    idRank.set(cleanId, cleanIds.length);
    cleanIds.push(cleanId);
  }
  if (cleanIds.length === 0) return null;

  const resolvedDeps = resolveDeps(deps);
  const client = resolvedDeps.readClient();
  if (!client) return null;

  const cleanPlatform = readNonEmptyString(platform);

  // `item_id` is not in the generated types until #1150 lands.
  type ListingItemQuery = {
    eq: (col: string, val: string) => ListingItemQuery;
    limit: (n: number) => PromiseLike<unknown>;
  };
  let query = (
    client.from('products') as unknown as {
      select: (cols: string) => {
        in: (
          col: string,
          values: readonly string[]
        ) => {
          is: (
            col: string,
            value: null
          ) => {
            not: (col: string, op: string, value: null) => ListingItemQuery;
          };
        };
      };
    }
  )
    .select('item_id, platform, platform_item_id')
    .in('platform_item_id', cleanIds)
    .is('cluster_id', null)
    .not('item_id', 'is', null);
  if (cleanPlatform) {
    query = query.eq('platform', cleanPlatform);
  }
  const { data, error, hasError } = readDbResponse(await query.limit(10));
  if (hasError) {
    const details = readErrorDetails(error);
    if (details.code && MISSING_SCHEMA_CODES.has(details.code)) {
      log.warn('item model on but products.item_id is missing', {
        message: details.message,
      });
      return null;
    }
    log.error('listing item lookup failed', { message: details.message });
    throw new RateDataUnavailableError('products', details);
  }

  let bestItemId: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  const fallbackRank = Math.max(999, cleanIds.length);
  for (const entry of denseArrayElements(data)) {
    if (!isPlainRecord(entry)) continue;
    const rowItemId = readNonEmptyString(ownProp(entry, 'item_id'));
    if (!rowItemId) continue;
    const rowPlatform = readNonEmptyString(ownProp(entry, 'platform'));
    if (cleanPlatform && rowPlatform && rowPlatform !== cleanPlatform) {
      continue;
    }
    const rowPlatformItemId = readNonEmptyString(
      ownProp(entry, 'platform_item_id')
    );
    const rank =
      rowPlatformItemId !== null
        ? (idRank.get(rowPlatformItemId) ?? fallbackRank)
        : fallbackRank;
    if (rank < bestRank) {
      bestRank = rank;
      bestItemId = rowItemId;
    }
  }

  if (!bestItemId) return null;
  const targetItemId = bestItemId;
  return orUnavailable('listing item', async () => {
    const item = normalizeRateItem(
      await resolvedDeps.getItemById(targetItemId)
    );
    if (!item) return 'no_variant' as const;
    const variants = normalizeVariantList(
      await resolvedDeps.getItemVariants(item.id)
    );
    const variantsById = new Map<string, RateItemVariant>();
    for (const variant of variants) {
      if (!variantsById.has(variant.id)) {
        variantsById.set(variant.id, variant);
      }
    }
    const selected =
      (typeof item.default_variant_id === 'string'
        ? variantsById.get(item.default_variant_id)
        : undefined) ?? variants[0];
    return selected
      ? { item, variants, selected, sizeChosen: false }
      : ('no_variant' as const);
  });
}

/**
 * A matched variant's Item context, its variant chosen by `chooseItemVariant`:
 * `listingVariantId` is the variant the listing itself is on (an exact
 * listing match), null for a catalogue guess.
 */
export async function resolveVariantItemContext(
  variantSlug: string,
  storageGb: number | null,
  listingVariantId: string | null,
  deps?: ItemApiDeps
): Promise<ApiItemContext | null> {
  const context = await resolveApiItemContext(variantSlug, undefined, deps);
  if (!context) return null;
  return chooseItemVariant(context, { storageGb, listingVariantId });
}

/** One row of `/products?group=item`: the Item and its variants. */
export interface ApiItemListRow extends ApiItem {
  variants: ApiItemVariant[];
}

function normalizeListParams(
  rawParams: unknown,
  categoryId: string | null
): ItemListParams {
  const record = isPlainRecord(rawParams) ? rawParams : null;
  const rawLimit = record ? ownProp(record, 'limit') : undefined;
  const rawOffset = record ? ownProp(record, 'offset') : undefined;
  const rawBrands = record ? ownProp(record, 'brands') : undefined;
  const rawSearch = record ? ownProp(record, 'search') : undefined;
  const rawMinPrice = record ? ownProp(record, 'minPrice') : undefined;
  const rawMaxPrice = record ? ownProp(record, 'maxPrice') : undefined;
  const rawSort = record ? ownProp(record, 'sort') : undefined;

  const brands = Array.isArray(rawBrands)
    ? denseArrayElements(rawBrands).filter(
        (b): b is string => typeof b === 'string'
      )
    : undefined;

  return {
    categoryId,
    brands,
    search: typeof rawSearch === 'string' ? rawSearch : undefined,
    minPrice:
      typeof rawMinPrice === 'number' && Number.isFinite(rawMinPrice)
        ? rawMinPrice
        : undefined,
    maxPrice:
      typeof rawMaxPrice === 'number' && Number.isFinite(rawMaxPrice)
        ? rawMaxPrice
        : undefined,
    sort:
      typeof rawSort === 'string'
        ? (rawSort as ItemListParams['sort'])
        : undefined,
    limit:
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : 24,
    offset:
      typeof rawOffset === 'number' && Number.isFinite(rawOffset)
        ? rawOffset
        : 0,
  };
}

/**
 * `/products?group=item` (DOS/Rate#1158): a page of published Items with their
 * variants. Null while the flag is off or the Item tables are missing, so the
 * route answers the variant list as before.
 */
export async function listApiItems(
  categorySlug: string,
  params: Omit<ItemListParams, 'categoryId'>,
  deps?: ItemApiDeps
): Promise<ApiItemListRow[] | null> {
  const resolvedDeps = resolveDeps(deps);
  return orUnavailable('item list', async () => {
    let categoryId: string | null = null;
    const cleanCategorySlug = cleanSlugInput(categorySlug);
    if (cleanCategorySlug && cleanCategorySlug !== 'all') {
      if (UNSAFE_OBJECT_KEYS.has(cleanCategorySlug.toLowerCase())) {
        await resolvedDeps.listItems(
          normalizeListParams({ limit: 1, offset: 0 }, null)
        );
        return [];
      }
      const client = resolvedDeps.readClient();
      if (!client) return null;
      const { data, error, hasError } = readDbResponse(
        await client
          .from('categories')
          .select('id')
          .eq('slug', cleanCategorySlug)
          .maybeSingle()
      );
      if (hasError) {
        throw new RateDataUnavailableError(
          'categories',
          readErrorDetails(error)
        );
      }
      const resolvedCatId = isPlainRecord(data)
        ? readNonEmptyString(ownProp(data, 'id'))
        : null;
      if (!resolvedCatId) {
        // An unknown category lists nothing, but only once the Item tables
        // are known to exist: without them the route answers as before.
        await resolvedDeps.listItems(
          normalizeListParams({ limit: 1, offset: 0 }, null)
        );
        return [];
      }
      categoryId = resolvedCatId;
    }

    const rawItems: unknown = await resolvedDeps.listItems(
      normalizeListParams(params, categoryId)
    );
    const items: RateItem[] = [];
    for (const entry of denseArrayElements(rawItems)) {
      const normalized = normalizeRateItem(entry);
      if (normalized) items.push(normalized);
    }
    const rawVariantsMap: unknown = await resolvedDeps.getItemVariantsBatch(
      items.map((i) => i.id)
    );
    const variantsMap =
      rawVariantsMap instanceof Map
        ? rawVariantsMap
        : new Map<string, unknown>();

    return items.map((item) => ({
      ...toApiItem(item),
      variants: normalizeVariantList(variantsMap.get(item.id)).map(
        toApiItemVariant
      ),
    }));
  });
}
