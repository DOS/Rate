import 'server-only';
import { cache } from 'react';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  getItemBySlug as _getItemBySlug,
  getItemVariants as _getItemVariants,
  getRateClient,
  resolveCatalogSlug as _resolveCatalogSlug,
  type CatalogSlugResolution,
  type RateItem,
  type RateItemVariant,
} from '../../lib/rate-api';
import { createLogger } from '@/lib/logger';
import { sanitizeRelationSlug } from '@/lib/item-relations';
import { isCanonicalCategorySlug } from '@/lib/rate-domain-core';
import {
  RATE_CACHE_TAGS,
  productCacheTag,
  withRateDataCache,
} from './cache-tags';
import { planItemRoute, type ItemRoutePlan } from './item-model';

const log = createLogger('server.item-route');

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);
const UNSAFE_OBJECT_KEYS_LOWER = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);
const DISALLOWED_ITEM_SLUG_REGEX =
  /^(?:0+|null|undefined|nan|none|infinity|-infinity|true|false|__proto__|constructor|prototype|tostring|valueof|hasownproperty)$/i;

function isUnsafeObjectKey(key: string): boolean {
  return (
    UNSAFE_OBJECT_KEYS.has(key) ||
    UNSAFE_OBJECT_KEYS_LOWER.has(key.toLowerCase())
  );
}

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

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  target: unknown,
  methodName: string
): T | null {
  if (typeof target !== 'object' || target === null || Array.isArray(target)) {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(target, methodName)) {
    const candidate = (target as Record<string, unknown>)[methodName];
    return typeof candidate === 'function'
      ? (candidate.bind(target) as T)
      : null;
  }
  let cur: object | null = Object.getPrototypeOf(target);
  while (cur && cur !== Object.prototype) {
    const hasClassConstructor =
      Object.prototype.hasOwnProperty.call(cur, 'constructor') &&
      typeof (cur as Record<string, unknown>).constructor === 'function' &&
      (cur as Record<string, unknown>).constructor !== Object;
    if (
      hasClassConstructor &&
      Object.prototype.hasOwnProperty.call(cur, methodName)
    ) {
      const candidate = (cur as Record<string, unknown>)[methodName];
      return typeof candidate === 'function'
        ? (candidate.bind(target) as T)
        : null;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return null;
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

function readSafeNullableId(value: unknown): string | null {
  const clean = readNonEmptyString(value);
  if (!clean || isUnsafeObjectKey(clean)) return null;
  return clean;
}

function readFiniteNumberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readNullableFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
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
  if (error instanceof Error) {
    const ownCode = Object.prototype.hasOwnProperty.call(error, 'code')
      ? (error as unknown as Record<string, unknown>).code
      : undefined;
    return {
      ...(typeof ownCode === 'string' && ownCode.length > 0
        ? { code: ownCode }
        : {}),
      message: error.message || error.name || 'Error',
    };
  }
  if (isPlainRecord(error)) {
    const rawCode = ownProp(error, 'code');
    const rawMessage = ownProp(error, 'message');
    const code =
      typeof rawCode === 'string' && rawCode.length > 0 ? rawCode : undefined;
    const message =
      typeof rawMessage === 'string' && rawMessage.length > 0
        ? rawMessage
        : (code ?? 'Unknown error');
    return {
      ...(code ? { code } : {}),
      message,
    };
  }
  return {
    message:
      typeof error === 'string' && error.length > 0 ? error : 'Unknown error',
  };
}

function normalizeRateItem(raw: unknown): RateItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug || isUnsafeObjectKey(id) || isUnsafeObjectKey(slug)) {
    return null;
  }
  return {
    id,
    item_key: readStringOrEmpty(ownProp(raw, 'item_key')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model: readStringOrEmpty(ownProp(raw, 'model')),
    category_id: readSafeNullableId(ownProp(raw, 'category_id')),
    default_variant_id: readSafeNullableId(ownProp(raw, 'default_variant_id')),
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
  if (
    !id ||
    !slug ||
    !variantKey ||
    isUnsafeObjectKey(id) ||
    isUnsafeObjectKey(slug) ||
    isUnsafeObjectKey(variantKey)
  ) {
    return null;
  }
  const rawItemId = readStringOrEmpty(ownProp(raw, 'item_id'));
  const itemId = isUnsafeObjectKey(rawItemId.trim()) ? '' : rawItemId;
  return {
    id,
    item_id: itemId,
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
  const out: RateItemVariant[] = [];
  for (const entry of denseArrayElements(rawVariants)) {
    const variant = normalizeRateItemVariant(entry);
    if (variant) out.push(variant);
  }
  return out;
}

function normalizeCatalogSlugResolution(
  raw: unknown
): CatalogSlugResolution | null {
  if (!isPlainRecord(raw)) return null;
  const kind = ownProp(raw, 'kind');
  if (kind === 'unlinked') {
    return { kind: 'unlinked', item: null, variant: null };
  }
  if (kind === 'item') {
    const item = normalizeRateItem(ownProp(raw, 'item'));
    return item ? { kind: 'item', item, variant: null } : null;
  }
  if (kind === 'variant') {
    const item = normalizeRateItem(ownProp(raw, 'item'));
    const variant = normalizeRateItemVariant(ownProp(raw, 'variant'));
    if (!item || !variant) return null;
    const retired = ownProp(raw, 'retired') === true;
    return { kind: 'variant', item, variant, retired };
  }
  return null;
}

function normalizeCategoryRow(raw: unknown): [string, string] | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug || isUnsafeObjectKey(id) || isUnsafeObjectKey(slug)) {
    return null;
  }
  return [id, slug];
}

function buildCategorySlugMap(rawPairs: unknown): Map<string, string> {
  const byId = new Map<string, string>();
  for (const entry of denseArrayElements(rawPairs)) {
    if (!Array.isArray(entry)) continue;
    const rawId = hasOwnIndex(entry, 0) ? entry[0] : undefined;
    const rawSlug = hasOwnIndex(entry, 1) ? entry[1] : undefined;
    const id = readNonEmptyString(rawId);
    const slug = readNonEmptyString(rawSlug);
    if (!id || !slug || isUnsafeObjectKey(id) || isUnsafeObjectKey(slug)) {
      continue;
    }
    byId.set(id, slug);
  }
  return byId;
}

function sanitizeCatalogSlugInput(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const clean = raw.replace(/\p{Cc}+/gu, '').trim();
  if (!clean || clean.length > 120 || isUnsafeObjectKey(clean)) {
    return '';
  }
  return clean;
}

function sanitizeCachedItemSlug(slug: unknown): string {
  const clean = sanitizeRelationSlug(slug);
  if (
    !clean ||
    DISALLOWED_ITEM_SLUG_REGEX.test(clean) ||
    isUnsafeObjectKey(clean)
  ) {
    return '';
  }
  return clean;
}

function sanitizeCategoryBasePath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const clean = raw.replace(/\p{Cc}+/gu, '').trim();
  if (!clean || !clean.startsWith('/') || clean.startsWith('//')) {
    return '';
  }
  if (clean.includes('..') || clean.includes('\\')) {
    return '';
  }
  return clean;
}

/** Optional injected dependencies for testing `item-route` helpers. */
export interface ItemRouteDeps {
  readonly client?: ReturnType<typeof getRateClient> | null;
  readonly supabase?: ReturnType<typeof getRateClient> | null;
  readonly resolveCatalogSlug?: typeof _resolveCatalogSlug;
  readonly getItemBySlug?: typeof _getItemBySlug;
  readonly getItemVariants?: typeof _getItemVariants;
}

interface ResolvedItemRouteDeps {
  hasCustomClient: boolean;
  readClient: () => ReturnType<typeof getRateClient> | null;
  customResolveCatalogSlug: typeof _resolveCatalogSlug | null;
  customGetItemBySlug: typeof _getItemBySlug | null;
  customGetItemVariants: typeof _getItemVariants | null;
}

function readDepFn<T extends (...args: never[]) => unknown>(
  deps: Record<string, unknown> | null,
  key: string
): T | null {
  if (!deps) return null;
  const candidate = ownProp(deps, key);
  return typeof candidate === 'function' ? (candidate as T) : null;
}

function resolveDeps(deps: unknown): ResolvedItemRouteDeps {
  const record = isPlainRecord(deps) ? deps : null;
  const hasOwnClient = Boolean(
    record && Object.prototype.hasOwnProperty.call(record, 'client')
  );
  const hasOwnSupabase = Boolean(
    record && Object.prototype.hasOwnProperty.call(record, 'supabase')
  );
  const hasCustomClient = hasOwnClient || hasOwnSupabase;

  return {
    hasCustomClient,
    readClient: () => {
      if (hasCustomClient && record) {
        const candidate = hasOwnClient
          ? ownProp(record, 'client')
          : ownProp(record, 'supabase');
        return resolveObjectMethod(candidate, 'from')
          ? (candidate as ReturnType<typeof getRateClient>)
          : null;
      }
      const defaultClient = getRateClient() as unknown;
      return resolveObjectMethod(defaultClient, 'from')
        ? (defaultClient as ReturnType<typeof getRateClient>)
        : null;
    },
    customResolveCatalogSlug: readDepFn<typeof _resolveCatalogSlug>(
      record,
      'resolveCatalogSlug'
    ),
    customGetItemBySlug: readDepFn<typeof _getItemBySlug>(
      record,
      'getItemBySlug'
    ),
    customGetItemVariants: readDepFn<typeof _getItemVariants>(
      record,
      'getItemVariants'
    ),
  };
}

// Cached like the variant pages: refreshed every 5 minutes, or when the slug's
// (or its Item's) product tag is revalidated (DOS/Rate#1153).
const _getCachedCatalogSlug = cache((slug: string) =>
  withRateDataCache(
    async (cleanSlug: string) =>
      normalizeCatalogSlugResolution(await _resolveCatalogSlug(cleanSlug)),
    ['rate-catalog-slug', slug],
    {
      revalidate: 300,
      tags: [RATE_CACHE_TAGS.PRODUCTS, productCacheTag(slug)],
    }
  )(slug)
);

const _getCachedItemVariants = cache((itemId: string, itemSlug: string) =>
  withRateDataCache(
    async (id: string) => normalizeVariantList(await _getItemVariants(id)),
    ['rate-item-variants', itemId],
    {
      revalidate: 300,
      tags: [RATE_CACHE_TAGS.PRODUCTS, productCacheTag(itemSlug)],
    }
  )(itemId)
);

const _getCachedItemBySlug = cache((cleanSlug: string) =>
  withRateDataCache(
    async (slug: string) => normalizeRateItem(await _getItemBySlug(slug)),
    ['rate-item-by-slug', cleanSlug],
    {
      revalidate: 300,
      tags: [RATE_CACHE_TAGS.PRODUCTS, productCacheTag(cleanSlug)],
    }
  )(cleanSlug)
);

async function fetchCategorySlugPairs(
  client: ReturnType<typeof getRateClient> | null
): Promise<Array<[string, string]>> {
  const fromMethod = resolveObjectMethod<(table: string) => unknown>(
    client,
    'from'
  );
  if (!fromMethod) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories client is unavailable',
    });
  }
  const tableQuery = fromMethod('categories');
  const selectMethod = resolveObjectMethod<
    (cols: string) => PromiseLike<unknown>
  >(tableQuery, 'select');
  if (!selectMethod) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories query builder is invalid',
    });
  }
  const rawResponse = await selectMethod('id, slug');
  const { data, error, hasError } = readDbResponse(rawResponse);
  if (hasError) {
    throw new RateDataUnavailableError('categories', readErrorDetails(error));
  }
  const pairs: Array<[string, string]> = [];
  for (const row of denseArrayElements(data)) {
    const pair = normalizeCategoryRow(row);
    if (pair) pairs.push(pair);
  }
  return pairs;
}

async function fetchCategorySlugByIdUncached(
  client: ReturnType<typeof getRateClient> | null,
  categoryId: string
): Promise<string | undefined> {
  const fromMethod = resolveObjectMethod<(table: string) => unknown>(
    client,
    'from'
  );
  if (!fromMethod) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories client is unavailable',
    });
  }
  const tableQuery = fromMethod('categories');
  const selectMethod = resolveObjectMethod<(cols: string) => unknown>(
    tableQuery,
    'select'
  );
  const eqMethod = resolveObjectMethod<(col: string, val: string) => unknown>(
    selectMethod ? selectMethod('slug') : null,
    'eq'
  );
  const maybeSingleMethod = resolveObjectMethod<() => PromiseLike<unknown>>(
    eqMethod ? eqMethod('id', categoryId) : null,
    'maybeSingle'
  );
  if (!maybeSingleMethod) {
    throw new RateDataUnavailableError('categories', {
      message: 'Categories lookup builder is invalid',
    });
  }
  const rawResponse = await maybeSingleMethod();
  const { data, error, hasError } = readDbResponse(rawResponse);
  if (hasError) {
    throw new RateDataUnavailableError('categories', readErrorDetails(error));
  }
  if (!isPlainRecord(data)) return undefined;
  const slug = readNonEmptyString(ownProp(data, 'slug'));
  if (!slug || isUnsafeObjectKey(slug)) return undefined;
  return slug;
}

/** A catalogue slug's Item or variant, cached like the product pages. */
export async function getCachedCatalogSlugResolution(
  slug: string,
  deps?: ItemRouteDeps
): Promise<CatalogSlugResolution | null> {
  const cleanSlug = sanitizeCatalogSlugInput(slug);
  if (!cleanSlug) return null;
  const resolvedDeps = resolveDeps(deps);
  if (resolvedDeps.customResolveCatalogSlug) {
    return normalizeCatalogSlugResolution(
      await resolvedDeps.customResolveCatalogSlug(cleanSlug)
    );
  }
  return normalizeCatalogSlugResolution(await _getCachedCatalogSlug(cleanSlug));
}

/** A published Item by slug, cached with product tags. */
export async function getCachedItemBySlug(
  slug: string,
  deps?: ItemRouteDeps
): Promise<RateItem | null> {
  const cleanSlug = sanitizeCachedItemSlug(slug);
  if (!cleanSlug) return null;
  const resolvedDeps = resolveDeps(deps);
  if (resolvedDeps.customGetItemBySlug) {
    return normalizeRateItem(await resolvedDeps.customGetItemBySlug(cleanSlug));
  }
  return normalizeRateItem(await _getCachedItemBySlug(cleanSlug));
}

export async function getCachedItemVariants(
  item: RateItem,
  deps?: ItemRouteDeps
): Promise<RateItemVariant[]> {
  if (!isPlainRecord(item)) return [];
  const itemId = readNonEmptyString(ownProp(item, 'id'));
  if (!itemId || isUnsafeObjectKey(itemId)) return [];
  const rawSlug = readNonEmptyString(ownProp(item, 'slug'));
  const itemSlug = rawSlug && !isUnsafeObjectKey(rawSlug) ? rawSlug : '';
  const resolvedDeps = resolveDeps(deps);
  if (resolvedDeps.customGetItemVariants) {
    return normalizeVariantList(
      await resolvedDeps.customGetItemVariants(itemId)
    );
  }
  return normalizeVariantList(await _getCachedItemVariants(itemId, itemSlug));
}

// Category id to slug, as pairs (the Data Cache stores JSON).
const _getCachedCategorySlugs = cache(() =>
  withRateDataCache(
    async (): Promise<Array<[string, string]>> =>
      fetchCategorySlugPairs(getRateClient()),
    ['rate-category-slugs'],
    { revalidate: 3600, tags: [RATE_CACHE_TAGS.CATEGORIES] }
  )()
);

/**
 * Category id to slug, from the same cached read the Item route uses. The
 * master-product route checks its category against it (DOS/Rate#1366).
 */
export async function getCachedCategorySlugById(
  deps?: ItemRouteDeps
): Promise<ReadonlyMap<string, string>> {
  const resolvedDeps = resolveDeps(deps);
  if (resolvedDeps.hasCustomClient) {
    return buildCategorySlugMap(
      await fetchCategorySlugPairs(resolvedDeps.readClient())
    );
  }
  return buildCategorySlugMap(await _getCachedCategorySlugs());
}

/**
 * The Item's category path (`/tablets`): null when it has no category, false
 * when its category is no catalogue category (DOS/Rate#1281).
 */
async function itemCategoryPath(
  item: RateItem,
  resolvedDeps: ResolvedItemRouteDeps
): Promise<string | null | false> {
  const categoryId = isPlainRecord(item)
    ? readSafeNullableId(ownProp(item, 'category_id'))
    : null;
  if (!categoryId) return null;
  const categoryMap = resolvedDeps.hasCustomClient
    ? buildCategorySlugMap(
        await fetchCategorySlugPairs(resolvedDeps.readClient())
      )
    : buildCategorySlugMap(await _getCachedCategorySlugs());
  let slug = categoryMap.get(categoryId);
  if (slug === undefined) {
    // A category newer than the cached map: read it before calling the Item
    // lost; a read error is thrown, never a 404.
    slug = await fetchCategorySlugByIdUncached(
      resolvedDeps.readClient(),
      categoryId
    );
  }
  return slug && isCanonicalCategorySlug(slug) ? `/${slug}` : false;
}

/**
 * The Item route for a product URL, or null while the Item tables are missing
 * (M1+M2 not applied): then the page is exactly as before. The query string is
 * never read, so product pages keep their ISR cache: an Item URL renders its
 * default variant, and `?v=` (which the redirects carry) is applied on the
 * client by the Item page (#1154).
 */
export async function resolveItemRoute(
  input: {
    slug: string;
    categoryBasePath: string;
  },
  deps?: ItemRouteDeps
): Promise<ItemRoutePlan | null> {
  if (!isPlainRecord(input)) {
    return { kind: 'not_found' };
  }
  const safeSlug = sanitizeCatalogSlugInput(ownProp(input, 'slug'));
  if (!safeSlug) {
    return { kind: 'not_found' };
  }
  const categoryBasePath = sanitizeCategoryBasePath(
    ownProp(input, 'categoryBasePath')
  );
  const resolvedDeps = resolveDeps(deps);
  try {
    const resolution = await getCachedCatalogSlugResolution(safeSlug, deps);
    // Variants are read only for a URL that renders: an Item URL, or a
    // single-variant Item sharing its variant's slug.
    const renders =
      resolution !== null &&
      (resolution.kind === 'item' || resolution.kind === 'variant') &&
      resolution.item.slug === safeSlug;
    const variants =
      renders && resolution.item
        ? await getCachedItemVariants(resolution.item, deps)
        : [];
    const categoryPath =
      resolution &&
      (resolution.kind === 'item' || resolution.kind === 'variant')
        ? await itemCategoryPath(resolution.item, resolvedDeps)
        : null;
    const plan = planItemRoute({
      resolution,
      requestedSlug: safeSlug,
      requestedVariant: null,
      categoryBasePath,
      variants,
      itemCategoryPath: categoryPath,
    });
    return plan.kind === 'legacy' ? null : plan;
  } catch (err) {
    if (err instanceof ItemModelUnavailableError) {
      log.warn(
        'item model on but its tables are missing; serving variant pages',
        {
          slug: safeSlug,
          message: readErrorDetails(err).message,
        }
      );
      return null;
    }
    throw err;
  }
}
