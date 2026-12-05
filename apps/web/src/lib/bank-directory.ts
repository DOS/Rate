import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import {
  BANK_TYPE_CODES,
  type BankTypeCode,
  type BankTypeFacet,
} from '@repo/shared-data/rules';
import { sanitizeBankType } from './bank-type-format';
import {
  isItemRelationsMissingSchemaError,
  sanitizeRelationSlug,
  sanitizeRelationUuid,
} from './item-relations';
import { createLogger } from './logger';
import { getRateClient, RateDataUnavailableError } from './rate-api';

export { formatBankTypeLabel, sanitizeBankType } from './bank-type-format';

const log = createLogger('lib.bank-directory');

const BANK_COUNT_CHUNK_SIZE = 20;
const BANK_SOURCE_CHUNK_SIZE = 100;
const BANK_REL_PAGE_SIZE = 1000;
const BANK_REL_MAX_PAGES = 20;
const BANK_PRODUCT_SOURCE_CATEGORIES = [
  'credit-cards',
  'bank-savings',
] as const;

export interface BankDirectoryQuery {
  select: (columns: string) => BankDirectoryQuery;
  eq: (column: string, value: unknown) => BankDirectoryQuery;
  in: (column: string, values: readonly unknown[]) => BankDirectoryQuery;
  order: (column: string, opts?: { ascending?: boolean }) => BankDirectoryQuery;
  range: (from: number, to: number) => BankDirectoryQuery;
  then: PromiseLike<{
    data: unknown[] | null;
    error: { message: string; code?: string; status?: number } | null;
  }>['then'];
}

export interface BankDirectoryClient {
  rpc: (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{
    data: unknown;
    error: { message: string; code?: string; status?: number } | null;
  }>;
  from: (table: string) => BankDirectoryQuery;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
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

function resolveClientMethod<T extends (...args: never[]) => unknown>(
  target: object,
  methodName: 'rpc' | 'from'
): T | null {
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

function wrapBankClient(candidate: unknown): BankDirectoryClient | null {
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    Array.isArray(candidate)
  ) {
    return null;
  }
  const rpc = resolveClientMethod<BankDirectoryClient['rpc']>(candidate, 'rpc');
  const from = resolveClientMethod<BankDirectoryClient['from']>(
    candidate,
    'from'
  );
  if (!rpc && !from) {
    return null;
  }
  return {
    rpc: rpc
      ? (...args) => rpc.apply(candidate, args)
      : () => {
          throw new Error('BankDirectoryClient.rpc is not a function');
        },
    from: from
      ? (...args) => from.apply(candidate, args)
      : () => {
          throw new Error('BankDirectoryClient.from is not a function');
        },
  };
}

function resolveClient(deps?: {
  readonly client?: BankDirectoryClient;
}): BankDirectoryClient {
  if (isPlainRecord(deps)) {
    const wrapped = wrapBankClient(ownProp(deps, 'client'));
    if (wrapped) {
      return wrapped;
    }
  }
  return getRateClient() as unknown as BankDirectoryClient;
}

function emptyNullProtoRecord(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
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
  code: unknown;
  message: string | undefined;
  status: unknown;
} {
  if (!isPlainRecord(error)) {
    return {
      code: undefined,
      message:
        typeof error === 'string' && error.length > 0 ? error : undefined,
      status: undefined,
    };
  }
  const rawMessage = ownProp(error, 'message');
  return {
    code: ownProp(error, 'code'),
    message: typeof rawMessage === 'string' ? rawMessage : undefined,
    status: ownProp(error, 'status'),
  };
}

function isMissingBankRpcOrSchemaError(error: unknown): boolean {
  if (!isPlainRecord(error)) return false;
  const { code, message, status } = readErrorDetails(error);
  if (isItemRelationsMissingSchemaError({ code })) {
    return true;
  }
  if (status === 404) return true;
  if (
    typeof message === 'string' &&
    /could not find the function|schema cache|does not exist/i.test(message)
  ) {
    return true;
  }
  return false;
}

function throwOrIgnoreMissingSchema(
  error: unknown,
  logMessage: string,
  errorSubject: string,
  extraContext?: Record<string, unknown>
): void {
  if (isMissingBankRpcOrSchemaError(error)) {
    return;
  }
  const { code, message } = readErrorDetails(error);
  log.error(logMessage, {
    ...extraContext,
    code,
    message,
  });
  throw new RateDataUnavailableError(
    errorSubject,
    message !== undefined ? { message } : null
  );
}

function parseFacetCount(rawCountField: unknown): number | null {
  const rawCount =
    typeof rawCountField === 'number'
      ? rawCountField
      : typeof rawCountField === 'string' && rawCountField.trim() !== ''
        ? Number(rawCountField.trim())
        : Number.NaN;
  if (!Number.isFinite(rawCount) || rawCount <= 0) return null;
  const floored = Math.floor(rawCount);
  return floored > 0 ? floored : null;
}

/**
 * Normalizes `rate.get_bank_type_facets()` JSONB/array payload into canonical,
 * ordered facets with positive counts.
 */
export function normalizeBankTypeFacets(raw: unknown): BankTypeFacet[] {
  if (!Array.isArray(raw)) return [];
  const countsByType = new Map<BankTypeCode, number>();
  for (const row of denseArrayElements(raw)) {
    if (!isPlainRecord(row)) continue;
    const cleanType = sanitizeBankType(ownProp(row, 'bank_type'));
    if (!cleanType) continue;
    const rawCountField = ownProp(row, 'bank_count') ?? ownProp(row, 'count');
    const safeCount = parseFacetCount(rawCountField);
    if (safeCount === null) continue;
    countsByType.set(
      cleanType,
      Math.max(countsByType.get(cleanType) ?? 0, safeCount)
    );
  }
  return BANK_TYPE_CODES.filter((code) => countsByType.has(code)).map(
    (code) => ({
      bank_type: code,
      bank_count: countsByType.get(code)!,
    })
  );
}

function normalizeUuidList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of denseArrayElements(raw)) {
    const candidate =
      typeof entry === 'string'
        ? entry
        : isPlainRecord(entry)
          ? (ownProp(entry, 'item_id') ?? ownProp(entry, 'id'))
          : null;
    const id = sanitizeRelationUuid(candidate);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Reads `rate.get_bank_type_facets()`, returning `[]` gracefully when the
 * Phase 3A migration/RPC is not yet applied during rollout.
 */
export async function getBankTypeFacets(deps?: {
  readonly client?: BankDirectoryClient;
}): Promise<BankTypeFacet[]> {
  const { data, error, hasError } = readDbResponse(
    await resolveClient(deps).rpc('get_bank_type_facets', {})
  );

  if (hasError) {
    throwOrIgnoreMissingSchema(
      error,
      'get_bank_type_facets RPC failed',
      'bank type facets'
    );
    return [];
  }

  return normalizeBankTypeFacets(data);
}

/**
 * Reads `rate.get_bank_item_ids_by_type(p_bank_type)`, returning `[]`
 * gracefully for invalid codes or when the Phase 3A RPC is not yet rolled out.
 */
export async function getBankItemIdsByType(
  bankType: string,
  deps?: { readonly client?: BankDirectoryClient }
): Promise<string[]> {
  const cleanType = sanitizeBankType(bankType);
  if (!cleanType) return [];

  const { data, error, hasError } = readDbResponse(
    await resolveClient(deps).rpc('get_bank_item_ids_by_type', {
      p_bank_type: cleanType,
    })
  );

  if (hasError) {
    throwOrIgnoreMissingSchema(
      error,
      'get_bank_item_ids_by_type RPC failed',
      'bank type filter',
      { bankType: cleanType }
    );
    return [];
  }

  return normalizeUuidList(data);
}

function collectValidBankSlugs(bankSlugs: unknown): string[] {
  if (!Array.isArray(bankSlugs)) return [];
  const slugSet = new Set<string>();
  for (const rawSlug of denseArrayElements(bankSlugs)) {
    const clean = sanitizeRelationSlug(rawSlug);
    if (clean) {
      slugSet.add(clean);
    }
  }
  return Array.from(slugSet);
}

/**
 * Computes deduplicated published `issued_by` financial product counts
 * (`credit-cards` and `bank-savings` published source Items) keyed by
 * lowercase bank Item slug in a null-prototype record for `/banks` cards.
 */
export async function getBankProductCountsBatch(
  bankSlugs: readonly string[],
  deps?: { readonly client?: BankDirectoryClient }
): Promise<Record<string, number>> {
  const cleanSlugs = collectValidBankSlugs(bankSlugs).slice(0, 250);
  if (cleanSlugs.length === 0) return emptyNullProtoRecord();

  const db = resolveClient(deps);
  const {
    data: catRows,
    error: catError,
    hasError: hasCatError,
  } = readDbResponse(
    await db
      .from('categories')
      .select('id, slug')
      .in('slug', ['banks', ...BANK_PRODUCT_SOURCE_CATEGORIES])
  );

  if (hasCatError) {
    throwOrIgnoreMissingSchema(
      catError,
      'bank product count category lookup failed',
      'bank product counts'
    );
    return emptyNullProtoRecord();
  }

  let banksCategoryId: string | null = null;
  const allowedProductCategoryIds = new Set<string>();
  for (const row of denseArrayElements(catRows)) {
    if (!isPlainRecord(row)) continue;
    const id = sanitizeRelationUuid(ownProp(row, 'id'));
    const rawSlug = ownProp(row, 'slug');
    const slug =
      typeof rawSlug === 'string' ? rawSlug.trim().toLowerCase() : '';
    if (!id || !slug) continue;
    if (slug === 'banks') {
      banksCategoryId = id;
    } else if (slug === 'credit-cards' || slug === 'bank-savings') {
      allowedProductCategoryIds.add(id);
    }
  }

  if (!banksCategoryId || allowedProductCategoryIds.size === 0) {
    return emptyNullProtoRecord();
  }

  const itemIdToSlug = new Map<string, string>();
  for (let i = 0; i < cleanSlugs.length; i += BANK_COUNT_CHUNK_SIZE) {
    const chunk = cleanSlugs.slice(i, i + BANK_COUNT_CHUNK_SIZE);
    const { data, error, hasError } = readDbResponse(
      await db
        .from('items')
        .select('id, slug')
        .eq('status', 'published')
        .eq('category_id', banksCategoryId)
        .in('slug', chunk)
    );

    if (hasError) {
      throwOrIgnoreMissingSchema(
        error,
        'bank product count target items lookup failed',
        'bank product counts'
      );
      return emptyNullProtoRecord();
    }

    for (const row of denseArrayElements(data)) {
      if (!isPlainRecord(row)) continue;
      const id = sanitizeRelationUuid(ownProp(row, 'id'));
      const slug = sanitizeRelationSlug(ownProp(row, 'slug'));
      if (id && slug) {
        itemIdToSlug.set(id, slug);
      }
    }
  }

  const bankItemIds = Array.from(itemIdToSlug.keys());
  if (bankItemIds.length === 0) return emptyNullProtoRecord();

  const productsByBank = new Map<string, Set<string>>();
  const allSourceIds = new Set<string>();
  for (let i = 0; i < bankItemIds.length; i += BANK_COUNT_CHUNK_SIZE) {
    const chunk = bankItemIds.slice(i, i + BANK_COUNT_CHUNK_SIZE);
    for (let page = 0; page < BANK_REL_MAX_PAGES; page++) {
      const from = page * BANK_REL_PAGE_SIZE;
      const to = from + BANK_REL_PAGE_SIZE - 1;
      const { data, error, hasError } = readDbResponse(
        await db
          .from('item_relations')
          .select('target_item_id, source_item_id')
          .eq('relation_type', 'issued_by')
          .eq('status', 'published')
          .in('target_item_id', chunk)
          .order('target_item_id', { ascending: true })
          .order('source_item_id', { ascending: true })
          .range(from, to)
      );

      if (hasError) {
        throwOrIgnoreMissingSchema(
          error,
          'bank product count relations lookup failed',
          'bank product counts'
        );
        return emptyNullProtoRecord();
      }

      const rawRows = Array.isArray(data) ? data : [];
      for (const row of denseArrayElements(rawRows)) {
        if (!isPlainRecord(row)) continue;
        const rawRelType = ownProp(row, 'relation_type');
        if (rawRelType !== undefined && rawRelType !== 'issued_by') {
          continue;
        }
        const targetId = sanitizeRelationUuid(ownProp(row, 'target_item_id'));
        const sourceId = sanitizeRelationUuid(ownProp(row, 'source_item_id'));
        if (!targetId || !sourceId || !itemIdToSlug.has(targetId)) continue;
        let set = productsByBank.get(targetId);
        if (!set) {
          set = new Set<string>();
          productsByBank.set(targetId, set);
        }
        set.add(sourceId);
        allSourceIds.add(sourceId);
      }

      if (rawRows.length < BANK_REL_PAGE_SIZE) break;
    }
  }

  if (allSourceIds.size === 0) return emptyNullProtoRecord();

  const publishedSourceIds = new Set<string>();
  const candidateSources = Array.from(allSourceIds);
  const allowedCategoryIdList = Array.from(allowedProductCategoryIds);
  for (let i = 0; i < candidateSources.length; i += BANK_SOURCE_CHUNK_SIZE) {
    const sourceChunk = candidateSources.slice(i, i + BANK_SOURCE_CHUNK_SIZE);
    const { data, error, hasError } = readDbResponse(
      await db
        .from('items')
        .select('id, category_id')
        .eq('status', 'published')
        .in('category_id', allowedCategoryIdList)
        .in('id', sourceChunk)
    );

    if (hasError) {
      throwOrIgnoreMissingSchema(
        error,
        'bank product source verification failed',
        'bank product counts'
      );
      return emptyNullProtoRecord();
    }

    for (const row of denseArrayElements(data)) {
      if (!isPlainRecord(row)) continue;
      const sourceId = sanitizeRelationUuid(ownProp(row, 'id'));
      const sourceCatId = sanitizeRelationUuid(ownProp(row, 'category_id'));
      if (
        sourceId &&
        sourceCatId &&
        allowedProductCategoryIds.has(sourceCatId)
      ) {
        publishedSourceIds.add(sourceId);
      }
    }
  }

  const countBySlug = new Map<string, number>();
  for (const [targetId, slug] of itemIdToSlug.entries()) {
    const candidates = productsByBank.get(targetId);
    if (!candidates) continue;
    let count = 0;
    for (const sourceId of candidates) {
      if (publishedSourceIds.has(sourceId)) {
        count += 1;
      }
    }
    if (count > 0) {
      countBySlug.set(slug, (countBySlug.get(slug) ?? 0) + count);
    }
  }

  const counts = emptyNullProtoRecord();
  for (const [slug, count] of countBySlug.entries()) {
    Object.defineProperty(counts, slug, {
      value: count,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return counts;
}

function withSafeBankCache<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  keyParts: readonly string[],
  tags: readonly string[]
): (...args: TArgs) => Promise<TResult> {
  const cachedFn = unstable_cache(fn, [...keyParts], {
    revalidate: 300,
    tags: [...tags],
  });
  return async (...args: TArgs): Promise<TResult> => {
    try {
      return await cachedFn(...args);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes('incrementalCache') ||
        msg.includes('Invariant: incrementalCache missing') ||
        msg.includes('static generation store')
      ) {
        return fn(...args);
      }
      throw err;
    }
  };
}

const _getCachedBankTypeFacets = cache(() =>
  withSafeBankCache(
    () => getBankTypeFacets(),
    ['rate-bank-type-facets'],
    ['rate:products', 'rate:categories', 'rate:category:banks']
  )()
);

export function getCachedBankTypeFacets(): Promise<BankTypeFacet[]> {
  return _getCachedBankTypeFacets();
}

const _getCachedBankProductCountsBatch = cache((sortedCsv: string) =>
  withSafeBankCache(
    (csv: string) => getBankProductCountsBatch(csv ? csv.split(',') : []),
    ['rate-bank-product-counts', sortedCsv],
    ['rate:products', 'rate:item-relations', 'rate:category:banks']
  )(sortedCsv)
);

export function getCachedBankProductCountsBatch(
  bankSlugs: readonly string[]
): Promise<Record<string, number>> {
  const cleanSorted = collectValidBankSlugs(bankSlugs).sort().slice(0, 250);
  if (cleanSorted.length === 0) return Promise.resolve(emptyNullProtoRecord());
  return _getCachedBankProductCountsBatch(cleanSorted.join(','));
}
