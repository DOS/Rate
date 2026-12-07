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
const MAX_BANK_SLUGS_BATCH = 250;
const MAX_ARRAY_SCAN = 5_000;
const MAX_ERROR_MESSAGE_LEN = 512;
const BANK_PRODUCT_SOURCE_CATEGORIES = [
  'credit-cards',
  'bank-savings',
] as const;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const NON_DECIMAL_PREFIX_RE = /^[+-]?0[xbo]/i;
const MISSING_SCHEMA_MESSAGE_RE =
  /could not find the function|schema cache|does not exist/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function readOwnArrayItems(raw: unknown, maxItems = MAX_ARRAY_SCAN): unknown[] {
  const out: unknown[] = [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

function safeErrorMessage(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.message === 'string') {
      return truncateUtf16Safe(
        sanitizeLoneSurrogates(err.message),
        MAX_ERROR_MESSAGE_LEN
      );
    }
    return typeof err === 'string'
      ? truncateUtf16Safe(sanitizeLoneSurrogates(err), MAX_ERROR_MESSAGE_LEN)
      : truncateUtf16Safe(
          sanitizeLoneSurrogates(String(err)),
          MAX_ERROR_MESSAGE_LEN
        );
  } catch {
    return '';
  }
}

function resolveClientMethod<T extends (...args: never[]) => unknown>(
  target: object,
  methodName: 'rpc' | 'from'
): T | null {
  try {
    let cur: object | null = target;
    let depth = 0;
    while (cur && cur !== Object.prototype && depth < 16) {
      if (Object.hasOwn(cur, methodName)) {
        const fn = (cur as Record<string, unknown>)[methodName];
        return typeof fn === 'function' ? (fn as T) : null;
      }
      cur = Object.getPrototypeOf(cur);
      depth += 1;
    }
  } catch {
    return null;
  }
  return null;
}

function wrapBankClient(candidate: unknown): BankDirectoryClient | null {
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    safeIsArray(candidate)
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
  if (isPlainRecord(error)) {
    const rawMessage = ownProp(error, 'message');
    return {
      code: ownProp(error, 'code'),
      message:
        typeof rawMessage === 'string'
          ? sanitizeLoneSurrogates(rawMessage)
          : undefined,
      status: ownProp(error, 'status'),
    };
  }
  if (typeof error === 'string') {
    const clean = sanitizeLoneSurrogates(error);
    return {
      code: undefined,
      message: clean.length > 0 ? clean : undefined,
      status: undefined,
    };
  }
  let isErrorInstance = false;
  try {
    isErrorInstance = error instanceof Error;
  } catch {
    isErrorInstance = false;
  }
  if (isErrorInstance) {
    const errObj = error as Error;
    let code: unknown;
    let status: unknown;
    try {
      code = Object.hasOwn(errObj, 'code')
        ? (errObj as unknown as Record<string, unknown>).code
        : undefined;
    } catch {
      code = undefined;
    }
    try {
      status = Object.hasOwn(errObj, 'status')
        ? (errObj as unknown as Record<string, unknown>).status
        : undefined;
    } catch {
      status = undefined;
    }
    const msg = safeErrorMessage(errObj);
    return {
      code,
      message: msg.length > 0 ? msg : undefined,
      status,
    };
  }
  return { code: undefined, message: undefined, status: undefined };
}

function isMissingBankRpcOrSchemaError(error: unknown): boolean {
  if (isPlainRecord(error) && isItemRelationsMissingSchemaError(error)) {
    return true;
  }
  const { code, message, status } = readErrorDetails(error);
  if (typeof code === 'string' && isItemRelationsMissingSchemaError({ code })) {
    return true;
  }
  if (status === 404) return true;
  if (typeof message === 'string' && MISSING_SCHEMA_MESSAGE_RE.test(message)) {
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
  let rawCount = Number.NaN;
  if (typeof rawCountField === 'number') {
    rawCount = rawCountField;
  } else if (typeof rawCountField === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(rawCountField)) return null;
    const trimmed = rawCountField.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      CONTROL_CHAR_RE.test(trimmed) ||
      NON_DECIMAL_PREFIX_RE.test(trimmed)
    ) {
      return null;
    }
    rawCount = Number(trimmed);
  }
  if (!Number.isFinite(rawCount) || rawCount <= 0) return null;
  const floored = normalizeZero(
    Math.min(Number.MAX_SAFE_INTEGER, Math.floor(rawCount))
  );
  return floored > 0 ? floored : null;
}

/**
 * Normalizes `rate.get_bank_type_facets()` JSONB/array payload into canonical,
 * ordered facets with positive counts.
 */
export function normalizeBankTypeFacets(raw: unknown): BankTypeFacet[] {
  const rows = readOwnArrayItems(raw);
  if (rows.length === 0) return [];
  const countsByType = new Map<BankTypeCode, number>();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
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
  const out: BankTypeFacet[] = [];
  for (let i = 0; i < BANK_TYPE_CODES.length; i += 1) {
    const code = BANK_TYPE_CODES[i]!;
    const count = countsByType.get(code);
    if (count !== undefined) {
      appendItem(out, {
        bank_type: code,
        bank_count: count,
      });
    }
  }
  return out;
}

function normalizeUuidList(raw: unknown): string[] {
  const entries = readOwnArrayItems(raw);
  if (entries.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const candidate =
      typeof entry === 'string'
        ? entry
        : isPlainRecord(entry)
          ? (ownProp(entry, 'item_id') ?? ownProp(entry, 'id'))
          : null;
    const id = sanitizeRelationUuid(candidate);
    if (id && !seen.has(id)) {
      seen.add(id);
      appendItem(out, id);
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

function extractCleanBankSlugs(bankSlugs: unknown, sort: boolean): string[] {
  const ownItems = readOwnArrayItems(bankSlugs);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < ownItems.length; i += 1) {
    const clean = sanitizeRelationSlug(ownItems[i]);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    appendItem(out, clean);
    if (!sort && out.length >= MAX_BANK_SLUGS_BATCH) {
      break;
    }
  }
  if (sort) {
    out.sort();
    if (out.length > MAX_BANK_SLUGS_BATCH) {
      return out.slice(0, MAX_BANK_SLUGS_BATCH);
    }
  }
  return out;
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
  if (!safeIsArray(bankSlugs)) {
    return emptyNullProtoRecord();
  }
  const cleanSlugs = extractCleanBankSlugs(bankSlugs, false);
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
  const categoryRows = readOwnArrayItems(catRows);
  for (let i = 0; i < categoryRows.length; i += 1) {
    const row = categoryRows[i];
    if (!isPlainRecord(row)) continue;
    const id = sanitizeRelationUuid(ownProp(row, 'id'));
    const rawSlug = ownProp(row, 'slug');
    const slug =
      typeof rawSlug === 'string' && !HAS_LONE_SURROGATE_RE.test(rawSlug)
        ? rawSlug.trim().toLowerCase()
        : '';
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

    const itemRows = readOwnArrayItems(data);
    for (let r = 0; r < itemRows.length; r += 1) {
      const row = itemRows[r];
      if (!isPlainRecord(row)) continue;
      const id = sanitizeRelationUuid(ownProp(row, 'id'));
      const slug = sanitizeRelationSlug(ownProp(row, 'slug'));
      if (id && slug) {
        itemIdToSlug.set(id, slug);
      }
    }
  }

  const bankItemIds: string[] = [];
  for (const id of itemIdToSlug.keys()) {
    appendItem(bankItemIds, id);
  }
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

      const rows = readOwnArrayItems(data);
      for (let r = 0; r < rows.length; r += 1) {
        const row = rows[r];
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

      if (rows.length < BANK_REL_PAGE_SIZE) break;
    }
  }

  if (allSourceIds.size === 0) return emptyNullProtoRecord();

  const publishedSourceIds = new Set<string>();
  const candidateSources: string[] = [];
  for (const sourceId of allSourceIds) {
    appendItem(candidateSources, sourceId);
  }
  const allowedCategoryIdList: string[] = [];
  for (const catId of allowedProductCategoryIds) {
    appendItem(allowedCategoryIdList, catId);
  }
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

    const sourceRows = readOwnArrayItems(data);
    for (let r = 0; r < sourceRows.length; r += 1) {
      const row = sourceRows[r];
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
    setOwnProperty(counts, slug, count);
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
      const msg = safeErrorMessage(err);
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
  if (!safeIsArray(bankSlugs)) {
    return Promise.resolve(emptyNullProtoRecord());
  }
  const cleanSorted = extractCleanBankSlugs(bankSlugs, true);
  if (cleanSorted.length === 0) return Promise.resolve(emptyNullProtoRecord());
  return _getCachedBankProductCountsBatch(cleanSorted.join(','));
}
