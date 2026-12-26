/**
 * Repairs the price roll-up of published Items (DOS/Rate#2530).
 *
 * `rate.refresh_item_stats` prices an Item from its PUBLISHED variants with a price. A master
 * published before the publish job called that function (publish-masters.ts) left its Item at
 * `min_price = 0`, `max_price = 0`, `price_variant_count = 0`. This job finds every published
 * Item whose stored price roll-up differs from the one its published variants give, and calls
 * `refresh_item_stats` for each. It reads `rate.items` and `rate.master_products` and writes
 * nothing itself: the roll-up is written by the database function, as the ingest does.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/refresh-item-rollups.ts                       (dry run: the count and the Items)
 *   pnpm exec tsx src/shopee/jobs/refresh-item-rollups.ts --apply --expect <n>  (stops before the first write unless n matches)
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('RefreshItemRollupsJob');
const PAGE_SIZE = 1000;
export const MAX_ROLLUP_PAGES = 1_000;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_CLI_ARG_LENGTH = 1024;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const objectHasOwn = Object.hasOwn;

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

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return objectHasOwn(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  return hasOwnStrict(value, '__proto__') === false;
}

function isEnvRecord(value: unknown): value is Record<string, string | undefined> {
  if (isPlainRecord(value)) {
    return true;
  }
  return typeof process !== 'undefined' && value === process.env;
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return objectHasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string') return null;
  if (!value || /\p{Cc}/u.test(value) || hasLoneSurrogate(value) || isUnsafeObjectKey(value)) {
    return null;
  }
  return value;
}

function readEnvString(env: unknown, key: string): string {
  if (!isEnvRecord(env)) return '';
  const value = ownProp(env, key);
  return typeof value === 'string' ? value : '';
}

function denseArrayElements<T = unknown>(
  value: unknown,
  maxItems = MAX_DENSE_ARRAY_ITEMS,
  failOnExceed = false,
  label?: string
): T[] {
  if (!safeIsArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    if (failOnExceed) {
      throw new Error(
        label
          ? `Failed to read ${label}: PostgREST returned unreadable array data`
          : 'PostgREST returned unreadable array data'
      );
    }
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_CATALOG_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (failOnExceed && typeof rawLength === 'number' && rawLength > safeMax) {
    throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
  }
  if (safeMax === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    if (failOnExceed) {
      throw new Error(
        label
          ? `Failed to read ${label}: PostgREST returned unreadable array data`
          : 'PostgREST returned unreadable array data'
      );
    }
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

function callClientMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`Supabase client method "${methodName}" is not available`);
  }
  return fn(...args);
}

async function awaitQueryResult(value: unknown): Promise<{ readonly raw: unknown }> {
  if (safeInstanceOfPromise(value)) {
    return { raw: await value };
  }
  if (typeof value === 'object' && value !== null) {
    try {
      Object.getPrototypeOf(value);
    } catch {
      return { raw: MALFORMED_ENVELOPE };
    }
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    if (typeof value === 'object' && value !== null) {
      try {
        if (objectHasOwn(value, 'then')) {
          const desc = Object.getOwnPropertyDescriptor(value, 'then');
          if (desc && ('get' in desc || 'set' in desc)) {
            return { raw: MALFORMED_ENVELOPE };
          }
        }
      } catch {
        return { raw: MALFORMED_ENVELOPE };
      }
    }
    return { raw: value };
  }
  const resolved = await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
  return { raw: resolved };
}

function sanitizeErrorText(value: unknown, maxUnits = 500): string {
  if (typeof value !== 'string') return '';
  return sliceUtf16WellFormed(value.replace(/\p{Cc}+/gu, ' ').trim(), maxUnits).trimEnd();
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW) return 'unknown error';
  if (typeof rawError === 'string') {
    return sanitizeErrorText(rawError) || 'unknown error';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const message = sanitizeErrorText(ownProp(rawError, 'message'));
  const rawCode = ownProp(rawError, 'code');
  const code =
    typeof rawCode === 'string'
      ? sanitizeErrorText(rawCode, 100)
      : typeof rawCode === 'number' && Number.isFinite(rawCode)
        ? String(Object.is(rawCode, -0) ? 0 : rawCode)
        : '';
  const details = sanitizeErrorText(ownProp(rawError, 'details'));
  const hint = sanitizeErrorText(ownProp(rawError, 'hint'));

  const parts = [
    message,
    code ? `code ${code}` : '',
    details ? `details: ${details}` : '',
    hint ? `hint: ${hint}` : '',
  ].filter(Boolean);
  if (parts.length > 0) {
    return sliceUtf16WellFormed(parts.join('; '), 500).trimEnd() || 'unknown error';
  }
  return 'unknown error';
}

type PostgrestStatusValidation =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validatePostgrestStatus(
  envelope: Record<string, unknown>,
  allowNoContent: boolean
): PostgrestStatusValidation {
  const hasStatus = hasOwnStrict(envelope, 'status');
  if (hasStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) {
    return { ok: true, status: undefined };
  }
  const rawStatus = readOwnPropStrict(envelope, 'status');
  if (rawStatus === undefined) {
    return { ok: true, status: undefined };
  }
  if (rawStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (typeof rawStatus !== 'number' || !Number.isInteger(rawStatus) || Object.is(rawStatus, -0)) {
    const described = Object.is(rawStatus, -0)
      ? '-0'
      : typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return { ok: false, problem: `PostgREST returned invalid HTTP status (${described})` };
  }
  if (
    rawStatus < 200 ||
    rawStatus >= 300 ||
    rawStatus === 205 ||
    (rawStatus === 204 && !allowNoContent)
  ) {
    return { ok: false, problem: `PostgREST returned HTTP status ${rawStatus}` };
  }
  return { ok: true, status: rawStatus };
}

interface ReadSupabaseResponseOptions {
  readonly expectArray: boolean;
}

function readSupabaseResponse(
  raw: unknown,
  options: ReadSupabaseResponseOptions
): {
  data: unknown;
  errorMessage: string | null;
} {
  if (!isPlainEnvelope(raw)) {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'PostgREST returned an unreadable response envelope',
    };
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return { data: null, errorMessage };
  }

  const allowNoContent = !options.expectArray;
  const statusResult = validatePostgrestStatus(raw, allowNoContent);
  if (!statusResult.ok) {
    return { data: null, errorMessage: statusResult.problem };
  }

  if (!hasData && !hasError) {
    return {
      data: null,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  const rawData = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }

  if (rawError === undefined && rawData === undefined) {
    return {
      data: null,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  if (statusResult.status === 204 && rawData !== null && rawData !== undefined) {
    return {
      data: null,
      errorMessage: 'PostgREST returned HTTP status 204 with unexpected data',
    };
  }

  if (options.expectArray) {
    if (!hasData || rawData === undefined) {
      return {
        data: null,
        errorMessage: 'PostgREST returned a response without data',
      };
    }
    if (!safeIsArray(rawData)) {
      return {
        data: null,
        errorMessage: 'PostgREST returned non-array data',
      };
    }
    let rawLength: unknown;
    try {
      rawLength = rawData.length;
    } catch {
      return {
        data: null,
        errorMessage: 'PostgREST returned unreadable array data',
      };
    }
    if (typeof rawLength !== 'number' || !Number.isSafeInteger(rawLength) || rawLength < 0) {
      return {
        data: null,
        errorMessage: 'PostgREST returned unreadable array data',
      };
    }
    return { data: rawData, errorMessage: null };
  }

  return {
    data: rawData === undefined ? null : rawData,
    errorMessage: null,
  };
}

export interface ItemRollupRepairArgs {
  apply: boolean;
  expect?: number;
}

export interface StaleItemRollup {
  id: string;
  slug: string;
  stored: { min: number; max: number; variants: number };
  expected: { min: number; max: number; variants: number };
}

export interface ItemRollupRepairResult {
  scanned: number;
  stale: StaleItemRollup[];
  refreshed: number;
}

const num = (v: unknown): number => {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 0;
    return Object.is(v, -0) ? 0 : v;
  }
  if (typeof v === 'string') {
    if (/\p{Cc}/u.test(v)) return 0;
    const cleaned = v.trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return 0;
    }
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) return 0;
    return Object.is(parsed, -0) ? 0 : parsed;
  }
  return 0;
};

export function parseItemRollupArgs(argv: readonly string[]): ItemRollupRepairArgs {
  if (!safeIsArray(argv)) {
    throw new Error('CLI arguments must be an array.');
  }
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > MAX_DENSE_ARRAY_ITEMS) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }

  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(argv);
  } catch {
    throw new Error('CLI argument could not be read.');
  }
  const indices: number[] = [];
  let isSorted = true;
  let prevIdx = -1;
  for (let i = 0; i < ownNames.length; i += 1) {
    const name = ownNames[i]!;
    if (!/^(?:0|[1-9]\d{0,9})$/.test(name)) continue;
    const idx = Number(name);
    if (!Number.isInteger(idx) || idx < 0 || idx >= rawLength) continue;
    if (idx < prevIdx) isSorted = false;
    prevIdx = idx;
    indices.push(idx);
  }
  if (indices.length !== rawLength) {
    throw new Error('CLI arguments must not contain sparse holes.');
  }
  if (!isSorted) {
    indices.sort((a, b) => a - b);
  }

  const args: string[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    let item: unknown;
    try {
      item = argv[idx];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') {
      throw new Error('CLI argument must be a string.');
    }
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item) || hasLoneSurrogate(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    args.push(item);
  }

  let apply = false;
  let expectRaw: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (arg === '--expect') {
      if (expectRaw !== undefined) throw new Error('--expect is repeated');
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error('--expect needs a value');
      expectRaw = next;
      i += 1;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw)) {
      throw new Error(`--expect must be a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    const parsed = Number(expectRaw);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`--expect must be a safe whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = parsed;
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect');
  return { apply, ...(expect !== undefined ? { expect } : {}) };
}

async function readAll<T>(
  label: string,
  page: (
    from: number,
    to: number
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const out: T[] = [];
  let totalRawRows = 0;
  for (let pageIndex = 0; ; pageIndex += 1) {
    if (pageIndex >= MAX_ROLLUP_PAGES) {
      throw new Error(
        `Failed to read ${label}: exceeded maximum pagination limit (${MAX_ROLLUP_PAGES} pages)`
      );
    }
    const from = pageIndex * PAGE_SIZE;
    const { raw: rawRes } = await awaitQueryResult(page(from, from + PAGE_SIZE - 1));
    const { data, errorMessage } = readSupabaseResponse(rawRes, { expectArray: true });
    if (errorMessage !== null) throw new Error(`Failed to read ${label}: ${errorMessage}`);
    const rows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true, label);
    totalRawRows += rows.length;
    if (totalRawRows > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of rows) {
      if (isPlainRecord(row)) {
        out.push(row as unknown as T);
      }
    }
    if (rows.length < PAGE_SIZE) return out;
  }
}

/** The published Items whose price roll-up differs from their published variants'. */
export async function findStaleItemRollups(
  supabase: RateSupabaseClient
): Promise<{ scanned: number; stale: StaleItemRollup[] }> {
  const items = await readAll<Record<string, unknown>>('items', (from, to) => {
    const q1 = callClientMethod(supabase, 'from', 'items');
    const q2 = callClientMethod(
      q1,
      'select',
      'id, slug, min_price, max_price, price_variant_count'
    );
    const q3 = callClientMethod(q2, 'eq', 'status', 'published');
    const q4 = callClientMethod(q3, 'order', 'id');
    return callClientMethod(q4, 'range', from, to) as PromiseLike<{
      data: Record<string, unknown>[] | null;
      error: { message: string } | null;
    }>;
  });
  const variants = await readAll<Record<string, unknown>>('variants', (from, to) => {
    const q1 = callClientMethod(supabase, 'from', 'master_products');
    const q2 = callClientMethod(q1, 'select', 'id, item_id, min_price, max_price');
    const q3 = callClientMethod(q2, 'eq', 'status', 'published');
    const q4 = callClientMethod(q3, 'gt', 'min_price', 0);
    const q5 = callClientMethod(q4, 'not', 'item_id', 'is', null);
    const q6 = callClientMethod(q5, 'order', 'id');
    return callClientMethod(q6, 'range', from, to) as PromiseLike<{
      data: Record<string, unknown>[] | null;
      error: { message: string } | null;
    }>;
  });
  const byItem = new Map<string, { min: number; max: number; variants: number }>();
  for (const v of variants) {
    if (!isPlainRecord(v)) continue;
    const itemId = readOwnNonEmptyId(v, 'item_id');
    if (!itemId) continue;
    const rawMin = readOwnPropStrict(v, 'min_price');
    const rawMax = readOwnPropStrict(v, 'max_price');
    if (rawMin === OWN_PROP_THREW || rawMax === OWN_PROP_THREW) continue;
    const min = num(rawMin);
    const max = num(rawMax);
    const at = byItem.get(itemId);
    if (!at) byItem.set(itemId, { min, max, variants: 1 });
    else {
      at.min = Math.min(at.min, min);
      at.max = Math.max(at.max, max);
      at.variants++;
    }
  }
  let scanned = 0;
  const stale: StaleItemRollup[] = [];
  for (const item of items) {
    if (!isPlainRecord(item)) continue;
    const id = readOwnNonEmptyId(item, 'id');
    if (!id) continue;
    const rawMin = readOwnPropStrict(item, 'min_price');
    const rawMax = readOwnPropStrict(item, 'max_price');
    const rawVariants = readOwnPropStrict(item, 'price_variant_count');
    if (rawMin === OWN_PROP_THREW || rawMax === OWN_PROP_THREW || rawVariants === OWN_PROP_THREW) {
      continue;
    }
    scanned++;
    const expected = byItem.get(id) ?? { min: 0, max: 0, variants: 0 };
    const stored = {
      min: num(rawMin),
      max: num(rawMax),
      variants: num(rawVariants),
    };
    if (
      stored.min !== expected.min ||
      stored.max !== expected.max ||
      stored.variants !== expected.variants
    ) {
      const rawSlug = readOwnString(item, 'slug');
      const slug =
        rawSlug !== null ? sliceUtf16WellFormed(rawSlug.replace(/\p{Cc}+/gu, ' '), 500) : '';
      stale.push({ id, slug, stored, expected });
    }
  }
  return { scanned, stale };
}

export async function repairItemRollupsWith(
  supabase: RateSupabaseClient,
  args: ItemRollupRepairArgs
): Promise<ItemRollupRepairResult> {
  if (!isPlainRecord(args)) {
    throw new Error('repairItemRollupsWith requires a plain args object');
  }
  const rawApply = readOwnPropStrict(args, 'apply');
  if (rawApply === OWN_PROP_THREW || typeof rawApply !== 'boolean') {
    throw new Error('repairItemRollupsWith requires args.apply to be a boolean');
  }
  const rawExpect = readOwnPropStrict(args, 'expect');
  if (rawExpect === OWN_PROP_THREW) {
    throw new Error('repairItemRollupsWith could not read args.expect');
  }
  let expectVal: number | undefined;
  if (rawExpect !== undefined) {
    if (typeof rawExpect !== 'number' || !Number.isSafeInteger(rawExpect) || rawExpect < 0) {
      throw new Error('repairItemRollupsWith requires args.expect to be a whole number');
    }
    expectVal = Object.is(rawExpect, -0) ? 0 : rawExpect;
  }

  const { scanned, stale } = await findStaleItemRollups(supabase);
  for (const item of stale) {
    logger.info(
      'rollup.stale',
      `${item.slug}: stored ${JSON.stringify(item.stored)}, variants give ${JSON.stringify(item.expected)}`,
      { itemId: item.id }
    );
  }
  const matches = expectVal === undefined ? undefined : stale.length === expectVal;
  logger.info(
    'rollup.plan',
    `Plan [mode=${rawApply ? 'APPLY' : 'DRY-RUN'}]: ${stale.length} of ${scanned} published Item(s) have a stale price roll-up${expectVal === undefined ? '' : `, expected ${expectVal}${matches ? '' : ' (MISMATCH)'}`}`,
    { stale: stale.length, scanned, expect: expectVal }
  );
  if (matches === false) {
    throw new Error(
      `--expect ${String(expectVal)} does not match the plan (${stale.length} stale Item(s)): nothing written`
    );
  }
  if (!rawApply) return { scanned, stale, refreshed: 0 };

  let refreshed = 0;
  for (const item of stale) {
    const rpcOp = callClientMethod(supabase, 'rpc', 'refresh_item_stats', { p_item_id: item.id });
    const { raw: rawRes } = await awaitQueryResult(rpcOp);
    const { errorMessage } = readSupabaseResponse(rawRes, { expectArray: false });
    if (errorMessage !== null) {
      throw new Error(
        `refresh_item_stats failed for ${item.slug}: ${errorMessage} (${refreshed} refreshed before it)`
      );
    }
    refreshed++;
    logger.info('rollup.refreshed', `${item.slug}: refresh_item_stats done`, { itemId: item.id });
  }
  return { scanned, stale, refreshed };
}

async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<RateSupabaseClient> {
  const rawUrl =
    readEnvString(env, 'SUPABASE_URL') || readEnvString(env, 'NEXT_PUBLIC_SUPABASE_URL');
  const key = (
    readEnvString(env, 'SUPABASE_SECRET_KEY') || readEnvString(env, 'SUPABASE_KEY')
  ).trim();
  if (!rawUrl.trim() || !key || /\p{Cc}/u.test(key)) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const { createClient } = await import('@supabase/supabase-js');
  return scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
}

const entryArg =
  typeof process !== 'undefined' &&
  safeIsArray(process.argv) &&
  Object.prototype.hasOwnProperty.call(process.argv, 1)
    ? process.argv[1]
    : undefined;
const isDirectExecution =
  typeof entryArg === 'string' &&
  entryArg.length > 0 &&
  import.meta.url === pathToFileURL(entryArg).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const rawArgv = safeIsArray(process.argv) ? process.argv : [];
    const args = parseItemRollupArgs(rawArgv.slice(2));
    await repairItemRollupsWith(await createRateSupabaseClientFromEnv(process.env), args);
  })().catch((err: unknown) => {
    logger.error(
      'rollup.fatal',
      `Item roll-up repair failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
