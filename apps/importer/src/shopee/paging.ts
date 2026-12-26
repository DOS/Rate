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
  readonly maxPages?: number;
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

const toWellFormedUtf16 = (value: string): string =>
  typeof (value as string & { toWellFormed?: () => string }).toWellFormed === 'function'
    ? (value as string & { toWellFormed(): string }).toWellFormed()
    : value;

function sliceUtf16WellFormed(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return toWellFormedUtf16(value);
  let end = maxUnits;
  if (end > 0) {
    const prev = value.charCodeAt(end - 1);
    const next = value.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return toWellFormedUtf16(value.slice(0, end));
}

function hasLoneSurrogate(value: string): boolean {
  return value !== toWellFormedUtf16(value);
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeInstanceOfPromise(value: unknown): value is Promise<unknown> {
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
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
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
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
  if (!safeIsArray(value)) {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_DENSE_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (safeMax === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const indices: number[] = [];
  let isSorted = true;
  let prevIdx = -1;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    if (!/^(?:0|[1-9]\d{0,9})$/.test(k)) continue;
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || idx >= 0xffffffff) continue;
    if (idx < prevIdx) isSorted = false;
    prevIdx = idx;
    indices.push(idx);
    if (isSorted && indices.length >= safeMax) break;
  }
  if (!isSorted) {
    indices.sort((a, b) => a - b);
  }
  const limit = Math.min(indices.length, safeMax);
  const out: T[] = [];
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i]!;
    try {
      out.push(value[idx] as T);
    } catch {
      // Skip elements whose index getter or Proxy trap throws.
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
    safeIsArray(obj) ||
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
  if (safeInstanceOfPromise(value)) {
    return await value;
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    if (typeof value === 'object' && value !== null) {
      try {
        Object.getPrototypeOf(value);
      } catch {
        return null;
      }
    }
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
  const cleaned = sliceUtf16WellFormed(raw.replace(/\p{Cc}+/gu, ' ').trim(), maxLen).trimEnd();
  return cleaned || fallback;
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (!rawError) return null;
  if (typeof rawError === 'string') {
    const cleaned = sliceUtf16WellFormed(rawError.replace(/\p{Cc}+/gu, ' ').trim(), 500).trimEnd();
    return cleaned || 'unknown error';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const msg = ownProp(rawError, 'message');
  if (typeof msg === 'string') {
    const cleaned = sliceUtf16WellFormed(msg.replace(/\p{Cc}+/gu, ' ').trim(), 500).trimEnd();
    return cleaned || 'unknown error';
  }
  return 'unknown error';
}

function validateSupabasePageStatus(raw: object): string | null {
  const rawStatus = readOwnPropStrict(raw, 'status');
  if (rawStatus === undefined) {
    return null;
  }
  if (rawStatus === OWN_PROP_THREW) {
    return 'PostgREST response status getter threw';
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isFinite(rawStatus) ||
    !Number.isInteger(rawStatus)
  ) {
    const statusDesc =
      typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return `PostgREST returned invalid HTTP status (${statusDesc})`;
  }
  const status = Object.is(rawStatus, -0) ? 0 : rawStatus;
  if (status === 0 || status === 204 || status < 200 || status >= 300) {
    return `PostgREST returned HTTP status ${status}`;
  }
  return null;
}

function readSupabasePageResponse(raw: unknown): {
  data: unknown[] | null;
  errorMessage: string | null;
} {
  if (typeof raw !== 'object' || raw === null || safeIsArray(raw)) {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  if (rawError === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'PostgREST response error getter threw',
    };
  }
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return { data: null, errorMessage };
  }
  const statusError = validateSupabasePageStatus(raw);
  if (statusError !== null) {
    return { data: null, errorMessage: statusError };
  }
  const rawData = readOwnPropStrict(raw, 'data');
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }
  if (!safeIsArray(rawData)) {
    const dataDesc = rawData === null ? 'null' : typeof rawData;
    return {
      data: null,
      errorMessage: `PostgREST returned non-array data (${dataDesc})`,
    };
  }
  return {
    data: rawData,
    errorMessage: null,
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

function resolveFetchByKeyOptions(raw: unknown): {
  pageSize: number;
  maxPages: number;
} {
  if (isPlainRecord(raw)) {
    const rawPageSize = readOwnPropStrict(raw, 'pageSize');
    const pageSize =
      rawPageSize === OWN_PROP_THREW
        ? PAGE_ROWS
        : parsePositivePagingInt(rawPageSize, PAGE_ROWS, PAGE_ROWS);
    const rawMaxPages = readOwnPropStrict(raw, 'maxPages');
    const maxPages =
      rawMaxPages === OWN_PROP_THREW
        ? MAX_FETCH_ALL_PAGES_CEILING
        : parsePositivePagingInt(
            rawMaxPages,
            MAX_FETCH_ALL_PAGES_CEILING,
            MAX_FETCH_ALL_PAGES_CEILING
          );
    return { pageSize, maxPages };
  }
  return {
    pageSize: parsePositivePagingInt(raw, PAGE_ROWS, PAGE_ROWS),
    maxPages: MAX_FETCH_ALL_PAGES_CEILING,
  };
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
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null; status?: number }>,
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
 * Enforces a bounded `maxPages` safety ceiling (default
 * `MAX_FETCH_ALL_PAGES_CEILING = 10_000`, clamped to `[1, MAX_FETCH_ALL_PAGES_CEILING]`).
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
  if (
    !rawTable ||
    /[\s\p{Cc}]/u.test(rawTable) ||
    hasLoneSurrogate(rawTable) ||
    isUnsafeObjectKey(rawTable)
  ) {
    throw new Error(`${safeTable}: table must be a non-empty table name`);
  }
  const safeKey = typeof key === 'string' ? key.trim() : '';
  if (
    !safeKey ||
    /[\s\p{Cc}]/u.test(safeKey) ||
    hasLoneSurrogate(safeKey) ||
    isUnsafeObjectKey(safeKey)
  ) {
    throw new Error(`${safeTable}: key must be a non-empty column name`);
  }
  if (
    typeof columns !== 'string' ||
    !columns.trim() ||
    /\p{Cc}/u.test(columns) ||
    hasLoneSurrogate(columns)
  ) {
    throw new Error(`${safeTable}: columns must be a non-empty string`);
  }
  if (typeof filter !== 'function') {
    throw new Error(`${safeTable}: filter must be a function`);
  }
  const fromFn = resolveObjectMethod<(tableName: string) => unknown>(supabase, 'from');
  if (!fromFn) {
    throw new Error(`${safeTable}: Supabase query builder method "from" is not available`);
  }
  const { pageSize: safePageSize, maxPages: safeMaxPages } = resolveFetchByKeyOptions(pageSize);
  const rows: T[] = [];
  const seenCursors = new Set<string>();
  let last: string | null = null;
  let nonEmptyPages = 0;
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
    nonEmptyPages += 1;
    if (nonEmptyPages > safeMaxPages) {
      const cleanedCursor = last !== null ? sanitizeLabel(last, '', 160) : '';
      const cursorSuffix = cleanedCursor ? ` after cursor "${cleanedCursor}"` : '';
      throw new Error(`${safeTable}: exceeded maxPages (${safeMaxPages})${cursorSuffix}`);
    }
    for (const row of page) {
      rows.push(row);
    }
    const tail = page[page.length - 1];
    const rawCursor = isPlainRecord(tail) ? ownProp(tail, safeKey) : undefined;
    const nextCursor =
      typeof rawCursor === 'string'
        ? rawCursor
        : typeof rawCursor === 'number' && Number.isFinite(rawCursor)
          ? String(Object.is(rawCursor, -0) ? 0 : rawCursor)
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
    /\p{Cc}/u.test(rawUrl) ||
    hasLoneSurrogate(rawUrl)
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
  if (
    (parsed.protocol === 'https:' && parsed.port !== '' && parsed.port !== '443') ||
    (parsed.protocol === 'http:' && parsed.port !== '' && parsed.port !== '80')
  ) {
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

function isLoopbackHost(hostLower: string): boolean {
  return hostLower === 'localhost' || hostLower === '127.0.0.1' || hostLower === '[::1]';
}

function isBlockedPrivateOrMetadataHost(hostLower: string): boolean {
  if (
    hostLower === 'metadata.google.internal' ||
    hostLower === 'metadata.goog' ||
    hostLower.endsWith('.internal') ||
    hostLower.endsWith('.local') ||
    hostLower.endsWith('.localhost')
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostLower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 0 || a === 10 || a >= 224) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 127 && !(b === 0 && c === 0 && d === 1)) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (hostLower.startsWith('[') && hostLower.endsWith(']')) {
    if (hostLower === '[::1]') return false;
    const inner = hostLower.slice(1, -1);
    if (
      inner === '::' ||
      inner.startsWith('::ffff:') ||
      /^fe[89ab][0-9a-f]:/i.test(inner) ||
      /^f[cd][0-9a-f]{2}:/i.test(inner) ||
      /^ff[0-9a-f]{2}:/i.test(inner) ||
      /^(?:0+:)+0*$/i.test(inner)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and normalizes the target Supabase project URL for backfill/audit jobs.
 * Rejects non-HTTP(S) schemes, non-HTTPS remote hosts, private/metadata SSRF hosts,
 * embedded credentials, control characters, lone surrogates, and whitespace.
 */
export function resolveBackfillSupabaseTarget(rawUrl: string | undefined | null): {
  url: string;
  host: string;
} {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length > 4096 ||
    /\p{Cc}/u.test(rawUrl) ||
    hasLoneSurrogate(rawUrl)
  ) {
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
    isBlockedPrivateOrMetadataHost(hostLower) ||
    (!hostLower.includes('.') && hostLower !== 'localhost' && hostLower !== '[::1]')
  ) {
    throw new Error('SUPABASE_URL is missing or has an invalid hostname.');
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(hostLower)) {
    throw new Error('SUPABASE_URL must use https:// for non-loopback hosts.');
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
