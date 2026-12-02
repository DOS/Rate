import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import {
  BANK_TYPE_CODES,
  type BankTypeCode,
  type BankTypeFacet,
} from '@repo/shared-data/rules';
import {
  isItemRelationsMissingSchemaError,
  sanitizeRelationSlug,
  sanitizeRelationUuid,
} from './item-relations';
import { toFormatLocale, type FormatLocale } from './locale-format';
import { createLogger } from './logger';
import { getRateClient, RateDataUnavailableError } from './rate-api';

const log = createLogger('lib.bank-directory');

const BANK_TYPE_SET: ReadonlySet<string> = new Set(BANK_TYPE_CODES);
const UNSAFE_BANK_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BANK_COUNT_CHUNK_SIZE = 20;
const BANK_SOURCE_CHUNK_SIZE = 100;
const BANK_REL_PAGE_SIZE = 1000;
const BANK_REL_MAX_PAGES = 20;
const BANK_PRODUCT_SOURCE_CATEGORIES = [
  'credit-cards',
  'bank-savings',
] as const;

const BANK_TYPE_LABELS: Readonly<
  Record<BankTypeCode, Readonly<Record<FormatLocale, string>>>
> = {
  state_owned: {
    vi: 'Ngân hàng TM Nhà nước (Big4)',
    en: 'State-owned commercial bank (Big4)',
    cs: 'Státní komerční banka (Big4)',
  },
  joint_stock: {
    vi: 'Ngân hàng TMCP',
    en: 'Joint-stock commercial bank',
    cs: 'Akciová komerční banka',
  },
  foreign: {
    vi: 'Ngân hàng 100% vốn nước ngoài',
    en: 'Wholly foreign-owned bank',
    cs: 'Zahraniční banka',
  },
  digital_bank: {
    vi: 'Ngân hàng số',
    en: 'Digital bank',
    cs: 'Digitální banka',
  },
};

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

function resolveClient(deps?: {
  readonly client?: BankDirectoryClient;
}): BankDirectoryClient {
  return deps?.client ?? (getRateClient() as unknown as BankDirectoryClient);
}

function emptyNullProtoRecord(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

function isMissingBankRpcOrSchemaError(
  error:
    { code?: unknown; message?: unknown; status?: unknown } | null | undefined
): boolean {
  if (!error) return false;
  if (isItemRelationsMissingSchemaError(error)) return true;
  if (error.status === 404) return true;
  if (
    typeof error.message === 'string' &&
    /could not find the function|schema cache|does not exist/i.test(
      error.message
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Validates and normalizes a `bank_type` filter token against the canonical
 * 4-value taxonomy (`state_owned | joint_stock | foreign | digital_bank`).
 */
export function sanitizeBankType(raw: unknown): BankTypeCode | null {
  if (typeof raw !== 'string') return null;
  if (/\p{Cc}/u.test(raw)) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || UNSAFE_BANK_KEYS.has(cleaned)) return null;
  return BANK_TYPE_SET.has(cleaned) ? (cleaned as BankTypeCode) : null;
}

/**
 * Localized display label for a canonical `bank_type` code.
 */
export function formatBankTypeLabel(
  bankType: unknown,
  locale?: string | null
): string | null {
  const clean = sanitizeBankType(bankType);
  if (!clean) return null;
  return BANK_TYPE_LABELS[clean][toFormatLocale(locale)];
}

/**
 * Normalizes `rate.get_bank_type_facets()` JSONB/array payload into canonical,
 * ordered facets with positive counts.
 */
export function normalizeBankTypeFacets(raw: unknown): BankTypeFacet[] {
  if (!Array.isArray(raw)) return [];
  const countsByType = new Map<BankTypeCode, number>();
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const cleanType = sanitizeBankType(rec.bank_type);
    if (!cleanType) continue;
    const rawCount =
      typeof rec.bank_count === 'number'
        ? rec.bank_count
        : typeof rec.bank_count === 'string' && rec.bank_count.trim() !== ''
          ? Number(rec.bank_count.trim())
          : Number.NaN;
    if (!Number.isFinite(rawCount) || rawCount <= 0) continue;
    const safeCount = Math.floor(rawCount);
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
  for (const entry of raw) {
    const candidate =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object'
          ? ((entry as Record<string, unknown>).item_id ??
            (entry as Record<string, unknown>).id)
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
  const { data, error } = await resolveClient(deps).rpc(
    'get_bank_type_facets',
    {}
  );

  if (error) {
    if (isMissingBankRpcOrSchemaError(error)) {
      return [];
    }
    log.error('get_bank_type_facets RPC failed', {
      code: error.code,
      message: error.message,
    });
    throw new RateDataUnavailableError('bank type facets', error);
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

  const { data, error } = await resolveClient(deps).rpc(
    'get_bank_item_ids_by_type',
    { p_bank_type: cleanType }
  );

  if (error) {
    if (isMissingBankRpcOrSchemaError(error)) {
      return [];
    }
    log.error('get_bank_item_ids_by_type RPC failed', {
      bankType: cleanType,
      code: error.code,
      message: error.message,
    });
    throw new RateDataUnavailableError('bank type filter', error);
  }

  return normalizeUuidList(data);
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
  const cleanSlugs = Array.from(
    new Set(bankSlugs.map((slug) => sanitizeRelationSlug(slug)).filter(Boolean))
  ).slice(0, 250);
  if (cleanSlugs.length === 0) return emptyNullProtoRecord();

  const db = resolveClient(deps);
  const { data: catRows, error: catError } = await db
    .from('categories')
    .select('id, slug')
    .in('slug', ['banks', ...BANK_PRODUCT_SOURCE_CATEGORIES]);

  if (catError) {
    if (isMissingBankRpcOrSchemaError(catError)) {
      return emptyNullProtoRecord();
    }
    log.error('bank product count category lookup failed', {
      code: catError.code,
      message: catError.message,
    });
    throw new RateDataUnavailableError('bank product counts', catError);
  }

  let banksCategoryId: string | null = null;
  const allowedProductCategoryIds = new Set<string>();
  for (const row of Array.isArray(catRows) ? catRows : []) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const id = sanitizeRelationUuid(rec.id);
    const slug =
      typeof rec.slug === 'string' ? rec.slug.trim().toLowerCase() : '';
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
    const { data, error } = await db
      .from('items')
      .select('id, slug')
      .eq('status', 'published')
      .eq('category_id', banksCategoryId)
      .in('slug', chunk);

    if (error) {
      if (isMissingBankRpcOrSchemaError(error)) {
        return emptyNullProtoRecord();
      }
      log.error('bank product count target items lookup failed', {
        code: error.code,
        message: error.message,
      });
      throw new RateDataUnavailableError('bank product counts', error);
    }

    for (const row of Array.isArray(data) ? data : []) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const id = sanitizeRelationUuid(r.id);
      const slug = sanitizeRelationSlug(r.slug);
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
      const { data, error } = await db
        .from('item_relations')
        .select('target_item_id, source_item_id')
        .eq('relation_type', 'issued_by')
        .eq('status', 'published')
        .in('target_item_id', chunk)
        .order('target_item_id', { ascending: true })
        .order('source_item_id', { ascending: true })
        .range(from, to);

      if (error) {
        if (isMissingBankRpcOrSchemaError(error)) {
          return emptyNullProtoRecord();
        }
        log.error('bank product count relations lookup failed', {
          code: error.code,
          message: error.message,
        });
        throw new RateDataUnavailableError('bank product counts', error);
      }

      const rows = Array.isArray(data) ? data : [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        const targetId = sanitizeRelationUuid(r.target_item_id);
        const sourceId = sanitizeRelationUuid(r.source_item_id);
        if (!targetId || !sourceId || !itemIdToSlug.has(targetId)) continue;
        let set = productsByBank.get(targetId);
        if (!set) {
          set = new Set<string>();
          productsByBank.set(targetId, set);
        }
        set.add(sourceId);
        allSourceIds.add(sourceId);
      }

      if (rows.length < BANK_REL_PAGE_SIZE) break;
    }
  }

  if (allSourceIds.size === 0) return emptyNullProtoRecord();

  const publishedSourceIds = new Set<string>();
  const candidateSources = Array.from(allSourceIds);
  const allowedCategoryIdList = Array.from(allowedProductCategoryIds);
  for (let i = 0; i < candidateSources.length; i += BANK_SOURCE_CHUNK_SIZE) {
    const sourceChunk = candidateSources.slice(i, i + BANK_SOURCE_CHUNK_SIZE);
    const { data, error } = await db
      .from('items')
      .select('id, category_id')
      .eq('status', 'published')
      .in('category_id', allowedCategoryIdList)
      .in('id', sourceChunk);

    if (error) {
      if (isMissingBankRpcOrSchemaError(error)) {
        return emptyNullProtoRecord();
      }
      log.error('bank product source verification failed', {
        code: error.code,
        message: error.message,
      });
      throw new RateDataUnavailableError('bank product counts', error);
    }

    for (const row of Array.isArray(data) ? data : []) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const sourceId = sanitizeRelationUuid(r.id);
      const sourceCatId = sanitizeRelationUuid(r.category_id);
      if (
        sourceId &&
        sourceCatId &&
        allowedProductCategoryIds.has(sourceCatId)
      ) {
        publishedSourceIds.add(sourceId);
      }
    }
  }

  const counts = emptyNullProtoRecord();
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
      counts[slug] = count;
    }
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
  const cleanSorted = Array.from(
    new Set(bankSlugs.map((slug) => sanitizeRelationSlug(slug)).filter(Boolean))
  )
    .sort()
    .slice(0, 250);
  if (cleanSorted.length === 0) return Promise.resolve(emptyNullProtoRecord());
  return _getCachedBankProductCountsBatch(cleanSorted.join(','));
}
