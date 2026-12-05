import type { RateSupabaseClient } from './types.js';

export const DEFAULT_FETCH_ALL_MAX_PAGES = 500;
export const MAX_FETCH_ALL_PAGE_SIZE = 1000;
export const PAGE_ROWS = MAX_FETCH_ALL_PAGE_SIZE;
export const MAX_FETCH_ALL_PAGES_CEILING = 10_000;
export const MAX_SHOPEE_ENQUEUE_URL_LENGTH = 2048;
export const STRICT_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type KeysetFilter = (
  query: ReturnType<ReturnType<RateSupabaseClient['from']>['select']>
) => unknown;

export interface FetchByKeyOptions {
  readonly pageSize?: number;
}

export interface ParseShopeeEnqueueUrlOptions {
  readonly maxLength?: number;
}

const MAX_DENSE_ARRAY_ITEMS = 100_000;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

const QUERY_CHAIN_METHODS = [
  'select',
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'like',
  'likeAllOf',
  'likeAnyOf',
  'ilike',
  'ilikeAllOf',
  'ilikeAnyOf',
  'regexMatch',
  'regexIMatch',
  'is',
  'isDistinct',
  'in',
  'notIn',
  'contains',
  'containedBy',
  'rangeGt',
  'rangeGte',
  'rangeLt',
  'rangeLte',
  'rangeAdjacent',
  'overlaps',
  'textSearch',
  'match',
  'not',
  'or',
  'filter',
  'order',
  'range',
  'abortSignal',
  'returns',
  'overrideTypes',
  'throwOnError',
  'stripNulls',
  'setHeader',
] as const;

const QUERY_TERMINAL_METHODS = [
  'limit',
  'single',
  'maybeSingle',
  'csv',
  'geojson',
  'explain',
  'rollback',
] as const;

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function denseArrayElements<T = unknown>(value: unknown, maxItems = MAX_DENSE_ARRAY_ITEMS): T[] {
  if (!Array.isArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_DENSE_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, safeMax)
      : 0;
  const out: T[] = [];
  for (let i = 0; i < limit; i++) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        out.push(value[i] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    Array.isArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj) as unknown as T;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function callChainMethod(
  safeTable: string,
  target: unknown,
  methodName: string,
  ...args: unknown[]
): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`${safeTable}: Supabase query builder method "${methodName}" is not available`);
  }
  return fn(...args);
}

async function awaitQueryResult(value: unknown): Promise<unknown> {
  if (value instanceof Promise) {
    return await value;
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    return value;
  }
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
}

function wrapQueryBuilder(safeTable: string, target: unknown): Record<string, unknown> {
  const wrapper: Record<string, unknown> = Object.create(null);
  for (const chainMethod of QUERY_CHAIN_METHODS) {
    wrapper[chainMethod] = (...args: unknown[]) =>
      wrapQueryBuilder(safeTable, callChainMethod(safeTable, target, chainMethod, ...args));
  }
  for (const terminalMethod of QUERY_TERMINAL_METHODS) {
    wrapper[terminalMethod] = (...args: unknown[]) =>
      callChainMethod(safeTable, target, terminalMethod, ...args);
  }
  return wrapper;
}

function sanitizeLabel(raw: unknown, fallback: string, maxLen = 160): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (!rawError) return null;
  if (typeof rawError === 'string') {
    const cleaned = rawError
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return cleaned || 'unknown error';
  }
  if (typeof rawError !== 'object' || Array.isArray(rawError)) {
    return 'unknown error';
  }
  const msg = ownProp(rawError, 'message');
  if (typeof msg === 'string') {
    const cleaned = msg
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return cleaned || 'unknown error';
  }
  return 'unknown error';
}

function readSupabasePageResponse(raw: unknown): {
  data: unknown;
  errorMessage: string | null;
} {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { data: null, errorMessage: null };
  }
  const errorMessage = readSupabaseErrorMessage(ownProp(raw, 'error'));
  const data = ownProp(raw, 'data');
  return {
    data: data === undefined ? null : data,
    errorMessage,
  };
}

/**
 * Validates a strict canonical UUID (8-4-4-4-12 hex, no surrounding whitespace
 * or extra characters) for `--master` scoping and returns it lowercased.
 */
export function parseStrictMasterUuid(raw: unknown, flagName = '--master'): string {
  const safeFlag = sanitizeLabel(flagName, '--master', 64);
  if (typeof raw !== 'string' || !STRICT_UUID_REGEX.test(raw)) {
    throw new Error(`${safeFlag} must be a valid UUID.`);
  }
  return raw.toLowerCase();
}

function parsePositivePagingInt(raw: unknown, fallback: number, max: number): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 1) return fallback;
    return Math.min(max, Math.floor(raw));
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xob]/i.test(cleaned)) return fallback;
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed) || parsed < 1) return fallback;
    return Math.min(max, Math.floor(parsed));
  }
  return fallback;
}

function resolveFetchByKeyPageSize(raw: unknown): number {
  if (isPlainRecord(raw)) {
    const rawPageSize = readOwnPropStrict(raw, 'pageSize');
    if (rawPageSize === OWN_PROP_THREW) return PAGE_ROWS;
    return parsePositivePagingInt(rawPageSize, PAGE_ROWS, PAGE_ROWS);
  }
  return parsePositivePagingInt(raw, PAGE_ROWS, PAGE_ROWS);
}

/**
 * Reads every row of a query in pages. One PostgREST response stops at the
 * project's max-rows (1000 on Supabase) without an error, so full-table reads
 * in jobs must page. Pages advance by the rows actually returned, which also
 * works if max-rows is lowered; the query must have a deterministic order.
 *
 * Enforces a `maxPages` ceiling on non-empty pages so a server or mock that
 * ignores `.range(from, to)` cannot loop indefinitely.
 */
export async function fetchAllPages<T>(
  label: string,
  buildPage: (
    from: number,
    to: number
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  pageSize = MAX_FETCH_ALL_PAGE_SIZE,
  maxPages = DEFAULT_FETCH_ALL_MAX_PAGES
): Promise<T[]> {
  const safeLabel = sanitizeLabel(label, 'fetchAllPages', 160);
  const safePageSize = parsePositivePagingInt(
    pageSize,
    MAX_FETCH_ALL_PAGE_SIZE,
    MAX_FETCH_ALL_PAGE_SIZE
  );
  const safeMaxPages = parsePositivePagingInt(
    maxPages,
    DEFAULT_FETCH_ALL_MAX_PAGES,
    MAX_FETCH_ALL_PAGES_CEILING
  );
  if (typeof buildPage !== 'function') {
    throw new Error(`${safeLabel}: buildPage must be a function`);
  }
  const rows: T[] = [];
  let nonEmptyPages = 0;
  for (let from = 0; ;) {
    const pageRes = await awaitQueryResult(buildPage(from, from + safePageSize - 1));
    const { data, errorMessage } = readSupabasePageResponse(pageRes);
    if (errorMessage !== null) {
      throw new Error(`${safeLabel}: ${errorMessage}`);
    }
    const page = denseArrayElements<T>(data);
    if (page.length === 0) return rows;
    nonEmptyPages += 1;
    if (nonEmptyPages > safeMaxPages) {
      throw new Error(`${safeLabel}: exceeded maxPages (${safeMaxPages}) at offset ${from}`);
    }
    for (const row of page) {
      rows.push(row);
    }
    from += page.length;
  }
}

/**
 * Reads every row of a table, or of a filter on it, in pages of `pageSize`
 * (default `PAGE_ROWS = 1000`) keyed on `key` (keyset `.gt(key, last)`, not
 * `OFFSET`): each page costs the same however deep it is, concurrent writes
 * never shift boundary rows, and there is no 500-page OFFSET ceiling.
 * `columns` must include `key`.
 */
export async function fetchByKey<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  key: string,
  filter: KeysetFilter = query => query,
  pageSize: number | FetchByKeyOptions = PAGE_ROWS
): Promise<T[]> {
  const safeTable = sanitizeLabel(table, 'fetchByKey', 160);
  const rawTable = typeof table === 'string' ? table.trim() : '';
  if (!rawTable || /[\s\p{Cc}]/u.test(rawTable) || isUnsafeObjectKey(rawTable)) {
    throw new Error(`${safeTable}: table must be a non-empty table name`);
  }
  const safeKey = typeof key === 'string' ? key.trim() : '';
  if (!safeKey || /[\s\p{Cc}]/u.test(safeKey) || isUnsafeObjectKey(safeKey)) {
    throw new Error(`${safeTable}: key must be a non-empty column name`);
  }
  if (typeof columns !== 'string' || !columns.trim() || /\p{Cc}/u.test(columns)) {
    throw new Error(`${safeTable}: columns must be a non-empty string`);
  }
  if (typeof filter !== 'function') {
    throw new Error(`${safeTable}: filter must be a function`);
  }
  const fromFn = resolveObjectMethod<(tableName: string) => unknown>(supabase, 'from');
  if (!fromFn) {
    throw new Error(`${safeTable}: Supabase query builder method "from" is not available`);
  }
  const safePageSize = resolveFetchByKeyPageSize(pageSize);
  const rows: T[] = [];
  const seenCursors = new Set<string>();
  let last: string | null = null;
  for (;;) {
    const tableBuilder = fromFn(rawTable);
    const selected = callChainMethod(safeTable, tableBuilder, 'select', columns);
    const filtered = filter(
      wrapQueryBuilder(safeTable, selected) as unknown as ReturnType<
        ReturnType<RateSupabaseClient['from']>['select']
      >
    );
    const gtQuery =
      last !== null ? callChainMethod(safeTable, filtered, 'gt', safeKey, last) : filtered;
    const ordered = callChainMethod(safeTable, gtQuery, 'order', safeKey);
    const limited = callChainMethod(safeTable, ordered, 'limit', safePageSize);
    const pageRes = await awaitQueryResult(limited);
    const { data, errorMessage } = readSupabasePageResponse(pageRes);
    if (errorMessage !== null) {
      throw new Error(`${safeTable}: ${errorMessage}`);
    }
    const page = denseArrayElements<T>(data);
    if (page.length === 0) return rows;
    for (const row of page) {
      rows.push(row);
    }
    const tail = page[page.length - 1];
    const rawCursor = isPlainRecord(tail) ? ownProp(tail, safeKey) : undefined;
    const nextCursor =
      typeof rawCursor === 'string'
        ? rawCursor
        : typeof rawCursor === 'number' && Number.isFinite(rawCursor)
          ? String(rawCursor)
          : '';
    if (!nextCursor || !nextCursor.trim()) {
      throw new Error(`${safeTable}: missing key "${safeKey}" on page tail row`);
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(
        `${safeTable}: keyset cursor "${safeKey}" did not advance past "${nextCursor}"`
      );
    }
    seenCursors.add(nextCursor);
    last = nextCursor;
  }
}

/**
 * Validates and extracts `{ shopId, itemId, normalizedUrl }` from a Shopee Vietnam
 * product URL (`https://shopee.vn/...-i.<shopId>.<itemId>`, `/product/<shopId>/<itemId>`,
 * or `/opaanlp/<shopId>/<itemId>`). Rejects non-HTTP(S) schemes, credentials, control
 * characters, and non-Shopee hosts.
 */
export function parseShopeeEnqueueUrl(
  rawUrl: string,
  options?: ParseShopeeEnqueueUrlOptions
): { shopId: string; itemId: string; normalizedUrl: string } | null {
  let maxLength = MAX_SHOPEE_ENQUEUE_URL_LENGTH;
  if (options !== undefined) {
    if (!isPlainRecord(options)) {
      return null;
    }
    const rawMaxLength = readOwnPropStrict(options, 'maxLength');
    if (rawMaxLength === OWN_PROP_THREW) {
      return null;
    }
    if (rawMaxLength !== undefined) {
      if (
        typeof rawMaxLength !== 'number' ||
        !Number.isFinite(rawMaxLength) ||
        rawMaxLength < 1 ||
        rawMaxLength > MAX_SHOPEE_ENQUEUE_URL_LENGTH
      ) {
        return null;
      }
      maxLength = Math.floor(rawMaxLength);
    }
  }
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length > MAX_SHOPEE_ENQUEUE_URL_LENGTH * 2 ||
    /\p{Cc}/u.test(rawUrl)
  ) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > maxLength || /\s/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (parsed.port !== '' && parsed.port !== '443' && parsed.port !== '80') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..') ||
    (host !== 'shopee.vn' && !host.endsWith('.shopee.vn'))
  ) {
    return null;
  }
  if (/^\/(?:verify|buyer\/login|search)(?:\/|$)/i.test(parsed.pathname)) {
    return null;
  }
  const match =
    parsed.pathname.match(/(?:a-)?i\.([1-9]\d{0,19})\.([1-9]\d{0,19})(?!\d)/i) ||
    parsed.pathname.match(/\/(?:product|opaanlp)\/([1-9]\d{0,19})\/([1-9]\d{0,19})(?!\d)/i);
  if (!match || !match[1] || !match[2]) {
    return null;
  }
  return {
    shopId: match[1],
    itemId: match[2],
    normalizedUrl: parsed.toString(),
  };
}

/**
 * Validates and normalizes the target Supabase project URL for backfill/audit jobs.
 * Rejects non-HTTP(S) schemes, embedded credentials, control characters, and whitespace.
 */
export function resolveBackfillSupabaseTarget(rawUrl: string | undefined | null): {
  url: string;
  host: string;
} {
  if (typeof rawUrl !== 'string' || rawUrl.length > 4096 || /\p{Cc}/u.test(rawUrl)) {
    throw new Error('Missing or malformed SUPABASE_URL in environment.');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) {
    throw new Error('Missing or malformed SUPABASE_URL in environment.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Missing or malformed SUPABASE_URL in environment.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('SUPABASE_URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('SUPABASE_URL must not contain embedded credentials.');
  }
  const hostLower = parsed.hostname.toLowerCase();
  if (
    !hostLower ||
    hostLower.startsWith('.') ||
    hostLower.endsWith('.') ||
    hostLower.includes('..') ||
    hostLower === '0.0.0.0' ||
    hostLower === '[::]' ||
    (!hostLower.includes('.') && hostLower !== 'localhost' && hostLower !== '[::1]')
  ) {
    throw new Error('SUPABASE_URL is missing or has an invalid hostname.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('SUPABASE_URL must not contain query parameters or fragments.');
  }
  if (!parsed.origin || parsed.origin === 'null') {
    throw new Error('Missing or malformed SUPABASE_URL in environment.');
  }
  return {
    url: parsed.origin,
    host: parsed.host,
  };
}
