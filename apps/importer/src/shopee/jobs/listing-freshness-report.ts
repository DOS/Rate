/**
 * Read-only listing freshness report (DOS/Rate#2531).
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/listing-freshness-report.ts
 *
 * Reads `rate.products` with the public anon key (SUPABASE_URL + SUPABASE_ANON_KEY, or the
 * NEXT_PUBLIC_ pair the web uses) and prints, per platform, how many `in_stock` listings were
 * last crawled more than 3, 7 and 14 days ago (`OFFER_FRESHNESS_REPORT_DAYS`), plus how many
 * were never crawled. A listing older than its platform's threshold (14 days by default,
 * `OFFER_STALE_AFTER_DAYS_BY_PLATFORM`) is "stale": rate.vn leaves it out of the current
 * minimum price, merchant count and best price.
 *
 * Safety invariant: SELECTs only. There is no write path and no flag that adds one.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  OFFER_FRESHNESS_REPORT_DAYS,
  isObservationStale,
  observationAgeDays,
  parseObservedAt,
} from '@repo/shared-data/rules';
import { createImporterLogger } from '../logger.js';
import { PAGE_ROWS, resolveBackfillSupabaseTarget } from '../paging.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('ListingFreshnessReport');

const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_CLI_ARG_LENGTH = 1024;
const MAX_PLATFORM_LENGTH = 256;
const MAX_TIMESTAMP_LENGTH = 128;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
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

function readOwnRowId(obj: unknown, key: string): string | null {
  const value = readOwnPropStrict(obj, key);
  if (value === OWN_PROP_THREW) return null;
  if (typeof value === 'string') {
    if (!value.trim() || /\p{Cc}/u.test(value) || isUnsafeObjectKey(value)) {
      return null;
    }
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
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

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  obj: Record<string, unknown>,
  key: string,
  label: string
): T | undefined {
  let hasOwn = false;
  try {
    hasOwn = Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    throw new Error(`${label} could not be inspected.`);
  }
  if (!hasOwn) {
    return undefined;
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    throw new Error(`${label} could not be read.`);
  }
  if (!desc || !('value' in desc)) {
    throw new Error(`${label} must be a plain data property.`);
  }
  if (desc.value === undefined) {
    return undefined;
  }
  if (typeof desc.value !== 'function') {
    throw new Error(`${label} must be a function.`);
  }
  return desc.value as unknown as T;
}

function callClientMethod(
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

export interface FreshnessListing {
  id: string;
  platform: string | null;
  availability: string | null;
  last_crawled_at: string | null;
}

export interface PlatformFreshness {
  /** In-stock listings of the platform. */
  in_stock: number;
  /** In-stock listings with no valid `last_crawled_at`. */
  never_crawled: number;
  /** In-stock listings older than N days, keyed `older_than_<N>d`. */
  [bucket: string]: number;
}

export interface FreshnessReport {
  generated_at: string;
  buckets_days: number[];
  /** In-stock listings past their platform's threshold, which the web treats as stale. */
  stale_now: number;
  total: PlatformFreshness;
  by_platform: Record<string, PlatformFreshness>;
}

export interface ListingFreshnessReportCliRunners {
  readonly env?: Record<string, string | undefined>;
  readonly loadListings?: (supabase: RateSupabaseClient) => Promise<FreshnessListing[]>;
  readonly now?: () => number;
  readonly writeStderr?: (chunk: string) => void;
  readonly writeStdout?: (chunk: string) => void;
  readonly createClientFn?: typeof import('@supabase/supabase-js').createClient;
}

export const bucketKey = (days: number): string => {
  if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) {
    throw new Error('Bucket days must be a finite non-negative number.');
  }
  const normalized = days === 0 ? 0 : days;
  return `older_than_${normalized}d`;
};

function defineCounterProp(target: PlatformFreshness, key: string, value: number): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function incrementCounter(target: PlatformFreshness, key: string): void {
  const current = ownProp(target, key);
  const next = typeof current === 'number' && Number.isFinite(current) ? current + 1 : 1;
  defineCounterProp(target, key, next);
}

function emptyRow(days: readonly number[]): PlatformFreshness {
  const row = {} as PlatformFreshness;
  defineCounterProp(row, 'in_stock', 0);
  defineCounterProp(row, 'never_crawled', 0);
  for (const d of days) {
    defineCounterProp(row, bucketKey(d), 0);
  }
  return row;
}

function normalizePlatform(rawListing: Record<string, unknown>): string {
  const raw = readOwnPropStrict(rawListing, 'platform');
  if (typeof raw !== 'string' || raw.length > MAX_PLATFORM_LENGTH || /\p{Cc}/u.test(raw)) {
    return 'unknown';
  }
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || isUnsafeObjectKey(cleaned)) {
    return 'unknown';
  }
  return cleaned;
}

function readSafeLastCrawledAt(rawListing: Record<string, unknown>): string | null {
  const raw = readOwnPropStrict(rawListing, 'last_crawled_at');
  if (typeof raw !== 'string' || raw.length > MAX_TIMESTAMP_LENGTH || /\p{Cc}/u.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed || null;
}

/** Counts in-stock listings older than each bucket, per platform. `now` is epoch ms. */
export function buildFreshnessReport(
  listings: readonly FreshnessListing[],
  now: number,
  days: readonly number[] = OFFER_FRESHNESS_REPORT_DAYS
): FreshnessReport {
  if (typeof now !== 'number' || !Number.isFinite(now) || Math.abs(now) > MAX_EPOCH_MS) {
    throw new Error('buildFreshnessReport requires a finite valid epoch timestamp for now.');
  }
  const safeNow = now === 0 ? 0 : now;
  const safeListings = denseArrayElements<unknown>(listings, MAX_CATALOG_ARRAY_ITEMS, true);

  const safeDaysSet = new Set<number>();
  for (const rawDay of denseArrayElements<unknown>(days, MAX_DENSE_ARRAY_ITEMS)) {
    if (typeof rawDay === 'number' && Number.isFinite(rawDay) && rawDay >= 0) {
      safeDaysSet.add(rawDay === 0 ? 0 : rawDay);
    }
  }
  const safeDays = [...safeDaysSet];

  const total = emptyRow(safeDays);
  const byPlatform = new Map<string, PlatformFreshness>();
  let staleNow = 0;

  for (const rawListing of safeListings) {
    if (!isPlainRecord(rawListing)) continue;
    if (readOwnPropStrict(rawListing, 'availability') !== 'in_stock') continue;
    const platform = normalizePlatform(rawListing);
    let row = byPlatform.get(platform);
    if (!row) {
      row = emptyRow(safeDays);
      byPlatform.set(platform, row);
    }
    const rows = [total, row];
    for (const r of rows) {
      incrementCounter(r, 'in_stock');
    }
    const lastCrawledAt = readSafeLastCrawledAt(rawListing);
    const observed = lastCrawledAt !== null ? parseObservedAt(lastCrawledAt) : null;
    if (observed === null || !Number.isFinite(observed) || Math.abs(observed) > MAX_EPOCH_MS) {
      for (const r of rows) {
        incrementCounter(r, 'never_crawled');
      }
      continue;
    }
    for (const d of safeDays) {
      if (safeNow - observed > d * MS_PER_DAY) {
        const key = bucketKey(d);
        for (const r of rows) {
          incrementCounter(r, key);
        }
      }
    }
    if (isObservationStale(lastCrawledAt, platform, safeNow)) {
      staleNow += 1;
    }
  }

  const byPlatformOut: Record<string, PlatformFreshness> = {};
  const sortedPlatforms = [...byPlatform.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const platformKey of sortedPlatforms) {
    if (isUnsafeObjectKey(platformKey)) continue;
    const row = byPlatform.get(platformKey);
    if (row) {
      Object.defineProperty(byPlatformOut, platformKey, {
        value: row,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  return {
    generated_at: new Date(safeNow).toISOString(),
    buckets_days: safeDays,
    stale_now: staleNow,
    total,
    by_platform: byPlatformOut,
  };
}

/** Whole days since the oldest in-stock crawl, for the stderr summary line. */
export function oldestInStockAgeDays(
  listings: readonly FreshnessListing[],
  now: number
): number | null {
  const safeListings = denseArrayElements<unknown>(listings, MAX_CATALOG_ARRAY_ITEMS, true);
  if (typeof now !== 'number' || !Number.isFinite(now) || Math.abs(now) > MAX_EPOCH_MS) {
    return null;
  }
  const safeNow = now === 0 ? 0 : now;
  let oldest: number | null = null;
  for (const rawListing of safeListings) {
    if (!isPlainRecord(rawListing)) continue;
    if (readOwnPropStrict(rawListing, 'availability') !== 'in_stock') continue;
    const lastCrawledAt = readSafeLastCrawledAt(rawListing);
    if (lastCrawledAt === null) continue;
    const age = observationAgeDays(lastCrawledAt, safeNow);
    if (age !== null && Number.isFinite(age) && (oldest === null || age > oldest)) {
      oldest = age;
    }
  }
  return oldest;
}

export function parseFreshnessArgs(argv: readonly string[]): void {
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
  if (args.length > 0) {
    throw new Error(`Unknown CLI argument: ${JSON.stringify(args[0])}.`);
  }
}

export async function loadFreshnessListings(
  supabase: RateSupabaseClient
): Promise<FreshnessListing[]> {
  const fromFn = resolveObjectMethod<(tableName: string) => unknown>(supabase, 'from');
  if (!fromFn) {
    throw new Error('products: Supabase query builder method "from" is not available');
  }

  const out: FreshnessListing[] = [];
  const seenCursors = new Set<string>();
  let last: string | null = null;
  let totalRawRows = 0;

  for (;;) {
    const tableBuilder = fromFn('products');
    const selected = callClientMethod(
      'products',
      tableBuilder,
      'select',
      'id, platform, availability, last_crawled_at'
    );
    const filtered = callClientMethod('products', selected, 'eq', 'availability', 'in_stock');
    const gtQuery =
      last !== null ? callClientMethod('products', filtered, 'gt', 'id', last) : filtered;
    const ordered = callClientMethod('products', gtQuery, 'order', 'id');
    const limited = callClientMethod('products', ordered, 'limit', PAGE_ROWS);
    const rawRes = await awaitQueryResult(limited);
    const { data, errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null) {
      throw new Error(`products: ${errorMessage}`);
    }
    const page = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
    if (page.length === 0) {
      return out;
    }
    totalRawRows += page.length;
    if (totalRawRows > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of page) {
      if (!isPlainRecord(row)) continue;
      const id = readOwnRowId(row, 'id');
      if (!id) continue;
      out.push({
        id,
        platform: readOwnString(row, 'platform'),
        availability: readOwnString(row, 'availability'),
        last_crawled_at: readOwnString(row, 'last_crawled_at'),
      });
    }
    const tail = page[page.length - 1];
    const nextCursor = isPlainRecord(tail) ? (readOwnRowId(tail, 'id') ?? '') : '';
    if (!nextCursor || !nextCursor.trim()) {
      throw new Error('products: missing key "id" on page tail row');
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(`products: keyset cursor "id" did not advance past "${nextCursor}"`);
    }
    seenCursors.add(nextCursor);
    last = nextCursor;
  }
}

export async function runListingFreshnessReportCli(
  argv: readonly string[],
  runners: ListingFreshnessReportCliRunners = {}
): Promise<FreshnessReport> {
  if (!isPlainRecord(runners)) {
    throw new Error('CLI runners must be a plain object.');
  }
  parseFreshnessArgs(argv);

  let env: Record<string, string | undefined> =
    typeof process !== 'undefined' && process.env ? process.env : {};
  let hasOwnEnv = false;
  try {
    hasOwnEnv = Object.prototype.hasOwnProperty.call(runners, 'env');
  } catch {
    throw new Error('CLI runners.env could not be inspected.');
  }
  if (hasOwnEnv) {
    let envDesc: PropertyDescriptor | undefined;
    try {
      envDesc = Object.getOwnPropertyDescriptor(runners, 'env');
    } catch {
      throw new Error('CLI runners.env could not be read.');
    }
    if (!envDesc || !('value' in envDesc)) {
      throw new Error('CLI runners.env must be a plain data property.');
    }
    if (envDesc.value !== undefined) {
      if (!isEnvRecord(envDesc.value)) {
        throw new Error('CLI runners.env must be a plain object.');
      }
      env = envDesc.value;
    }
  }
  if (!isEnvRecord(env)) {
    throw new Error('CLI env must be a plain object.');
  }

  const rawUrl =
    readEnvString(env, 'SUPABASE_URL') || readEnvString(env, 'NEXT_PUBLIC_SUPABASE_URL');
  // The anon key on purpose: the report must see what any visitor sees, and nothing more.
  const key = (
    readEnvString(env, 'SUPABASE_ANON_KEY') || readEnvString(env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY')
  ).trim();
  if (!rawUrl.trim() || !key || /\p{Cc}/u.test(key)) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment.');
  }
  const { url, host } = resolveBackfillSupabaseTarget(rawUrl);

  const createClientFn =
    readOptionalOwnFunction<NonNullable<ListingFreshnessReportCliRunners['createClientFn']>>(
      runners,
      'createClientFn',
      'runners.createClientFn'
    ) ?? (await import('@supabase/supabase-js')).createClient;
  const loadListings =
    readOptionalOwnFunction<NonNullable<ListingFreshnessReportCliRunners['loadListings']>>(
      runners,
      'loadListings',
      'runners.loadListings'
    ) ?? loadFreshnessListings;
  const nowFn =
    readOptionalOwnFunction<NonNullable<ListingFreshnessReportCliRunners['now']>>(
      runners,
      'now',
      'runners.now'
    ) ?? Date.now;
  const writeStderr =
    readOptionalOwnFunction<NonNullable<ListingFreshnessReportCliRunners['writeStderr']>>(
      runners,
      'writeStderr',
      'runners.writeStderr'
    ) ?? ((chunk: string) => process.stderr.write(chunk));
  const writeStdout =
    readOptionalOwnFunction<NonNullable<ListingFreshnessReportCliRunners['writeStdout']>>(
      runners,
      'writeStdout',
      'runners.writeStdout'
    ) ?? ((chunk: string) => process.stdout.write(chunk));

  const rawClient = createClientFn(url, key, { auth: { persistSession: false } });
  const schemaFn = resolveObjectMethod<(schemaName: 'rate') => RateSupabaseClient>(
    rawClient,
    'schema'
  );
  if (!schemaFn) {
    throw new Error('Supabase client method "schema" is not available');
  }
  const supabase = scopeSupabaseToRate(rawClient);

  // stderr, so stdout stays one JSON document.
  writeStderr(`Target: ${host} (read-only)\n`);
  const listings = await loadListings(supabase);
  const now = nowFn();
  const report = buildFreshnessReport(listings, now);
  const oldest = oldestInStockAgeDays(listings, now);
  writeStderr(`Oldest in-stock crawl: ${oldest === null ? 'unknown' : `${oldest} days`}\n`);
  writeStdout(`${JSON.stringify(report, null, 2)}\n`);
  return report;
}

const isDirectExecution = (() => {
  if (typeof process === 'undefined' || !Array.isArray(process.argv)) return false;
  try {
    const entry = Object.prototype.hasOwnProperty.call(process.argv, 1)
      ? process.argv[1]
      : undefined;
    if (typeof entry !== 'string' || !entry) return false;
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  const rawArgv = Array.isArray(process.argv) ? process.argv : [];
  void runListingFreshnessReportCli(rawArgv.slice(2)).catch((err: unknown) => {
    logger.error(
      'freshness.fatal',
      `Listing freshness report failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
