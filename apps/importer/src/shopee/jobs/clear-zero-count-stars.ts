/**
 * Clears stars that have no reviews behind them, then refreshes the stats built from them
 * (DOS/Rate#3028, the reviewed step of DOS/Rate#2872).
 *
 * A crawled listing with `rating_star > 0` and `rating_count = 0` carries a star nobody gave. The
 * job sets `products.rating_star = 0` on exactly those listings and then recomputes the market stats
 * of their masters (`refresh_master_market_stats`) and the stats of their Items (`refresh_item_stats`).
 * It writes nothing else and deletes nothing.
 *
 * - Dry run is the default: one line per listing (id, Item slug, star, count, master, Item) and the
 *   masters and Items that would be refreshed.
 * - `--apply --expect <n>`: n is the number of listings; the job stops before any write unless it
 *   matches. Every update repeats the star and count conditions, so a listing that gained a review or
 *   a new star since the read stops the run instead of being overwritten.
 * - Before the first write the job writes a JSON snapshot (`<dir>/clear-zero-count-stars-<timestamp>.json`,
 *   default dir `purge-backup`, `--snapshot-dir` overrides) with each listing's id, star, count,
 *   master and Item, reads it back and compares it; when it cannot be written and verified nothing is
 *   changed. Rollback is `rating_star = <snapshot star>` per listing id, then the same two refreshes.
 * - A refresh that fails does not undo the star update (the snapshot allows that); the job still
 *   tries every other refresh, then exits with an error listing the ones that failed. A run that
 *   stops half way refreshes the masters and Items of the listings it already cleared, because a
 *   re-run no longer lists them. Failed refreshes are then run by hand with the ids in the error.
 * - The two refresh RPCs read prices, availability and the Item's rating roll-up, not
 *   `products.rating_star`; they are run because ingest runs them after any listing change, and
 *   they are harmless when nothing changes. The visible effect of this job is the cleared star.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/clear-zero-count-stars.ts
 *   pnpm exec tsx src/shopee/jobs/clear-zero-count-stars.ts --apply --expect <n> [--plan-hash <sha256-hex>] [--snapshot-dir <dir>]
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { assertPlanHashMatch, computePlanHash, parsePlanHash } from '../plan-hash.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('ClearZeroCountStarsJob');
// Below PostgREST's max_rows (1000), so the plan read (MAX_LISTINGS + 1 rows) is never cut silently.
const MAX_LISTINGS = 500;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CLI_ARG_LENGTH = 4096;
const DEFAULT_SNAPSHOT_DIR = 'purge-backup';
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

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return objectHasOwn(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return !objectHasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value);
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
  if (typeof value !== 'string' || /\p{Cc}/u.test(value)) return null;
  return value;
}

function readEnvString(env: unknown, key: string): string {
  if (typeof env !== 'object' || env === null) return '';
  const value = ownProp(env, key);
  return typeof value === 'string' ? value : '';
}

function snapshotPlainRow(row: Record<string, unknown>): Record<string, unknown> | null {
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(row);
  } catch {
    return null;
  }
  const copy = Object.create(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (key === '__proto__') return null;
    let value: unknown;
    try {
      value = row[key];
    } catch {
      return null;
    }
    copy[key] = value;
  }
  return copy;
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
      if (objectHasOwn(cur, methodName)) {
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
  if (!fn) throw new Error(`Supabase client method "${methodName}" is not available`);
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
  if (rawError === OWN_PROP_THREW) return 'PostgREST response error getter threw';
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
  allow204: boolean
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
    (rawStatus === 204 && !allow204)
  ) {
    return { ok: false, problem: `PostgREST returned HTTP status ${rawStatus}` };
  }
  return { ok: true, status: rawStatus };
}

interface ReadSupabaseResponseOptions {
  readonly allow204: boolean;
  readonly expectArray: boolean;
}

type SupabaseParsedResponse =
  | { readonly rows: Record<string, unknown>[]; readonly errorMessage: null }
  | { readonly rows: null; readonly errorMessage: string };

function readSupabaseResponse(
  raw: unknown,
  options: ReadSupabaseResponseOptions
): SupabaseParsedResponse {
  if (!isPlainEnvelope(raw)) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned an unreadable response envelope',
    };
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return { rows: null, errorMessage };
  }

  const statusResult = validatePostgrestStatus(raw, options.allow204);
  if (!statusResult.ok) {
    return { rows: null, errorMessage: statusResult.problem };
  }

  if (!hasData && !hasError) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  const rawData = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (rawData === OWN_PROP_THREW) {
    return {
      rows: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }

  if (rawError === undefined && rawData === undefined) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  if (statusResult.status === 204 && rawData !== null && rawData !== undefined) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned HTTP status 204 with unexpected data',
    };
  }

  if (!options.expectArray) {
    return { rows: [], errorMessage: null };
  }

  if (!hasData || rawData === undefined) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned a response without data',
    };
  }

  if (!safeIsArray(rawData)) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned non-array data',
    };
  }

  let rawLength: unknown;
  try {
    rawLength = rawData.length;
  } catch {
    return {
      rows: null,
      errorMessage: 'PostgREST returned unreadable array data',
    };
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned unreadable array data',
    };
  }
  if (rawLength > MAX_DENSE_ARRAY_ITEMS) {
    return {
      rows: null,
      errorMessage: `PostgREST returned array data exceeding maximum length (${MAX_DENSE_ARRAY_ITEMS})`,
    };
  }

  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const indexKey = String(i);
    const hasIndex = hasOwnStrict(rawData, indexKey);
    if (hasIndex === OWN_PROP_THREW) {
      return {
        rows: null,
        errorMessage: `PostgREST returned an unreadable row at index ${i}`,
      };
    }
    if (!hasIndex) {
      return {
        rows: null,
        errorMessage: `PostgREST returned a sparse array at index ${i}`,
      };
    }
    let item: unknown;
    try {
      item = rawData[i];
    } catch {
      return {
        rows: null,
        errorMessage: `PostgREST returned an unreadable row at index ${i}`,
      };
    }
    if (!isPlainRecord(item)) {
      return {
        rows: null,
        errorMessage: `PostgREST returned a malformed row at index ${i}`,
      };
    }
    const safeRow = snapshotPlainRow(item);
    if (safeRow === null) {
      return {
        rows: null,
        errorMessage: `PostgREST returned an unreadable row at index ${i}`,
      };
    }
    rows.push(safeRow);
  }

  return { rows, errorMessage: null };
}

/* -------------------------------------------------------------------------- */
/* Arguments                                                                   */
/* -------------------------------------------------------------------------- */

export interface ClearStarsArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly planHash?: string;
  readonly snapshotDir?: string;
}

export function parseClearStarsArgs(argv: readonly string[]): ClearStarsArgs {
  if (!safeIsArray(argv)) throw new Error('CLI arguments must be an array.');
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > 16) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }
  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    if (!objectHasOwn(argv, i)) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    let item: unknown;
    try {
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') throw new Error('CLI argument must be a string.');
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    args.push(item);
  }

  let apply = false;
  let expectRaw: string | undefined;
  let planHashRaw: string | undefined;
  let snapshotDir: string | undefined;
  const takeValue = (flag: string, i: number): string => {
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`${flag} needs a value`);
    return next;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (arg === '--expect') {
      if (expectRaw !== undefined) throw new Error('--expect is repeated');
      expectRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--plan-hash') {
      if (planHashRaw !== undefined) throw new Error('--plan-hash is repeated');
      planHashRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--snapshot-dir') {
      if (snapshotDir !== undefined) throw new Error('--snapshot-dir is repeated');
      snapshotDir = takeValue(arg, i);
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
  const planHash = planHashRaw === undefined ? undefined : parsePlanHash(planHashRaw);
  if (apply && expect === undefined) throw new Error('--apply needs --expect');
  if (planHash !== undefined && !apply) throw new Error('--plan-hash only goes with --apply');
  if (snapshotDir !== undefined && !apply) throw new Error('--snapshot-dir only goes with --apply');
  if (snapshotDir !== undefined && snapshotDir.trim() === '')
    throw new Error('--snapshot-dir is empty');

  return {
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(planHash !== undefined ? { planHash } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Plan                                                                        */
/* -------------------------------------------------------------------------- */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAR_PATTERN = /^\d{1,2}(\.\d{1,4})?$/;

export interface StarListing {
  readonly id: string;
  /** `rating_star` as the database returned it (numeric, so a string such as "5.00"). */
  readonly star: string;
  readonly masterId: string | null;
  readonly itemId: string | null;
  readonly itemSlug: string | null;
}

export interface StarSkip {
  readonly id: string;
  readonly reason: string;
}

export interface StarPlan {
  readonly listings: StarListing[];
  readonly skipped: StarSkip[];
  /** Distinct masters (products.cluster_id) whose market stats are refreshed, sorted. */
  readonly masterIds: string[];
  /** Distinct Items whose stats are refreshed, sorted. */
  readonly itemIds: string[];
}

function normalizeStar(value: unknown): string | null {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || !STAR_PATTERN.test(text)) return null;
  return text;
}

async function readRows(label: string, query: unknown): Promise<Record<string, unknown>[]> {
  const { raw } = await awaitQueryResult(query);
  const { rows, errorMessage } = readSupabaseResponse(raw, {
    allow204: false,
    expectArray: true,
  });
  if (errorMessage !== null) throw new Error(`Failed to read ${label}: ${errorMessage}`);
  return rows;
}

/** Reads the listings with a star and no reviews, and their Item slugs. Reads only. */
export async function planClearStars(supabase: RateSupabaseClient): Promise<StarPlan> {
  let q: unknown = callClientMethod(supabase, 'from', 'products');
  q = callClientMethod(q, 'select', 'id, origin, rating_star, rating_count, cluster_id, item_id');
  q = callClientMethod(q, 'eq', 'origin', 'crawl');
  q = callClientMethod(q, 'gt', 'rating_star', 0);
  q = callClientMethod(q, 'eq', 'rating_count', 0);
  q = callClientMethod(q, 'order', 'id', { ascending: true });
  q = callClientMethod(q, 'limit', MAX_LISTINGS + 1);
  const rows = await readRows('products', q);
  if (rows.length > MAX_LISTINGS) {
    throw new Error(
      `More than ${MAX_LISTINGS} listings match: refusing to plan, narrow it by hand`
    );
  }

  const parsed: Array<StarListing & { readonly ok: true }> = [];
  const skipped: StarSkip[] = [];
  const seenListingIds = new Set<string>();
  for (const row of rows) {
    const id = readOwnString(row, 'id');
    if (id === null || !UUID_PATTERN.test(id)) {
      skipped.push({ id: String(id), reason: 'the listing row is unreadable' });
      continue;
    }
    const normalizedId = id.toLowerCase();
    if (seenListingIds.has(normalizedId)) {
      throw new Error(`Failed to read products: PostgREST returned duplicate listing id ${id}`);
    }
    seenListingIds.add(normalizedId);
    const star = normalizeStar(ownProp(row, 'rating_star'));
    if (star === null) {
      skipped.push({ id, reason: 'rating_star is not a plain number' });
      continue;
    }
    const masterId = readOwnString(row, 'cluster_id');
    const itemId = readOwnString(row, 'item_id');
    parsed.push({
      ok: true,
      id,
      star,
      masterId: masterId !== null && UUID_PATTERN.test(masterId) ? masterId : null,
      itemId: itemId !== null && UUID_PATTERN.test(itemId) ? itemId : null,
      itemSlug: null,
    });
  }

  const itemIds = [...new Set(parsed.map(l => l.itemId).filter((v): v is string => v !== null))];
  const slugById = new Map<string, string>();
  if (itemIds.length > 0) {
    let iq: unknown = callClientMethod(supabase, 'from', 'items');
    iq = callClientMethod(iq, 'select', 'id, slug');
    iq = callClientMethod(iq, 'in', 'id', itemIds);
    for (const it of await readRows('items', iq)) {
      const id = readOwnString(it, 'id');
      const slug = readOwnString(it, 'slug');
      if (id !== null && slug !== null) slugById.set(id, slug);
    }
  }

  const listings: StarListing[] = parsed.map(l => ({
    id: l.id,
    star: l.star,
    masterId: l.masterId,
    itemId: l.itemId,
    itemSlug: l.itemId !== null ? (slugById.get(l.itemId) ?? null) : null,
  }));
  return {
    listings,
    skipped,
    masterIds: [
      ...new Set(listings.map(l => l.masterId).filter((v): v is string => v !== null)),
    ].sort(),
    itemIds: [
      ...new Set(listings.map(l => l.itemId).filter((v): v is string => v !== null)),
    ].sort(),
  };
}

export function clearStarsPlanHash(plan: StarPlan): string {
  return computePlanHash(
    'clear-zero-count-stars:apply',
    plan.listings.map(l => ({
      id: l.id,
      action: 'clear-star',
      value: { star: l.star, newStar: 0, masterId: l.masterId, itemId: l.itemId },
    }))
  );
}

/* -------------------------------------------------------------------------- */
/* Snapshot                                                                    */
/* -------------------------------------------------------------------------- */

export interface StarSnapshot {
  readonly job: 'clear-zero-count-stars';
  readonly createdAt: string;
  readonly listings: ReadonlyArray<{
    readonly id: string;
    readonly ratingStar: string;
    readonly ratingCount: 0;
    readonly masterId: string | null;
    readonly itemId: string | null;
    readonly itemSlug: string | null;
  }>;
  readonly masterIds: readonly string[];
  readonly itemIds: readonly string[];
}

export type SnapshotWriter = (snapshot: StarSnapshot) => Promise<string>;

export function buildStarSnapshot(plan: StarPlan, now: Date = new Date()): StarSnapshot {
  return {
    job: 'clear-zero-count-stars',
    createdAt: now.toISOString(),
    listings: plan.listings.map(l => ({
      id: l.id,
      ratingStar: l.star,
      ratingCount: 0,
      masterId: l.masterId,
      itemId: l.itemId,
      itemSlug: l.itemSlug,
    })),
    masterIds: plan.masterIds,
    itemIds: plan.itemIds,
  };
}

export function snapshotFileName(now: Date): string {
  return `clear-zero-count-stars-${now.toISOString().replace(/[:.]/g, '-')}.json`;
}

/**
 * Writes `<dir>/clear-zero-count-stars-<timestamp>.json` (never overwrites), then reads it back and
 * compares: a snapshot that is not on disk and intact is the same as no snapshot.
 */
export function createFileSnapshotWriter(dir: string = DEFAULT_SNAPSHOT_DIR): SnapshotWriter {
  return async snapshot => {
    const file = path.resolve(dir, snapshotFileName(new Date(snapshot.createdAt)));
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text, { flag: 'wx', encoding: 'utf8' });
    const back = await readFile(file, 'utf8');
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

/* -------------------------------------------------------------------------- */
/* Run                                                                         */
/* -------------------------------------------------------------------------- */

export interface ClearStarsResult {
  readonly plan: StarPlan;
  readonly written: number;
  readonly refreshed: number;
  readonly snapshotPath: string | null;
}

async function updateListing(supabase: unknown, l: StarListing): Promise<number> {
  let q: unknown = callClientMethod(callClientMethod(supabase, 'from', 'products'), 'update', {
    rating_star: 0,
  });
  q = callClientMethod(q, 'eq', 'id', l.id);
  q = callClientMethod(q, 'eq', 'origin', 'crawl');
  q = callClientMethod(q, 'eq', 'rating_star', l.star);
  q = callClientMethod(q, 'eq', 'rating_count', 0);
  q = callClientMethod(q, 'select', 'id');
  const { raw } = await awaitQueryResult(q);
  const { rows, errorMessage } = readSupabaseResponse(raw, {
    allow204: false,
    expectArray: true,
  });
  if (errorMessage !== null) throw new Error(errorMessage);
  for (let i = 0; i < rows.length; i += 1) {
    const returnedId = readOwnString(rows[i], 'id');
    if (returnedId === null || !UUID_PATTERN.test(returnedId)) {
      throw new Error(
        `PostgREST returned a malformed updated row at index ${i} (missing or invalid id)`
      );
    }
    if (returnedId !== l.id) {
      throw new Error(`PostgREST updated unexpected listing id ${returnedId} (expected ${l.id})`);
    }
  }
  return rows.length;
}

async function callRpc(
  supabase: unknown,
  name: string,
  params: Record<string, string>
): Promise<void> {
  const { raw } = await awaitQueryResult(callClientMethod(supabase, 'rpc', name, params));
  const { errorMessage } = readSupabaseResponse(raw, {
    allow204: true,
    expectArray: false,
  });
  if (errorMessage !== null) throw new Error(errorMessage);
}

function distinct(values: ReadonlyArray<string | null>): string[] {
  return [...new Set(values.filter((v): v is string => v !== null))].sort();
}

/** Market stats of each master first, then the stats of each Item (the order ingest uses). Never throws. */
async function refreshStats(
  supabase: unknown,
  masterIds: readonly string[],
  itemIds: readonly string[]
): Promise<{ refreshed: number; failures: string[] }> {
  const failures: string[] = [];
  let refreshed = 0;
  const run = async (name: string, param: string, id: string): Promise<void> => {
    try {
      await callRpc(supabase, name, { [param]: id });
      refreshed += 1;
    } catch (err) {
      failures.push(`${name}(${id}): ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  for (const id of masterIds) await run('refresh_master_market_stats', 'p_master_id', id);
  for (const id of itemIds) await run('refresh_item_stats', 'p_item_id', id);
  return { refreshed, failures };
}

export async function clearZeroCountStarsWith(
  supabase: RateSupabaseClient,
  args: ClearStarsArgs,
  writeSnapshot: SnapshotWriter = createFileSnapshotWriter(args.snapshotDir)
): Promise<ClearStarsResult> {
  if (!isPlainRecord(args)) throw new Error('clearZeroCountStarsWith requires a plain args object');
  if (typeof args.apply !== 'boolean') {
    throw new Error('clearZeroCountStarsWith requires args.apply');
  }
  if (typeof writeSnapshot !== 'function') {
    throw new Error('clearZeroCountStarsWith requires a snapshot writer');
  }
  const rawPlanHash = ownProp(args, 'planHash');
  const planHashArg = rawPlanHash === undefined ? undefined : parsePlanHash(rawPlanHash);

  const plan = await planClearStars(supabase);
  const planHash = clearStarsPlanHash(plan);
  for (const l of plan.listings) {
    logger.info(
      'stars.plan',
      `${l.id}: ${l.itemSlug ?? 'no item'} star ${l.star} -> 0 (count 0), master ${l.masterId ?? 'none'}, item ${l.itemId ?? 'none'}`,
      { listingId: l.id }
    );
  }
  for (const s of plan.skipped) {
    logger.error('stars.skip', `${s.id}: skipped, ${s.reason}`, { id: s.id });
  }
  const matches = args.expect === undefined ? undefined : plan.listings.length === args.expect;
  logger.info(
    'stars.summary',
    `Plan [mode=${args.apply ? 'APPLY' : 'DRY-RUN'}]: ${plan.listings.length} listing(s) lose their star, ${plan.skipped.length} skipped, ${plan.masterIds.length} master(s) and ${plan.itemIds.length} Item(s) to refresh, plan_hash=${planHash}${args.expect === undefined ? '' : `, expected ${args.expect}${matches ? '' : ' (MISMATCH)'}`}`,
    {
      listings: plan.listings.length,
      skipped: plan.skipped.length,
      masters: plan.masterIds.length,
      items: plan.itemIds.length,
      expect: args.expect,
      planHash,
    }
  );
  if (matches === false) {
    throw new Error(
      `--expect ${String(args.expect)} does not match the plan (${plan.listings.length} listing(s)): nothing written`
    );
  }
  assertPlanHashMatch(planHashArg, planHash);
  if (plan.skipped.length > 0 && args.apply) {
    throw new Error(`${plan.skipped.length} listing(s) could not be read cleanly: nothing written`);
  }
  if (!args.apply || plan.listings.length === 0) {
    return { plan, written: 0, refreshed: 0, snapshotPath: null };
  }

  const snapshotPath = await writeSnapshot(buildStarSnapshot(plan));
  logger.info('stars.snapshot', `Snapshot written: ${snapshotPath}`);

  let written = 0;
  const done: StarListing[] = [];
  for (const l of plan.listings) {
    let stop: string | null = null;
    try {
      const rows = await updateListing(supabase, l);
      if (rows !== 1) {
        stop = `Listing ${l.id} changed since the read (${rows} row(s) updated, expected 1): stopped`;
      }
    } catch (err) {
      stop = `Updating listing ${l.id} failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (stop !== null) {
      // A re-run cannot list the rows already cleared, so refresh what was written before stopping.
      const partial = await refreshStats(
        supabase,
        distinct(done.map(d => d.masterId)),
        distinct(done.map(d => d.itemId))
      );
      throw new Error(
        `${stop} (${written} written before it, snapshot ${snapshotPath}; refreshed the masters and Items of those ${written}${partial.failures.length > 0 ? `, but ${partial.failures.length} refresh(es) failed, run them by hand: ${partial.failures.join('; ')}` : ''})`
      );
    }
    written += 1;
    done.push(l);
    logger.info('stars.written', `${l.id}: star ${l.star} -> 0`, { listingId: l.id });
  }

  const { refreshed, failures } = await refreshStats(supabase, plan.masterIds, plan.itemIds);
  logger.info(
    'stars.refreshed',
    `${refreshed} of ${plan.masterIds.length + plan.itemIds.length} refresh(es) done`,
    { refreshed, failed: failures.length }
  );
  if (failures.length > 0) {
    throw new Error(
      `${written} star(s) cleared, snapshot ${snapshotPath}, but ${failures.length} refresh(es) failed; call the failed RPCs by hand (the job cannot list cleared rows again): ${failures.join('; ')}`
    );
  }
  return { plan, written, refreshed, snapshotPath };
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
  typeof process !== 'undefined' && safeIsArray(process.argv) && objectHasOwn(process.argv, 1)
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
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    const args = parseClearStarsArgs(rawArgv.slice(2));
    await clearZeroCountStarsWith(await createRateSupabaseClientFromEnv(process.env), args);
  })().catch((err: unknown) => {
    logger.error(
      'stars.fatal',
      `Clear zero-count stars failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
