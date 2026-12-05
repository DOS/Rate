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
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_CLI_ARG_LENGTH = 1024;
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

function isEnvRecord(value: unknown): value is Record<string, string | undefined> {
  if (isPlainRecord(value)) {
    return true;
  }
  return typeof process !== 'undefined' && value === process.env;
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

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string') return null;
  if (!value || /\p{Cc}/u.test(value) || isUnsafeObjectKey(value)) {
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
  failOnExceed = false
): T[] {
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
      ? Math.min(maxItems, MAX_CATALOG_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (failOnExceed && typeof rawLength === 'number' && rawLength > safeMax) {
    throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
  }
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, safeMax)
      : 0;
  const out: T[] = [];
  for (let i = 0; i < limit; i += 1) {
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

function callClientMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`Supabase client method "${methodName}" is not available`);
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

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null || rawError === false) return null;
  if (rawError === OWN_PROP_THREW) return 'unknown error';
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

function readSupabaseResponse(raw: unknown): {
  data: unknown;
  errorMessage: string | null;
} {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { data: null, errorMessage: null };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  const errorMessage = readSupabaseErrorMessage(rawError);
  const data = ownProp(raw, 'data');
  return {
    data: data === undefined ? null : data,
    errorMessage,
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
    return Number.isFinite(v) ? v : 0;
  }
  if (typeof v === 'string') {
    if (/\p{Cc}/u.test(v)) return 0;
    const cleaned = v.trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return 0;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
};

export function parseItemRollupArgs(argv: readonly string[]): ItemRollupRepairArgs {
  if (!Array.isArray(argv)) {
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

  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(argv, i)) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    let item: unknown;
    try {
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') {
      throw new Error('CLI argument must be a string.');
    }
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item)) {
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
  for (let from = 0; ; from += PAGE_SIZE) {
    const rawRes = await awaitQueryResult(page(from, from + PAGE_SIZE - 1));
    const { data, errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null) throw new Error(`Failed to read ${label}: ${errorMessage}`);
    const rows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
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
      const slug = rawSlug !== null ? rawSlug.replace(/\p{Cc}+/gu, ' ') : '';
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
    expectVal = rawExpect;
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
    const rawRes = await awaitQueryResult(rpcOp);
    const { errorMessage } = readSupabaseResponse(rawRes);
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
  Array.isArray(process.argv) &&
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
    const rawArgv = Array.isArray(process.argv) ? process.argv : [];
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
