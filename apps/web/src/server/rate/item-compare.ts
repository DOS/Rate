import 'server-only';
import {
  compareTarget,
  dedupeCompareTargets,
  lookupSlugAnyCase,
  parseCompareToken,
  pickItemVariant,
  planVersusRoute,
  type CompareResolution,
  type VersusPlan,
} from '@/lib/item-compare';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  sortItemVariants,
  type CatalogSlugResolution,
  type RateItem,
  type RateItemVariant,
} from '../../lib/rate-api';
import { whenItemModel } from './item-directory';
import {
  getCachedCatalogSlugResolution,
  getCachedItemVariants,
} from './item-route';

// Compare, versus and watchlist per Item while `RATE_ITEM_MODEL` is on
// (DOS/Rate#1156). Off, or with the Item tables missing or failing, every
// helper returns null and the caller does exactly what it did before.

// Capitals allowed: an Item slug may carry them, and the catalogue lookup is
// exact (DOS/Rate#1383).
const SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/;

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);

const MISSING_SCHEMA_CODES = new Set([
  '42P01',
  '42703',
  'PGRST204',
  'PGRST205',
]);

const ITEM_SELECT =
  'id, item_key, slug, name, brand, model, category_id, default_variant_id, min_price, max_price, price_variant_count, merchant_count, listing_count, unknown_variant_listing_count, updated_at, entity_type';
const ITEM_VARIANT_SELECT =
  'id, item_id, slug, name, variant_key, variant_name, sort_order, storage_gb, min_price, max_price, merchant_count';
const VARIANT_BATCH_SIZE = 1000;

export interface ItemCompareClient {
  from: (table: string) => unknown;
}

export interface ItemCompareDeps {
  readonly getCatalogSlugResolution?: (
    slug: string
  ) => Promise<CatalogSlugResolution | null>;
  readonly getItemVariants?: (
    item: RateItem
  ) => Promise<readonly RateItemVariant[]>;
  readonly client?: ItemCompareClient;
  readonly supabase?: ItemCompareClient;
}

interface ResolvedItemCompareDeps {
  getCatalogSlugResolution: (
    slug: string
  ) => Promise<CatalogSlugResolution | null>;
  getItemVariants: (item: RateItem) => Promise<readonly RateItemVariant[]>;
  invalidClient: boolean;
}

interface ResolvedSlugResult {
  slug: string;
  resolution: CompareResolution;
  itemCategoryId: string | null;
}

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isUnsafeCompareToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed || isUnsafeObjectKey(trimmed)) return true;
  if (isUnsafeObjectKey(parseCompareToken(trimmed).slug)) return true;
  const atIndex = trimmed.indexOf('@');
  if (atIndex !== -1) {
    const base = trimmed.slice(0, atIndex).trim();
    const variant = trimmed.slice(atIndex + 1).trim();
    if (isUnsafeObjectKey(base) || isUnsafeObjectKey(variant)) return true;
  }
  return false;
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

function readNonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function readNullableFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readPositiveFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  target: unknown,
  methodName: string
): T | null {
  if (typeof target !== 'object' || target === null || Array.isArray(target)) {
    return null;
  }
  let cur: object | null = target;
  while (cur && cur !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
      const fn = (cur as Record<string, unknown>)[methodName];
      return typeof fn === 'function' ? (fn as T) : null;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return null;
}

function resolveCompareClient(candidate: unknown): ItemCompareClient | null {
  const from = resolveObjectMethod<ItemCompareClient['from']>(
    candidate,
    'from'
  );
  if (!from) return null;
  return {
    from: (table: string) => from.call(candidate, table),
  };
}

function invokeQueryMethod(
  target: unknown,
  methodName: string,
  ...args: unknown[]
): unknown {
  const fn = resolveObjectMethod<(...params: unknown[]) => unknown>(
    target,
    methodName
  );
  if (!fn) {
    throw new RateDataUnavailableError('item compare query', {
      message: `Missing query method ${methodName}`,
    });
  }
  return fn.apply(target, args);
}

function readDbResult(raw: unknown): {
  data: unknown;
  error: Record<string, unknown> | null;
} {
  if (!isPlainRecord(raw)) {
    return { data: undefined, error: null };
  }
  const rawError = ownProp(raw, 'error');
  const error =
    isPlainRecord(rawError) || rawError instanceof Error
      ? (rawError as unknown as Record<string, unknown>)
      : null;
  return {
    data: ownProp(raw, 'data'),
    error,
  };
}

function itemReadError(what: string, error: Record<string, unknown>): Error {
  const code = readNonEmptyString(ownProp(error, 'code')) ?? undefined;
  const message =
    readNonEmptyString(ownProp(error, 'message')) ?? 'Database query failed';
  return code && MISSING_SCHEMA_CODES.has(code)
    ? new ItemModelUnavailableError(what, { code, message })
    : new RateDataUnavailableError(what, { message });
}

function normalizeRateItem(raw: unknown): RateItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug || isUnsafeObjectKey(id) || isUnsafeObjectKey(slug)) {
    return null;
  }
  const rawCategoryId = readNonEmptyString(ownProp(raw, 'category_id'));
  const rawDefaultVariantId = readNonEmptyString(
    ownProp(raw, 'default_variant_id')
  );
  return {
    id,
    item_key: readStringOrEmpty(ownProp(raw, 'item_key')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model: readStringOrEmpty(ownProp(raw, 'model')),
    category_id:
      rawCategoryId && !isUnsafeObjectKey(rawCategoryId) ? rawCategoryId : null,
    default_variant_id:
      rawDefaultVariantId && !isUnsafeObjectKey(rawDefaultVariantId)
        ? rawDefaultVariantId
        : null,
    min_price: readNonNegativeNumber(ownProp(raw, 'min_price')),
    max_price: readNonNegativeNumber(ownProp(raw, 'max_price')),
    price_variant_count: readNonNegativeNumber(
      ownProp(raw, 'price_variant_count')
    ),
    merchant_count: readNonNegativeNumber(ownProp(raw, 'merchant_count')),
    listing_count: readNonNegativeNumber(ownProp(raw, 'listing_count')),
    unknown_variant_listing_count: readNonNegativeNumber(
      ownProp(raw, 'unknown_variant_listing_count')
    ),
    updated_at: readNullableString(ownProp(raw, 'updated_at')),
  };
}

function normalizeRateItemVariant(
  raw: unknown,
  fallbackItemId?: string
): RateItemVariant | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const variantKey = readNonEmptyString(ownProp(raw, 'variant_key'));
  if (
    !id ||
    !variantKey ||
    isUnsafeObjectKey(id) ||
    isUnsafeObjectKey(variantKey)
  ) {
    return null;
  }
  const rawItemId = ownProp(raw, 'item_id');
  const itemId =
    rawItemId === undefined
      ? (fallbackItemId ?? null)
      : readNonEmptyString(rawItemId);
  const rawSlug = ownProp(raw, 'slug');
  const slug = rawSlug === undefined ? id : readNonEmptyString(rawSlug);
  if (
    !itemId ||
    !slug ||
    isUnsafeObjectKey(itemId) ||
    isUnsafeObjectKey(slug)
  ) {
    return null;
  }
  return {
    id,
    item_id: itemId,
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    variant_key: variantKey,
    variant_name: readNullableString(ownProp(raw, 'variant_name')),
    sort_order: readNullableFiniteNumber(ownProp(raw, 'sort_order')),
    storage_gb: readPositiveFiniteNumber(ownProp(raw, 'storage_gb')),
    min_price: readNonNegativeNumber(ownProp(raw, 'min_price')),
    max_price: readNonNegativeNumber(ownProp(raw, 'max_price')),
    merchant_count: readNonNegativeNumber(ownProp(raw, 'merchant_count')),
  };
}

function normalizeRateItemVariants(
  raw: unknown,
  fallbackItemId?: string
): RateItemVariant[] {
  const out: RateItemVariant[] = [];
  for (const candidate of denseArrayElements(raw)) {
    const variant = normalizeRateItemVariant(candidate, fallbackItemId);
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
    if (!item) return null;
    return { kind: 'item', item, variant: null };
  }
  if (kind === 'variant') {
    const item = normalizeRateItem(ownProp(raw, 'item'));
    if (!item) return null;
    const variant = normalizeRateItemVariant(ownProp(raw, 'variant'), item.id);
    if (!variant) return null;
    const retired = ownProp(raw, 'retired') === true;
    return { kind: 'variant', item, variant, retired };
  }
  return null;
}

async function readItemWithClient(
  client: ItemCompareClient,
  column: 'slug' | 'id',
  value: string
): Promise<RateItem | null> {
  let query = client.from('items');
  query = invokeQueryMethod(query, 'select', ITEM_SELECT);
  query = invokeQueryMethod(query, 'eq', column, value);
  query = invokeQueryMethod(query, 'eq', 'status', 'published');
  const res = await (invokeQueryMethod(
    query,
    'maybeSingle'
  ) as PromiseLike<unknown>);
  const { data, error } = readDbResult(res);
  if (error) {
    throw itemReadError('item', error);
  }
  return normalizeRateItem(data);
}

async function getItemVariantsWithClient(
  client: ItemCompareClient,
  itemId: string
): Promise<RateItemVariant[]> {
  const clean = readNonEmptyString(itemId);
  if (!clean || isUnsafeObjectKey(clean)) return [];
  const rows: RateItemVariant[] = [];
  for (let offset = 0; ; offset += VARIANT_BATCH_SIZE) {
    let query = client.from('master_products');
    query = invokeQueryMethod(query, 'select', ITEM_VARIANT_SELECT);
    query = invokeQueryMethod(query, 'eq', 'item_id', clean);
    query = invokeQueryMethod(query, 'eq', 'status', 'published');
    query = invokeQueryMethod(query, 'order', 'id');
    const res = await (invokeQueryMethod(
      query,
      'range',
      offset,
      offset + VARIANT_BATCH_SIZE - 1
    ) as PromiseLike<unknown>);
    const { data, error } = readDbResult(res);
    if (error) {
      throw itemReadError('item variants', error);
    }
    if (!Array.isArray(data)) break;
    rows.push(...normalizeRateItemVariants(data, clean));
    if (data.length < VARIANT_BATCH_SIZE) break;
  }
  return sortItemVariants(rows);
}

async function getItemByPreviousSlugWithClient(
  client: ItemCompareClient,
  clean: string
): Promise<RateItem | null> {
  let query = client.from('items');
  query = invokeQueryMethod(query, 'select', ITEM_SELECT);
  query = invokeQueryMethod(query, 'contains', 'metadata', {
    previous_slugs: [clean],
  });
  query = invokeQueryMethod(query, 'eq', 'status', 'published');
  query = invokeQueryMethod(query, 'order', 'updated_at', {
    ascending: false,
  });
  const res = await (invokeQueryMethod(
    query,
    'limit',
    1
  ) as PromiseLike<unknown>);
  const { data, error } = readDbResult(res);
  if (error) {
    throw itemReadError('item', error);
  }
  const rows = denseArrayElements(data);
  const moved = rows.length > 0 ? normalizeRateItem(rows[0]) : null;
  if (!moved || moved.slug === clean) return null;
  return (await getItemVariantsWithClient(client, moved.id)).length > 0
    ? moved
    : null;
}

async function resolveCatalogSlugWithClient(
  client: ItemCompareClient,
  slug: string
): Promise<CatalogSlugResolution | null> {
  const clean =
    readNonEmptyString(slug)
      ?.replace(/\p{Cc}+/gu, '')
      .trim() ?? '';
  if (!clean || !SLUG_REGEX.test(clean) || isUnsafeObjectKey(clean)) {
    return null;
  }
  const item = await readItemWithClient(client, 'slug', clean);
  if (item) {
    const variants = await getItemVariantsWithClient(client, item.id);
    if (variants.length > 0) {
      return { kind: 'item', item, variant: null };
    }
  }

  let variantQuery = client.from('master_products');
  variantQuery = invokeQueryMethod(
    variantQuery,
    'select',
    `${ITEM_VARIANT_SELECT}, status`
  );
  variantQuery = invokeQueryMethod(variantQuery, 'eq', 'slug', clean);
  variantQuery = invokeQueryMethod(variantQuery, 'in', 'status', [
    'published',
    'archived',
  ]);
  const variantRes = await (invokeQueryMethod(
    variantQuery,
    'maybeSingle'
  ) as PromiseLike<unknown>);
  const { data, error } = readDbResult(variantRes);
  if (error) {
    throw itemReadError('variant', error);
  }
  const variant = normalizeRateItemVariant(data);
  if (!variant) {
    if (isPlainRecord(data)) {
      const id = readNonEmptyString(ownProp(data, 'id'));
      const status = ownProp(data, 'status');
      const itemId = ownProp(data, 'item_id');
      const variantKey = ownProp(data, 'variant_key');
      const hasVariantKey =
        typeof variantKey === 'string' && variantKey.length > 0;
      if (
        id &&
        !isUnsafeObjectKey(id) &&
        status === 'published' &&
        (itemId == null || !hasVariantKey)
      ) {
        return { kind: 'unlinked', item: null, variant: null };
      }
    }
    const moved = await getItemByPreviousSlugWithClient(client, clean);
    return moved ? { kind: 'item', item: moved, variant: null } : null;
  }

  const owner = await readItemWithClient(client, 'id', variant.item_id);
  if (!owner) {
    const moved = await getItemByPreviousSlugWithClient(client, clean);
    return moved ? { kind: 'item', item: moved, variant: null } : null;
  }
  const retired = isPlainRecord(data) && ownProp(data, 'status') === 'archived';
  return { kind: 'variant', item: owner, variant, retired };
}

function readDepFn<T extends (...args: never[]) => unknown>(
  deps: Record<string, unknown> | null,
  key: string
): T | null {
  if (!deps) return null;
  const candidate = ownProp(deps, key);
  return typeof candidate === 'function' ? (candidate as T) : null;
}

function resolveDeps(deps?: unknown): ResolvedItemCompareDeps {
  const safeDeps = isPlainRecord(deps) ? deps : null;
  const customResolution = readDepFn<
    NonNullable<ItemCompareDeps['getCatalogSlugResolution']>
  >(safeDeps, 'getCatalogSlugResolution');
  const customVariants = readDepFn<
    NonNullable<ItemCompareDeps['getItemVariants']>
  >(safeDeps, 'getItemVariants');

  let resolvedClient: ItemCompareClient | null = null;
  let invalidClient = false;
  if (safeDeps) {
    const hasClient =
      Object.prototype.hasOwnProperty.call(safeDeps, 'client') &&
      ownProp(safeDeps, 'client') !== undefined;
    const hasSupabase =
      Object.prototype.hasOwnProperty.call(safeDeps, 'supabase') &&
      ownProp(safeDeps, 'supabase') !== undefined;
    if (hasClient || hasSupabase) {
      const rawClient = hasClient
        ? ownProp(safeDeps, 'client')
        : ownProp(safeDeps, 'supabase');
      resolvedClient = resolveCompareClient(rawClient);
      if (!resolvedClient) {
        invalidClient = true;
      }
    }
  }

  return {
    getCatalogSlugResolution: customResolution
      ? async (slug: string) =>
          normalizeCatalogSlugResolution(await customResolution(slug))
      : resolvedClient
        ? (slug: string) => resolveCatalogSlugWithClient(resolvedClient, slug)
        : async (slug: string) =>
            normalizeCatalogSlugResolution(
              await getCachedCatalogSlugResolution(slug)
            ),
    getItemVariants: customVariants
      ? async (item: RateItem) =>
          normalizeRateItemVariants(await customVariants(item), item.id)
      : resolvedClient
        ? (item: RateItem) => getItemVariantsWithClient(resolvedClient, item.id)
        : async (item: RateItem) =>
            normalizeRateItemVariants(
              await getCachedItemVariants(item),
              item.id
            ),
    invalidClient: invalidClient && (!customResolution || !customVariants),
  };
}

async function resolveSlugAnyCase(
  slug: string,
  deps: ResolvedItemCompareDeps
): Promise<ResolvedSlugResult> {
  if (
    typeof slug !== 'string' ||
    !SLUG_REGEX.test(slug) ||
    isUnsafeObjectKey(slug)
  ) {
    return {
      slug: typeof slug === 'string' ? slug : '',
      resolution: null,
      itemCategoryId: null,
    };
  }
  // As typed, then lower-cased: the catalogue lookup is exact (#1383).
  const found = await lookupSlugAnyCase(slug, deps.getCatalogSlugResolution);
  const normalized = normalizeCatalogSlugResolution(found.found);
  return {
    slug: found.slug,
    resolution: await toCompareResolution(normalized, deps),
    itemCategoryId:
      normalized && normalized.kind !== 'unlinked'
        ? (normalized.item.category_id ?? null)
        : null,
  };
}

async function toCompareResolution(
  resolution: CatalogSlugResolution | null,
  deps: ResolvedItemCompareDeps
): Promise<CompareResolution> {
  // No published Item for this slug: it compares as a plain master, as with
  // the flag off (a master of a draft Item, or an unknown slug that the
  // compare read then drops) (#1275).
  if (!resolution) return { kind: 'unlinked' };
  if (resolution.kind === 'unlinked') return { kind: 'unlinked' };
  const variants = normalizeRateItemVariants(
    await deps.getItemVariants(resolution.item),
    resolution.item.id
  );
  return resolution.kind === 'item'
    ? { kind: 'item', item: resolution.item, variants }
    : {
        kind: 'variant',
        item: resolution.item,
        variant: resolution.variant,
        variants,
        retired: resolution.retired,
      };
}

/**
 * The targets to compare for the requested tokens (Item or variant
 * slugs, `slug@256gb` pinning a size), one per Item, in request order; null
 * while the Item model is off.
 */
export function resolveCompareTargets(
  tokens: readonly string[],
  resolveUnlinkedPin?: (raw: string) => string | undefined,
  deps?: ItemCompareDeps
): Promise<Array<{ variantSlug: string; itemId: string | null }> | null>;
export function resolveCompareTargets(
  tokens: readonly string[],
  deps?: ItemCompareDeps
): Promise<Array<{ variantSlug: string; itemId: string | null }> | null>;
export function resolveCompareTargets(
  tokens: readonly string[],
  resolveUnlinkedPinOrDeps?:
    ((raw: string) => string | undefined) | ItemCompareDeps,
  maybeDeps?: ItemCompareDeps
): Promise<Array<{ variantSlug: string; itemId: string | null }> | null> {
  const resolveUnlinkedPin =
    typeof resolveUnlinkedPinOrDeps === 'function'
      ? resolveUnlinkedPinOrDeps
      : undefined;
  const rawDeps =
    typeof resolveUnlinkedPinOrDeps === 'function' || maybeDeps !== undefined
      ? maybeDeps
      : resolveUnlinkedPinOrDeps;
  const resolvedDeps = resolveDeps(rawDeps);

  return whenItemModel('compare slugs', async () => {
    if (resolvedDeps.invalidClient) {
      throw new RateDataUnavailableError('compare slugs', {
        message: 'Invalid item compare client',
      });
    }
    const safeTokens = denseArrayElements(tokens).filter(
      (raw): raw is string =>
        typeof raw === 'string' && !isUnsafeCompareToken(raw)
    );
    const resolutionCache = new Map<string, Promise<ResolvedSlugResult>>();
    const lookupTypedSlug = (
      typedSlug: string
    ): Promise<ResolvedSlugResult> => {
      if (!typedSlug || isUnsafeObjectKey(typedSlug)) {
        return Promise.resolve({
          slug: typedSlug,
          resolution: null,
          itemCategoryId: null,
        });
      }
      const existing = resolutionCache.get(typedSlug);
      if (existing) return existing;
      const pending = resolveSlugAnyCase(typedSlug, resolvedDeps);
      resolutionCache.set(typedSlug, pending);
      return pending;
    };

    const targets = await Promise.all(
      safeTokens.map(async (raw) => {
        const token = parseCompareToken(raw);
        // Looked up as typed, then lower-cased (#1383).
        const typedSlug = parseCompareToken(raw, true).slug;
        if (
          !typedSlug ||
          isUnsafeObjectKey(typedSlug) ||
          (token.variantKey && isUnsafeObjectKey(token.variantKey))
        ) {
          return null;
        }
        const resolved = await lookupTypedSlug(typedSlug);
        const target = compareTarget(resolved.resolution, token);
        if (!target) return null;
        const candidateSlug =
          target.itemId === null && token.variantKey && resolveUnlinkedPin
            ? resolveUnlinkedPin(raw)
            : target.variantSlug;
        const masterSlug =
          typeof candidateSlug === 'string' &&
          candidateSlug.trim().length > 0 &&
          !isUnsafeCompareToken(candidateSlug)
            ? candidateSlug.trim()
            : null;
        return masterSlug
          ? {
              ...target,
              masterSlug,
            }
          : null;
      })
    );
    // Take the first size for each Item or unlinked alias before comparing
    // the exact masters and their published owners.
    return dedupeCompareTargets(targets).map(({ masterSlug, itemId }) => ({
      variantSlug: masterSlug,
      itemId,
    }));
  });
}

export async function resolveCompareSlugs(
  tokens: readonly string[],
  deps?: ItemCompareDeps
): Promise<string[] | null> {
  const targets = await resolveCompareTargets(tokens, undefined, deps);
  return targets?.map((target) => target.variantSlug) ?? null;
}

/** The versus route for two URL slugs; null while the Item model is off. */
export function resolveVersusPlan(
  slugA: string,
  slugB: string,
  deps?: ItemCompareDeps
): Promise<VersusPlan | null> {
  const resolvedDeps = resolveDeps(deps);
  return whenItemModel('versus route', async () => {
    if (resolvedDeps.invalidClient) {
      throw new RateDataUnavailableError('versus route', {
        message: 'Invalid item compare client',
      });
    }
    if (
      typeof slugA !== 'string' ||
      typeof slugB !== 'string' ||
      isUnsafeCompareToken(slugA) ||
      isUnsafeCompareToken(slugB)
    ) {
      return { kind: 'not_found' };
    }
    // Each side is looked up as typed, then lower-cased, and is planned under
    // the slug it was found under, so an unlinked side keeps the case the
    // compare read knows (DOS/Rate#1383).
    const [sideA, sideB] = await Promise.all([
      resolveSlugAnyCase(parseCompareToken(slugA, true).slug, resolvedDeps),
      resolveSlugAnyCase(parseCompareToken(slugB, true).slug, resolvedDeps),
    ]);
    const plan = planVersusRoute(sideA, sideB);
    return plan.kind === 'legacy' ? null : plan;
  });
}

/**
 * The variant a watchlist slug watches. Alerts stay per size (Q5): an old
 * variant slug watches its size, an Item with one size that size, and an
 * Item with several needs a size first (`sizeRequired`, with its default
 * size for the price shown meanwhile). Null while the Item model is off or
 * the slug is no Item.
 */
export function resolveWatchlistSlug(
  slug: string,
  deps?: ItemCompareDeps
): Promise<{
  variantSlug: string;
  itemSlug: string;
  itemCategoryId: string | null;
  sizeRequired: boolean;
} | null> {
  const resolvedDeps = resolveDeps(deps);
  return whenItemModel('watchlist slug', async () => {
    if (resolvedDeps.invalidClient) {
      throw new RateDataUnavailableError('watchlist slug', {
        message: 'Invalid item compare client',
      });
    }
    if (typeof slug !== 'string' || isUnsafeCompareToken(slug)) {
      return null;
    }
    const {
      slug: matchedSlug,
      resolution,
      itemCategoryId,
    } = await resolveSlugAnyCase(slug, resolvedDeps);
    if (!resolution || resolution.kind === 'unlinked') return null;
    if (resolution.kind === 'variant' && !resolution.retired) {
      return {
        variantSlug: resolution.variant.slug,
        itemSlug: resolution.item.slug,
        itemCategoryId,
        sizeRequired: false,
      };
    }
    const { item, variants } = resolution;
    // An Item may share its slug with one of its sizes (design doc 5.1):
    // that size is the one watched, as before the Item model.
    const sameSlug = variants.find((v) => v.slug === matchedSlug);
    if (resolution.kind === 'item' && sameSlug) {
      return {
        variantSlug: sameSlug.slug,
        itemSlug: item.slug,
        itemCategoryId,
        sizeRequired: false,
      };
    }
    const shown = pickItemVariant(item, variants, null);
    // A retired size is never swapped for another one silently: the alert
    // was for that size, so a size is asked for again (review round 1).
    const retired = resolution.kind === 'variant';
    return shown
      ? {
          variantSlug: shown.slug,
          itemSlug: item.slug,
          itemCategoryId,
          sizeRequired: retired || variants.length > 1,
        }
      : null;
  });
}
