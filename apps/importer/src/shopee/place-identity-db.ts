/**
 * Database reads for place identity (DOS/Rate#2533). Read-only: nothing here writes.
 */
import { createImporterLogger } from './logger.js';
import { findPlaceIdentityMatches, type PlaceIdentityRow } from './place-identity.js';
import type { RateSupabaseClient } from './types.js';

const logger = createImporterLogger('PlaceIdentity');
const PAGE_SIZE = 1000;
const MAX_PAGES = 10_000;
const ID_BATCH = 100;
const MAX_DENSE_ARRAY_ITEMS = 50_000;

type Row = Record<string, unknown>;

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
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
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

function ownProp(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

/** Own-property read that reports a throwing getter or Proxy trap instead of hiding it. */
function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined;
  try {
    return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function denseArrayElements(value: unknown, maxItems = MAX_DENSE_ARRAY_ITEMS): unknown[] {
  if (!safeIsArray(value)) {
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
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        out.push(value[i]);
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

function callChainMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`Supabase query builder method "${methodName}" is not available`);
  }
  return fn(...args);
}

async function awaitQueryResult(query: unknown): Promise<unknown> {
  if (query instanceof Promise) {
    return await query;
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (value: unknown) => unknown, onRejected: (reason: unknown) => unknown) => unknown
  >(query, 'then');
  if (!thenFn) {
    throw new Error('Supabase query builder method "then" is not available');
  }
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW) return 'PostgREST response error getter threw';
  if (typeof rawError === 'string') {
    const cleaned = rawError
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return cleaned || 'unknown error';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const msg = readOwnPropStrict(rawError, 'message');
  if (msg === OWN_PROP_THREW) return 'unknown error';
  let resolvedMsg = msg;
  if (resolvedMsg === undefined) {
    try {
      resolvedMsg = rawError instanceof Error ? rawError.message : undefined;
    } catch {
      resolvedMsg = undefined;
    }
  }
  if (typeof resolvedMsg === 'string') {
    const cleaned = resolvedMsg
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return cleaned || 'unknown error';
  }
  return 'unknown error';
}

function validateSupabaseReadStatus(envelope: Record<string, unknown>): string | null {
  const status = readOwnPropStrict(envelope, 'status');
  if (status === undefined) return null;
  if (status === OWN_PROP_THREW) return 'PostgREST response status getter threw';
  const isHttpStatus =
    typeof status === 'number' &&
    Number.isInteger(status) &&
    !Object.is(status, -0) &&
    (status === 0 || (status >= 100 && status <= 599));
  if (!isHttpStatus) {
    const described = Object.is(status, -0)
      ? '-0'
      : typeof status === 'number'
        ? String(status)
        : typeof status;
    return `PostgREST returned invalid HTTP status (${described})`;
  }
  if (status < 200 || status >= 300 || status === 204 || status === 205) {
    return `PostgREST returned HTTP status ${status}`;
  }
  return null;
}

function normalizeQueryResponse(rawRes: unknown): {
  data: Row[];
  rawLength: number;
  error: { message: string } | null;
} {
  if (!isPlainRecord(rawRes)) {
    return {
      data: [],
      rawLength: 0,
      error: { message: 'PostgREST returned a malformed response envelope' },
    };
  }
  const rawError = readOwnPropStrict(rawRes, 'error');
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return { data: [], rawLength: 0, error: { message: errorMessage } };
  }
  const statusProblem = validateSupabaseReadStatus(rawRes);
  if (statusProblem !== null) {
    return { data: [], rawLength: 0, error: { message: statusProblem } };
  }
  const rawData = readOwnPropStrict(rawRes, 'data');
  if (rawData === OWN_PROP_THREW) {
    return {
      data: [],
      rawLength: 0,
      error: { message: 'PostgREST response data getter threw' },
    };
  }
  if (!safeIsArray(rawData)) {
    return {
      data: [],
      rawLength: 0,
      error: { message: 'PostgREST returned non-array data' },
    };
  }
  let rawDataLen: unknown;
  try {
    rawDataLen = rawData.length;
  } catch {
    return {
      data: [],
      rawLength: 0,
      error: { message: 'PostgREST returned unreadable array data' },
    };
  }
  if (typeof rawDataLen !== 'number' || !Number.isInteger(rawDataLen) || rawDataLen < 0) {
    return {
      data: [],
      rawLength: 0,
      error: { message: 'PostgREST returned unreadable array data' },
    };
  }
  const rawElements = denseArrayElements(rawData);
  return {
    data: rawElements.filter(isPlainRecord),
    rawLength: rawElements.length,
    error: null,
  };
}

async function readAll(label: string, page: (from: number, to: number) => unknown): Promise<Row[]> {
  const out: Row[] = [];
  for (let pageIndex = 0, from = 0; pageIndex < MAX_PAGES; pageIndex += 1, from += PAGE_SIZE) {
    const rawRes = await awaitQueryResult(page(from, from + PAGE_SIZE - 1));
    const { data, rawLength, error } = normalizeQueryResponse(rawRes);
    if (error) throw new Error(`Failed to read ${label}: ${error.message}`);
    out.push(...data);
    if (rawLength < PAGE_SIZE) return out;
  }
  throw new Error(`Failed to read ${label}: exceeded maximum page limit (${MAX_PAGES})`);
}

const strProp = (row: unknown, key: string): string => {
  const value = ownProp(row, key);
  return typeof value === 'string' && !/\p{Cc}/u.test(value) ? value : '';
};

const textProp = (row: unknown, key: string): string => {
  const value = ownProp(row, key);
  return typeof value === 'string' ? value.replace(/\p{Cc}+/gu, '') : '';
};

const strOrNullProp = (row: unknown, key: string): string | null => {
  const value = ownProp(row, key);
  return typeof value === 'string' && !/\p{Cc}/u.test(value) && value !== '' ? value : null;
};

const textOrNullProp = (row: unknown, key: string): string | null => {
  const value = ownProp(row, key);
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/\p{Cc}+/gu, '');
  return cleaned !== '' ? cleaned : null;
};

/** A numeric column: PostgREST sends float8 as a number and numeric as a string. */
const numberOrNullProp = (row: unknown, key: string): number | null => {
  const value = ownProp(row, key);
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

function toIdentityRow(master: Row, detail: Row): PlaceIdentityRow {
  return {
    id: strProp(master, 'id'),
    modelKey: strProp(master, 'model_key'),
    slug: strProp(master, 'slug'),
    name: textProp(master, 'name'),
    categoryId: strProp(master, 'category_id'),
    provinceCode: strProp(detail, 'province_code'),
    address: textOrNullProp(detail, 'address'),
    geohash7: strOrNullProp(detail, 'geohash7'),
    createdAt: strProp(master, 'created_at'),
    lat: numberOrNullProp(detail, 'geo_lat'),
    lng: numberOrNullProp(detail, 'geo_lng'),
    sourceId: strOrNullProp(ownProp(detail, 'source_ids'), 'overture'),
  };
}

const MASTER_COLUMNS = 'id, model_key, slug, name, category_id, created_at';
const DETAIL_COLUMNS = 'master_id, province_code, address, geohash7, geo_lat, geo_lng, source_ids';

/** Every published place master with its place_details row (masters without details are left out). */
export async function readPublishedPlaceIdentityRows(
  supabase: RateSupabaseClient
): Promise<PlaceIdentityRow[]> {
  const masters = await readAll('place masters', (from, to) => {
    const q1 = callChainMethod(supabase, 'from', 'master_products');
    const q2 = callChainMethod(q1, 'select', MASTER_COLUMNS);
    const q3 = callChainMethod(q2, 'eq', 'status', 'published');
    const q4 = callChainMethod(q3, 'eq', 'entity_type', 'place');
    const q5 = callChainMethod(q4, 'order', 'id');
    return callChainMethod(q5, 'range', from, to);
  });
  const details = await readAll('place_details', (from, to) => {
    const q1 = callChainMethod(supabase, 'from', 'place_details');
    const q2 = callChainMethod(q1, 'select', DETAIL_COLUMNS);
    const q3 = callChainMethod(q2, 'order', 'master_id');
    return callChainMethod(q3, 'range', from, to);
  });
  const detailByMaster = new Map<string, Row>();
  for (const detail of details) {
    const masterId = strProp(detail, 'master_id');
    if (masterId !== '') detailByMaster.set(masterId, detail);
  }
  const rows: PlaceIdentityRow[] = [];
  for (const master of masters) {
    const id = strProp(master, 'id');
    if (id === '') continue;
    const detail = detailByMaster.get(id);
    if (detail) rows.push(toIdentityRow(master, detail));
  }
  return rows;
}

/**
 * After a place_details upsert: warns when another published place with the same name and
 * address (a different master) exists. Best effort: a failed lookup is logged, never thrown,
 * so it cannot fail the ingest. Returns the matching masters' slugs.
 */
export async function warnPlaceIdentityDuplicates(
  supabase: RateSupabaseClient,
  masterId: string,
  address: string | null | undefined
): Promise<string[]> {
  if (typeof masterId !== 'string' || masterId.trim() === '' || /\p{Cc}/u.test(masterId)) {
    return [];
  }
  if (typeof address !== 'string' || address.replace(/\p{Cc}+/gu, '').trim() === '') {
    return [];
  }
  try {
    const siblings = await readAll('place_details by address', (from, to) => {
      const q1 = callChainMethod(supabase, 'from', 'place_details');
      const q2 = callChainMethod(q1, 'select', DETAIL_COLUMNS);
      const q3 = callChainMethod(q2, 'eq', 'address', address);
      const q4 = callChainMethod(q3, 'order', 'master_id');
      return callChainMethod(q4, 'range', from, to);
    });
    const ids = [...new Set(siblings.map(s => strProp(s, 'master_id')).filter(id => id !== ''))];
    if (!ids.includes(masterId) || ids.length < 2) return [];
    const masters: Row[] = [];
    for (let i = 0; i < ids.length; i += ID_BATCH) {
      const batch = ids.slice(i, i + ID_BATCH);
      const q1 = callChainMethod(supabase, 'from', 'master_products');
      const q2 = callChainMethod(q1, 'select', `${MASTER_COLUMNS}, status`);
      const q3 = callChainMethod(q2, 'in', 'id', batch);
      const rawRes = await awaitQueryResult(q3);
      const { data, error } = normalizeQueryResponse(rawRes);
      if (error) throw new Error(error.message);
      masters.push(...data);
    }
    const detailByMaster = new Map<string, Row>();
    for (const detail of siblings) {
      const id = strProp(detail, 'master_id');
      if (id !== '') detailByMaster.set(id, detail);
    }
    const emptyDetail = Object.create(null) as Row;
    const rows = masters
      .filter(m => {
        const id = strProp(m, 'id');
        if (id === '') return false;
        return strProp(m, 'status') === 'published' || id === masterId;
      })
      .map(m => toIdentityRow(m, detailByMaster.get(strProp(m, 'id')) ?? emptyDetail));
    const subject = rows.find(r => r.id === masterId);
    if (!subject) return [];
    const matches = findPlaceIdentityMatches(subject, rows);
    if (matches.length > 0) {
      logger.warn(
        'place.duplicate_identity',
        `${subject.slug} has the same name and address as ${matches.map(m => m.slug).join(', ')}: plan a merge with jobs/plan-place-merges.ts`,
        { masterId, siblings: matches.map(m => m.id) }
      );
    }
    return matches.map(m => m.slug);
  } catch (err) {
    logger.warn(
      'place.duplicate_check_failed',
      `Place duplicate check skipped for master ${masterId}: ${err instanceof Error ? err.message : String(err)}`,
      { masterId }
    );
    return [];
  }
}
