/**
 * Review value score writer (DOS/Rate#1547, design #1531 section 6, D6 and D7)
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/review-values.ts [--apply] [--master <uuid>]
 *
 * Reads every crawled and community review with its flag, its lines
 * (rate.review_points), its listing and category, computes reviewValue
 * (@repo/shared-data/rules) with the review's depth on its whole text
 * (reviewDepth), and stores the values that changed through
 * rate.store_review_values. Dry-run by default: it logs how many values it
 * would store (counts only: the numbers are private, D7). `--apply` writes, as the rate_worker role: the job signs in as the
 * worker's Supabase Auth user (RATE_WORKER_EMAIL and RATE_WORKER_PASSWORD,
 * with the project's publishable key), whose access token carries that role.
 * It may read the review tables and write values only through the writer,
 * which accepts only a breakdown the shared module could produce.
 *
 * The inputs, as rate.reviews holds them today:
 *   - gated: the review does not count, as the product points job counts it
 *     (no flag, excluded, weight 0; an expert review Rate published unless the
 *     analyzer excluded it), or its depth is filler (6.1);
 *   - a photo: the review has an image; votes: upvotes and downvotes, as the
 *     review sort counts them; verified: the marketplace's purchase mark;
 *   - the writer's trust (axis D) is not stored yet, so it counts as unknown.
 *
 * Batches hold at most BATCH_ROWS rows and BATCH_BYTES bytes (the writer takes
 * 1000 rows and 2 MB). The writer locks a batch's reviews in id order; another
 * writer of rate.reviews may not, so a batch a deadlock aborts (40P01) is
 * retried. The other side of such a deadlock is usually a crawl writing
 * reviews: schedule the job away from the crawl windows. Run it from one
 * place at a time (the importer's schedule). Rows are read by keyset pages,
 * and every read is held in memory: a few hundred MB per hundred thousand
 * reviews with their text and lines.
 *
 * `stored` counts the review_values rows the writer changed; a row whose
 * only change is the public tier counts in `changed`, not in `stored`.
 *
 * After a run it checks every rated master as V5 of the verify file does
 * (scripts/ops/rate-review-value-score-verify.sql in DOS-Me): the stored
 * rating, weight sum and criteria scores against what P2's rating with the
 * P6 weight gives. rate_worker cannot call rate.master_rating_extras, so the
 * job computes it from the rows it read; a master that differs is read again
 * on its own before it is reported, since a crawl may have moved it during
 * the run. A master still stale was held by another transaction when its
 * refresh ran (P2 skips a locked master); service_role refreshes it with
 * rate.refresh_master_rating_extras. The CLI exits with code 2 when any is
 * left. The scope is the one of rate.master_rating_extras (#2118): a master
 * with an Item (item_id) is rated on the Item, that is the crawled listings
 * of every variant (products.item_id) plus the Item's own community reviews
 * (product_id NULL, item_id set); a master without one on its cluster_id.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  reviewDepth,
  completenessWeightFactor,
  reviewValue,
  type ReviewValue,
  type ReviewValuePoint,
} from '@repo/shared-data/rules';
import {
  fetchByKey,
  type KeysetFilter,
  PAGE_ROWS,
  parseStrictMasterUuid,
  resolveBackfillSupabaseTarget,
} from '../paging.js';
import { createImporterLogger } from '../logger.js';
import {
  BROKER_SIGN_OUT_OPTIONS,
  signInWithRateWorkerBroker,
  takeRateWorkerBrokerConfig,
  type RateWorkerBrokerAuthClient,
  type RateWorkerBrokerConfig,
} from '../rate-worker-broker.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';
import { reviewPointWeight, type CategoryRow, type PointMasterRow } from './product-points.js';

export { fetchByKey, PAGE_ROWS };

const logger = createImporterLogger('ReviewValuesJob');

/** IDs per `in` filter, so a request URL stays short. */
const IN_CHUNK = 150;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_EMBED_ARRAY_ITEMS = 100;
const MAX_CLI_ARG_LENGTH = 1024;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
/** Rows per writer call; the writer takes 1000. */
export const BATCH_ROWS = 500;
/** Bytes per writer call; the writer takes 2 MB. */
export const BATCH_BYTES = 1_500_000;
/** Attempts per batch when a deadlock (40P01) aborts it. */
export const DEADLOCK_ATTEMPTS = 4;
/** Stale master ids a log line lists; the result has all of them. */
const STALE_LOGGED = 50;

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

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isSafeMap(value: unknown): value is ReadonlyMap<unknown, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    Map.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function isSafePromise(value: unknown): value is Promise<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function hasOwnStrict(obj: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return OWN_PROP_THREW;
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

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    Reflect.ownKeys(value);
    return !Object.prototype.hasOwnProperty.call(value, '__proto__');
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

function readEnvelopePropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return undefined;
    }
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) {
      return OWN_PROP_THREW;
    }
    if (('set' in desc || 'get' in desc) && typeof desc.get !== 'function') {
      return OWN_PROP_WRITE_ONLY;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return OWN_PROP_THREW;
  }
}

function readOwnOrProtoProp(
  obj: unknown,
  propName: string
): { readonly found: boolean; readonly value: unknown; readonly threw: boolean } {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(propName)) {
    return { found: false, value: undefined, threw: false };
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, propName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, propName);
        if (!desc) {
          return { found: false, value: undefined, threw: true };
        }
        if ('get' in desc || 'set' in desc) {
          if (typeof desc.get !== 'function') {
            return { found: false, value: undefined, threw: true };
          }
          return { found: true, value: desc.get.call(obj), threw: false };
        }
        return { found: true, value: (obj as Record<string, unknown>)[propName], threw: false };
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return { found: false, value: undefined, threw: false };
  } catch {
    return { found: true, value: undefined, threw: true };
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

function toWellFormedUtf16(value: string): string {
  const maybe = value as string & { toWellFormed?: () => string };
  if (typeof maybe.toWellFormed === 'function') {
    return maybe.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function sliceWellFormedUtf16(value: string, maxUnits: number): string {
  const safe = toWellFormedUtf16(value);
  if (safe.length <= maxUnits) return safe;
  let end = maxUnits;
  if (end > 0) {
    const prev = safe.charCodeAt(end - 1);
    const next = safe.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return safe.slice(0, end);
}

function defineOwnDataProp(
  target: object,
  key: string | number,
  value: unknown,
  enumerable = true
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = enumerable;
  desc.writable = true;
  Object.defineProperty(target, key, desc);
}

function appendArrayElement<T>(arr: T[], value: T): void {
  defineOwnDataProp(arr, arr.length, value, true);
}

const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;

function denseArrayElements<T = unknown>(
  value: unknown,
  maxItems = MAX_DENSE_ARRAY_ITEMS,
  failOnExceed = false
): T[] {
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
      ? Math.min(maxItems, MAX_CATALOG_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (failOnExceed && typeof rawLength === 'number' && rawLength > safeMax) {
    throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
  }
  if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) || rawLength <= 0) {
    return [];
  }
  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(value);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let k = 0; k < ownNames.length; k += 1) {
    if (out.length >= safeMax) break;
    const key = ownNames[k]!;
    if (!ARRAY_INDEX_KEY_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= rawLength) continue;
    try {
      appendArrayElement(out, (value as Record<number, T>)[idx] as T);
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function toJsonSafeValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
  strict = false
): unknown {
  if (depth > 16) return null;
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  if (typeof value === 'string') {
    return toWellFormedUtf16(value);
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) {
    if (strict) throw new Error('Circular reference');
    return null;
  }
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      const items = denseArrayElements(value, MAX_CATALOG_ARRAY_ITEMS, true);
      const out: unknown[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const next = toJsonSafeValue(items[i], depth + 1, seen, strict);
        appendArrayElement(out, next === undefined ? null : next);
      }
      defineOwnDataProp(out, 'toJSON', undefined, false);
      return out;
    }
    if (!isPlainRecord(value)) {
      return null;
    }
    const out: Record<string, unknown> = {};
    defineOwnDataProp(out, 'toJSON', undefined, false);
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      if (strict) throw new Error('Object keys threw');
      return out;
    }
    for (const key of keys) {
      if (key === 'toJSON' || isUnsafeObjectKey(key)) continue;
      const prop = readOwnPropStrict(value, key);
      if (prop === OWN_PROP_THREW) {
        if (strict) throw new Error('Property getter threw');
        continue;
      }
      if (prop === undefined) continue;
      const next = toJsonSafeValue(prop, depth + 1, seen, strict);
      if (next === undefined) continue;
      defineOwnDataProp(out, key, next, true);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function validateFetchedPlainRows<T>(rawRows: unknown, table: string): T[] {
  const safeTable =
    typeof table === 'string' && table.trim()
      ? sliceWellFormedUtf16(table.replace(/\p{Cc}+/gu, ' ').trim(), 120)
      : 'table';
  if (!safeIsArray(rawRows)) {
    throw new Error(`${safeTable}: fetchByKey returned non-array rows`);
  }
  let rawLength: unknown;
  try {
    rawLength = rawRows.length;
  } catch {
    throw new Error(`${safeTable}: fetchByKey returned unreadable rows length`);
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    throw new Error(`${safeTable}: fetchByKey returned invalid rows length`);
  }
  if (rawLength > MAX_CATALOG_ARRAY_ITEMS) {
    throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
  }
  const out: T[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const present = hasOwnStrict(rawRows, String(i));
    if (present === OWN_PROP_THREW) {
      throw new Error(`${safeTable}: fetchByKey returned unreadable row at index ${i}`);
    }
    if (!present) {
      throw new Error(`${safeTable}: fetchByKey returned sparse row at index ${i}`);
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(rawRows, i);
    } catch {
      throw new Error(`${safeTable}: fetchByKey returned unreadable row at index ${i}`);
    }
    if (!desc || (('set' in desc || 'get' in desc) && typeof desc.get !== 'function')) {
      throw new Error(`${safeTable}: fetchByKey returned write-only row at index ${i}`);
    }
    let row: unknown;
    try {
      row = (rawRows as Record<number, unknown>)[i];
    } catch {
      throw new Error(`${safeTable}: fetchByKey returned throwing row at index ${i}`);
    }
    if (!isPlainEnvelope(row)) {
      throw new Error(`${safeTable}: fetchByKey returned corrupted non-plain row at index ${i}`);
    }
    appendArrayElement(out, row as unknown as T);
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

type ThenResolution =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'fn';
      readonly fn: (
        onFulfilled: (v: unknown) => void,
        onRejected: (err: unknown) => void
      ) => unknown;
    }
  | { readonly kind: 'malformed' };

function wrapResolvedRaw(raw: unknown): { readonly raw: unknown } {
  const box = Object.create(null) as { raw: unknown };
  box.raw = raw;
  return box;
}

function resolveThenHandler(value: unknown): ThenResolution {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return { kind: 'none' };
  }
  if (safeIsArray(value)) {
    return { kind: 'none' };
  }
  try {
    let cur: object | null = value;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, 'then')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'then');
        if (!desc) {
          return { kind: 'malformed' };
        }
        if ('get' in desc || 'set' in desc) {
          if (typeof desc.get !== 'function') {
            return { kind: 'malformed' };
          }
          const candidate = desc.get.call(value);
          if (typeof candidate !== 'function') {
            return { kind: 'malformed' };
          }
          return {
            kind: 'fn',
            fn: (candidate as (...args: unknown[]) => unknown).bind(value) as (
              onFulfilled: (v: unknown) => void,
              onRejected: (err: unknown) => void
            ) => unknown,
          };
        }
        if (typeof desc.value === 'function') {
          return {
            kind: 'fn',
            fn: (desc.value as (...args: unknown[]) => unknown).bind(value) as (
              onFulfilled: (v: unknown) => void,
              onRejected: (err: unknown) => void
            ) => unknown,
          };
        }
        return { kind: 'none' };
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return { kind: 'none' };
  } catch {
    return { kind: 'malformed' };
  }
}

function hasAccessorThenTrap(value: unknown): boolean {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return false;
  }
  try {
    let cur: object | null = value;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, 'then')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'then');
        if (desc && ('get' in desc || 'set' in desc)) {
          return true;
        }
        return false;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return false;
  } catch {
    return true;
  }
}

async function awaitQueryResult(value: unknown): Promise<{ readonly raw: unknown }> {
  if (isSafePromise(value)) {
    const resolved = await value;
    return wrapResolvedRaw(hasAccessorThenTrap(resolved) ? MALFORMED_ENVELOPE : resolved);
  }
  if ((typeof value === 'object' || typeof value === 'function') && value !== null) {
    try {
      Object.getPrototypeOf(value);
    } catch {
      return wrapResolvedRaw(MALFORMED_ENVELOPE);
    }
  }
  const thenRes = resolveThenHandler(value);
  if (thenRes.kind === 'malformed') {
    return wrapResolvedRaw(MALFORMED_ENVELOPE);
  }
  if (thenRes.kind === 'none') {
    return wrapResolvedRaw(value);
  }
  const resolved = await new Promise<unknown>((resolve, reject) => {
    thenRes.fn(resolve, reject);
  });
  return wrapResolvedRaw(hasAccessorThenTrap(resolved) ? MALFORMED_ENVELOPE : resolved);
}

function readSupabaseErrorDetails(rawError: unknown): {
  readonly message: string | null;
  readonly code: string | null;
  readonly cleanPlainError: boolean;
} {
  if (rawError === undefined || rawError === null) {
    return { message: null, code: null, cleanPlainError: false };
  }
  if (rawError === OWN_PROP_THREW || rawError === OWN_PROP_WRITE_ONLY) {
    return { message: 'unknown error', code: null, cleanPlainError: false };
  }
  if (typeof rawError === 'string') {
    const cleaned = sliceWellFormedUtf16(rawError.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    return { message: cleaned || 'unknown error', code: null, cleanPlainError: false };
  }
  if (typeof rawError === 'boolean') {
    return {
      message: `unexpected error value (${String(rawError)})`,
      code: null,
      cleanPlainError: false,
    };
  }
  if (typeof rawError === 'number') {
    return {
      message: `unexpected error value (${Object.is(rawError, -0) ? '-0' : String(rawError)})`,
      code: null,
      cleanPlainError: false,
    };
  }
  if (typeof rawError === 'bigint') {
    return {
      message: `unexpected error value (${String(rawError)})`,
      code: null,
      cleanPlainError: false,
    };
  }
  if (typeof rawError === 'symbol') {
    return { message: 'unexpected error value (symbol)', code: null, cleanPlainError: false };
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return { message: 'unknown error', code: null, cleanPlainError: false };
  }
  try {
    if (rawError instanceof Date || rawError instanceof Map || rawError instanceof Set) {
      return { message: 'unknown error', code: null, cleanPlainError: false };
    }
  } catch {
    return { message: 'unknown error', code: null, cleanPlainError: false };
  }

  const plainError = isPlainEnvelope(rawError);
  const rawMsg = readEnvelopePropStrict(rawError, 'message');
  const rawDetails = readEnvelopePropStrict(rawError, 'details');
  const rawCode = readEnvelopePropStrict(rawError, 'code');

  const hadPropError =
    rawMsg === OWN_PROP_THREW ||
    rawMsg === OWN_PROP_WRITE_ONLY ||
    rawDetails === OWN_PROP_THREW ||
    rawDetails === OWN_PROP_WRITE_ONLY ||
    rawCode === OWN_PROP_THREW ||
    rawCode === OWN_PROP_WRITE_ONLY;

  const code =
    typeof rawCode === 'string' &&
    !/\p{Cc}/u.test(rawCode) &&
    toWellFormedUtf16(rawCode) === rawCode
      ? rawCode.trim() || null
      : null;

  let message: string | null = null;
  if (typeof rawMsg === 'string') {
    const cleaned = sliceWellFormedUtf16(rawMsg.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    if (cleaned) message = cleaned;
  }
  if (message === null && typeof rawDetails === 'string') {
    const cleaned = sliceWellFormedUtf16(rawDetails.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    if (cleaned) message = cleaned;
  }
  if (message === null && typeof rawCode === 'string') {
    const cleaned = sliceWellFormedUtf16(rawCode.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    if (cleaned) message = cleaned;
  }

  return {
    message: message ?? 'unknown error',
    code,
    cleanPlainError: plainError && !hadPropError,
  };
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  return readSupabaseErrorDetails(rawError).message;
}

type PostgrestStatusValidation =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validatePostgrestStatus(
  envelope: Record<string, unknown>,
  options: { readonly allowNoContent: boolean }
): PostgrestStatusValidation {
  const hasStatus = hasOwnStrict(envelope, 'status');
  if (hasStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) {
    return { ok: true, status: undefined };
  }
  const rawStatus = readEnvelopePropStrict(envelope, 'status');
  if (rawStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    return { ok: false, problem: 'PostgREST response status is a write-only accessor' };
  }
  if (rawStatus === undefined) {
    return { ok: true, status: undefined };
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
  const allowed =
    rawStatus === 200 || rawStatus === 206 || (options.allowNoContent && rawStatus === 204);
  if (!allowed) {
    return { ok: false, problem: `PostgREST returned HTTP status ${rawStatus}` };
  }
  return { ok: true, status: rawStatus };
}

function readSupabaseRpcResponse(
  raw: unknown,
  options: { readonly allowNoContent: boolean } = { allowNoContent: false }
): {
  readonly data: number | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly retryableDeadlock: boolean;
} {
  if (!isPlainEnvelope(raw)) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
      retryableDeadlock: false,
    };
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST returned an unreadable response envelope',
      retryableDeadlock: false,
    };
  }
  const rawError = hasError ? readEnvelopePropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_THREW) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST response error getter threw',
      retryableDeadlock: false,
    };
  }
  if (rawError === OWN_PROP_WRITE_ONLY) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST response error is a write-only accessor',
      retryableDeadlock: false,
    };
  }

  const errorDetails = readSupabaseErrorDetails(rawError);
  if (errorDetails.message !== null) {
    const hasStatus = hasOwnStrict(raw, 'status');
    const rawStatus =
      hasStatus === OWN_PROP_THREW
        ? OWN_PROP_THREW
        : hasStatus
          ? readEnvelopePropStrict(raw, 'status')
          : undefined;
    const rawData = hasData ? readEnvelopePropStrict(raw, 'data') : undefined;

    const statusMalformed =
      rawStatus === OWN_PROP_THREW ||
      rawStatus === OWN_PROP_WRITE_ONLY ||
      (rawStatus !== undefined &&
        (typeof rawStatus !== 'number' ||
          !Number.isInteger(rawStatus) ||
          Object.is(rawStatus, -0)));
    const statusIs2xx =
      !statusMalformed && typeof rawStatus === 'number' && rawStatus >= 200 && rawStatus < 300;
    const statusValidForError =
      !statusMalformed &&
      (rawStatus === undefined ||
        (typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600));
    const dataValidForError = rawData === undefined || rawData === null;

    const retryableDeadlock =
      errorDetails.code === '40P01' &&
      errorDetails.cleanPlainError &&
      statusValidForError &&
      dataValidForError;

    const finalMessage = statusIs2xx
      ? `PostgREST returned contradictory HTTP ${rawStatus as number} with error: ${errorDetails.message}`
      : !dataValidForError
        ? `PostgREST returned contradictory data with error: ${errorDetails.message}`
        : !statusValidForError
          ? `PostgREST returned invalid error HTTP status with error: ${errorDetails.message}`
          : errorDetails.message;

    return {
      data: null,
      errorCode: errorDetails.code,
      errorMessage: finalMessage,
      retryableDeadlock,
    };
  }

  const statusResult = validatePostgrestStatus(raw, options);
  if (!statusResult.ok) {
    return {
      data: null,
      errorCode: null,
      errorMessage: statusResult.problem,
      retryableDeadlock: false,
    };
  }

  if (!hasData) {
    return {
      data: null,
      errorCode: null,
      errorMessage:
        !hasError || rawError === undefined
          ? 'PostgREST returned an empty response envelope'
          : 'PostgREST RPC returned missing data',
      retryableDeadlock: false,
    };
  }

  const rawData = readEnvelopePropStrict(raw, 'data');
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST response data getter threw',
      retryableDeadlock: false,
    };
  }
  if (rawData === OWN_PROP_WRITE_ONLY) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST response data is a write-only accessor',
      retryableDeadlock: false,
    };
  }
  if (
    typeof rawData !== 'number' ||
    !Number.isSafeInteger(rawData) ||
    rawData < 0 ||
    Object.is(rawData, -0)
  ) {
    const described = Object.is(rawData, -0)
      ? '-0'
      : typeof rawData === 'number'
        ? String(rawData)
        : rawData === null
          ? 'null'
          : safeIsArray(rawData)
            ? 'array'
            : typeof rawData;
    return {
      data: null,
      errorCode: null,
      errorMessage: `PostgREST RPC returned invalid stored count (${described})`,
      retryableDeadlock: false,
    };
  }

  return {
    data: rawData,
    errorCode: null,
    errorMessage: null,
    retryableDeadlock: false,
  };
}

export interface VerifiedWorkerAuth {
  readonly session: Record<string, unknown>;
  readonly user: Record<string, unknown>;
  readonly role: string;
}

export interface RateWorkerAuthClient {
  readonly auth: {
    signInWithPassword(credentials: { email: string; password: string }): unknown;
    /** Needed only for a broker sign-in. */
    verifyOtp?(params: { token_hash: string; type: 'magiclink' }): unknown;
    signOut(options?: { scope: 'local' }): unknown;
  };
}

/**
 * Validates the `client.auth.signInWithPassword(...)` response envelope as a plain
 * record before dereferencing `session` / `access_token` / `user` / `role`, failing
 * closed on malformed envelopes, throwing getters, write-only accessors, prototype
 * pollution, bad status, missing or empty `access_token`, or non-worker roles.
 */
export function validateWorkerAuthResponse(raw: unknown): VerifiedWorkerAuth {
  if (!isPlainEnvelope(raw)) {
    throw new Error('Sign-in as the rate_worker user failed: malformed auth response envelope');
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable auth response envelope');
  }
  const rawError = hasError ? readEnvelopePropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: auth response error getter threw');
  }
  if (rawError === OWN_PROP_WRITE_ONLY) {
    throw new Error(
      'Sign-in as the rate_worker user failed: auth response error is a write-only accessor'
    );
  }
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    throw new Error(`Sign-in as the rate_worker user failed: ${errorMessage}`);
  }
  const statusResult = validatePostgrestStatus(raw, { allowNoContent: false });
  if (!statusResult.ok) {
    throw new Error(`Sign-in as the rate_worker user failed: ${statusResult.problem}`);
  }
  if (!hasData) {
    throw new Error('Sign-in as the rate_worker user failed: missing auth data');
  }
  const authData = readEnvelopePropStrict(raw, 'data');
  if (authData === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: auth response data getter threw');
  }
  if (authData === OWN_PROP_WRITE_ONLY) {
    throw new Error(
      'Sign-in as the rate_worker user failed: auth response data is a write-only accessor'
    );
  }
  if (!isPlainEnvelope(authData)) {
    throw new Error('Sign-in as the rate_worker user failed: malformed auth data');
  }
  const hasSession = hasOwnStrict(authData, 'session');
  if (hasSession === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable auth session');
  }
  const rawSession = hasSession ? readEnvelopePropStrict(authData, 'session') : undefined;
  if (rawSession === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: auth session getter threw');
  }
  if (rawSession === OWN_PROP_WRITE_ONLY) {
    throw new Error(
      'Sign-in as the rate_worker user failed: auth session is a write-only accessor'
    );
  }
  if (!isPlainEnvelope(rawSession)) {
    throw new Error('Sign-in as the rate_worker user failed: no session');
  }
  const hasAccessToken = hasOwnStrict(rawSession, 'access_token');
  if (hasAccessToken === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable session access_token');
  }
  if (!hasAccessToken) {
    throw new Error('Sign-in as the rate_worker user failed: missing session access_token');
  }
  const rawAccessToken = readEnvelopePropStrict(rawSession, 'access_token');
  if (rawAccessToken === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: session access_token getter threw');
  }
  if (rawAccessToken === OWN_PROP_WRITE_ONLY) {
    throw new Error(
      'Sign-in as the rate_worker user failed: session access_token is a write-only accessor'
    );
  }
  if (
    typeof rawAccessToken !== 'string' ||
    rawAccessToken.trim().length === 0 ||
    /[\s\p{Cc}]/u.test(rawAccessToken) ||
    toWellFormedUtf16(rawAccessToken) !== rawAccessToken
  ) {
    throw new Error('Sign-in as the rate_worker user failed: invalid session access_token');
  }
  const hasUser = hasOwnStrict(authData, 'user');
  if (hasUser === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable auth user');
  }
  const rawUser = hasUser ? readEnvelopePropStrict(authData, 'user') : undefined;
  if (rawUser === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: auth user getter threw');
  }
  if (rawUser === OWN_PROP_WRITE_ONLY) {
    throw new Error('Sign-in as the rate_worker user failed: auth user is a write-only accessor');
  }
  if (!isPlainEnvelope(rawUser)) {
    throw new Error('Sign-in as the rate_worker user failed: missing or malformed auth user');
  }
  const hasRole = hasOwnStrict(rawUser, 'role');
  if (hasRole === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable user role');
  }
  const rawRole = hasRole ? readEnvelopePropStrict(rawUser, 'role') : undefined;
  if (rawRole === OWN_PROP_THREW) {
    throw new Error('Sign-in as the rate_worker user failed: user role getter threw');
  }
  if (rawRole === OWN_PROP_WRITE_ONLY) {
    throw new Error('Sign-in as the rate_worker user failed: user role is a write-only accessor');
  }
  if (
    typeof rawRole !== 'string' ||
    /\p{Cc}/u.test(rawRole) ||
    toWellFormedUtf16(rawRole) !== rawRole
  ) {
    const displayRole =
      typeof rawRole === 'string'
        ? sliceWellFormedUtf16(rawRole.replace(/\p{Cc}+/gu, ' ').trim(), 64)
        : '';
    throw new Error(
      `The signed-in user has role '${displayRole}', not rate_worker; refusing to run.`
    );
  }
  const role = rawRole.trim();
  if (role !== 'rate_worker') {
    throw new Error(
      `The signed-in user has role '${sliceWellFormedUtf16(role, 64)}', not rate_worker; refusing to run.`
    );
  }
  return { session: rawSession, user: rawUser, role };
}

export type RateWorkerCredentials =
  | { readonly email: string; readonly password: string }
  | { readonly broker: RateWorkerBrokerConfig };

function readPasswordCredentials(credentials: unknown): { email: string; password: string } {
  const rawEmail = readEnvelopePropStrict(credentials, 'email');
  const rawPassword = readEnvelopePropStrict(credentials, 'password');
  if (
    rawEmail === OWN_PROP_THREW ||
    rawEmail === OWN_PROP_WRITE_ONLY ||
    rawPassword === OWN_PROP_THREW ||
    rawPassword === OWN_PROP_WRITE_ONLY
  ) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable credentials');
  }
  const email = typeof rawEmail === 'string' ? rawEmail.trim() : '';
  const password = typeof rawPassword === 'string' ? rawPassword : '';
  if (!email || !password) {
    throw new Error('Sign-in as the rate_worker user failed: missing credentials');
  }
  return { email, password };
}

/**
 * Signs in as the `rate_worker` user (password, or the session broker), validates
 * the auth response envelope, runs the job callback, and always performs best-effort `signOut` cleanup in `finally`
 * without masking the primary job or validation error.
 */
export async function withRateWorkerSession<T>(
  client: RateWorkerAuthClient,
  credentials: RateWorkerCredentials,
  run: (auth: VerifiedWorkerAuth) => Promise<T> | T
): Promise<T> {
  if (typeof run !== 'function') {
    throw new Error('withRateWorkerSession requires a callback function.');
  }
  if (!isPlainRecord(credentials)) {
    throw new Error('Sign-in as the rate_worker user failed: missing credentials');
  }
  const broker = Object.hasOwn(credentials, 'broker')
    ? (credentials as { broker: RateWorkerBrokerConfig }).broker
    : null;
  const passwordCredentials = broker ? null : readPasswordCredentials(credentials);

  const authProp = readOwnOrProtoProp(client, 'auth');
  if (
    authProp.threw ||
    !authProp.found ||
    typeof authProp.value !== 'object' ||
    authProp.value === null
  ) {
    throw new Error('Supabase client auth module is not available');
  }
  const authClient = authProp.value;
  const signInFn = resolveObjectMethod<(creds: { email: string; password: string }) => unknown>(
    authClient,
    'signInWithPassword'
  );
  if (!signInFn) {
    throw new Error('Supabase client method "signInWithPassword" is not available');
  }
  const signOutFn = resolveObjectMethod<(options?: { scope: 'local' }) => unknown>(
    authClient,
    'signOut'
  );
  if (!signOutFn) {
    throw new Error('Supabase client method "signOut" is not available');
  }

  const { raw: authRes } = await awaitQueryResult(
    passwordCredentials
      ? signInFn(passwordCredentials)
      : signInWithRateWorkerBroker(client as RateWorkerBrokerAuthClient, broker!)
  );
  try {
    const verified = validateWorkerAuthResponse(authRes);
    return await run(verified);
  } finally {
    // One run, one session: do not leave its refresh token behind.
    try {
      await awaitQueryResult(signOutFn(broker ? BROKER_SIGN_OUT_OPTIONS : undefined));
    } catch {
      // Ignore signOut cleanup errors so the primary job or validation error is never masked.
    }
  }
}

function parseFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw === 'string') {
    if (/\p{Cc}/u.test(raw)) return null;
    const cleaned = raw.trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return null;
    }
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) return null;
    return parsed === 0 ? 0 : parsed;
  }
  return null;
}

function parseFiniteNonNegativeNumber(raw: unknown): number {
  const n = parseFiniteNumber(raw);
  if (n === null || n <= 0) return 0;
  return Math.min(n, Number.MAX_SAFE_INTEGER);
}

type FlagRow = {
  include_in_rating: boolean | null;
  verdict: string | null;
  flag_category: string | null;
};

export interface ValueReviewRow {
  id: string;
  /** NULL for an item-direct community review (it has item_id instead). */
  product_id: string | null;
  item_id?: string | null;
  origin: string | null;
  reviewer_type: string | null;
  helpfulness_weight: number | string | null;
  rating_star: number | null;
  rating_exact: number | string | null;
  comment: string | null;
  verdict: string | null;
  criteria_ratings: unknown;
  criteria_version?: number | null;
  images: string[] | null;
  is_verified_buyer: boolean | null;
  upvotes: number | null;
  downvotes: number | null;
  value_tier: string | null;
  edited_at?: string | null;
  review_flags: FlagRow | FlagRow[] | null;
}

export interface ValuePointRow {
  id?: string;
  review_id: string;
  kind: string;
  criterion_key: string | null;
  body: string;
  method: string;
}

export interface ValueListingRow {
  id: string;
  cluster_id: string | null;
  origin: string | null;
  /** The Item of the listing (products.item_id), NULL before M1+M2 or when unmatched. */
  item_id?: string | null;
}

export interface StoredValueRow {
  review_id: string;
  value_score: number | string;
  value_breakdown: unknown;
}

export interface MasterRatingRow {
  id: string;
  rating_score: number | string | null;
  rating_weight_sum: number | string | null;
  criteria_scores: unknown;
  /** The master's Item (master_products.item_id), NULL when it has none. */
  item_id?: string | null;
}

/** A master as the category lookup and the V5 scope read it. */
interface MasterScopeRow extends PointMasterRow {
  item_id?: string | null;
}

/** One row of rate.store_review_values. */
export interface ReviewValueWrite {
  id: string;
  score: number;
  breakdown: ReviewValue;
  edited_at?: string | null;
}

const REVIEW_COLUMNS =
  'id, product_id, origin, reviewer_type, helpfulness_weight, rating_star, rating_exact, ' +
  'comment, verdict, criteria_ratings, criteria_version, images, is_verified_buyer, upvotes, downvotes, ' +
  'value_tier, edited_at, item_id, review_flags(include_in_rating, verdict, flag_category)';

/** Reviews the job scores: crawled or community, never seed or test data. */
const SCORED_REVIEW_ORIGIN_LIST = ['crawl', 'community'];
const SCORED_REVIEW_ORIGINS: ReadonlySet<string> = new Set(SCORED_REVIEW_ORIGIN_LIST);

function flagOf(review: Record<string, unknown>): Record<string, unknown> | null {
  const rawFlags = ownProp(review, 'review_flags');
  if (safeIsArray(rawFlags)) {
    for (const item of denseArrayElements(rawFlags, MAX_EMBED_ARRAY_ITEMS)) {
      if (isPlainRecord(item)) {
        return item;
      }
    }
    return null;
  }
  return isPlainRecord(rawFlags) ? rawFlags : null;
}

function sanitizeCriteriaRatings(raw: unknown): Record<string, number> | null {
  if (!isPlainRecord(raw)) return null;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return null;
  }
  const out: Record<string, number> = {};
  for (const key of keys) {
    if (isUnsafeObjectKey(key)) continue;
    const val = ownProp(raw, key);
    if (typeof val === 'number' && Number.isFinite(val)) {
      defineOwnDataProp(out, key, val === 0 ? 0 : val, true);
    }
  }
  return out;
}

/** The shared module's input for one review. */
export function reviewValueInput(
  review: ValueReviewRow,
  lines: readonly ValuePointRow[],
  categorySlug: string | null
): Parameters<typeof reviewValue>[0] {
  const safeReview: Record<string, unknown> = isPlainRecord(review) ? review : {};
  const flag = flagOf(safeReview);
  const points: ReviewValuePoint[] = [];
  for (const l of denseArrayElements(lines, MAX_DENSE_ARRAY_ITEMS)) {
    if (!isPlainRecord(l)) continue;
    const kind = ownProp(l, 'kind');
    if (kind !== 'pro' && kind !== 'con') continue;
    const body = ownProp(l, 'body');
    if (typeof body !== 'string') continue;
    const rawCriterion = ownProp(l, 'criterion_key');
    const criterionKey =
      typeof rawCriterion === 'string' &&
      !/\p{Cc}/u.test(rawCriterion) &&
      !isUnsafeObjectKey(rawCriterion)
        ? rawCriterion
        : null;
    const rawMethod = ownProp(l, 'method');
    appendArrayElement(points, {
      kind,
      criterionKey,
      body: toWellFormedUtf16(body),
      method: rawMethod === 'ai' ? 'ai' : 'writer',
    });
  }
  const rawComment = readOwnString(safeReview, 'comment');
  const comment = rawComment !== null ? toWellFormedUtf16(rawComment) : null;
  const rawVerdict = readOwnString(safeReview, 'verdict');
  const verdict = rawVerdict !== null ? toWellFormedUtf16(rawVerdict) : null;
  const reviewerType = readOwnString(safeReview, 'reviewer_type');
  const flagCategory = flag !== null ? readOwnString(flag, 'flag_category') : null;
  const depth = reviewDepth({
    comment,
    verdict,
    points,
    reviewerType,
    flagCategory,
  });
  const origin = readOwnString(safeReview, 'origin');
  const reviewId = readOwnNonEmptyId(safeReview, 'id') ?? '';
  const productId = readOwnNonEmptyId(safeReview, 'product_id') ?? '';
  const helpfulnessWeight = ownProp(safeReview, 'helpfulness_weight');
  const weight = reviewPointWeight({
    id: reviewId,
    product_id: productId,
    origin,
    reviewer_type: reviewerType,
    helpfulness_weight: helpfulnessWeight as number | string | null,
    created_at: null,
    platform_created_at: null,
    review_flags: flag
      ? {
          include_in_rating:
            typeof ownProp(flag, 'include_in_rating') === 'boolean'
              ? (ownProp(flag, 'include_in_rating') as boolean)
              : null,
          verdict: readOwnString(flag, 'verdict'),
        }
      : null,
  });
  const rawCriteriaVersion = ownProp(safeReview, 'criteria_version');
  const criteriaVersion =
    typeof rawCriteriaVersion === 'number' && Number.isSafeInteger(rawCriteriaVersion)
      ? rawCriteriaVersion
      : null;
  const hasRealPhoto = denseArrayElements(
    ownProp(safeReview, 'images'),
    MAX_EMBED_ARRAY_ITEMS
  ).some(img => typeof img === 'string' && img.length > 0);
  const safeCategorySlug =
    typeof categorySlug === 'string' && !/\p{Cc}/u.test(categorySlug) ? categorySlug : null;
  return {
    categorySlug: safeCategorySlug,
    criteriaVersion,
    gated: weight === 0 || depth === 'filler',
    depth,
    criteriaRatings: sanitizeCriteriaRatings(ownProp(safeReview, 'criteria_ratings')),
    verdict,
    points,
    hasRealPhoto,
    // A marketplace's mark only: is_verified_buyer defaults to true, and community
    // reviews written before 20261018100000 took that default without a purchase.
    verifiedPurchase: origin === 'crawl' && ownProp(safeReview, 'is_verified_buyer') === true,
    helpfulVotes: parseFiniteNonNegativeNumber(ownProp(safeReview, 'upvotes')),
    unhelpfulVotes: parseFiniteNonNegativeNumber(ownProp(safeReview, 'downvotes')),
    authorTrust: null,
  };
}

/** The category slug of each listing's master, or null. */
function categoryByListing(input: {
  listings: readonly ValueListingRow[];
  masters: readonly PointMasterRow[];
  categories: readonly CategoryRow[];
}): Map<string, string | null> {
  const slugByCategory = new Map<string, string>();
  for (const c of denseArrayElements(ownProp(input, 'categories'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(c)) continue;
    const id = readOwnNonEmptyId(c, 'id');
    const slug = readOwnString(c, 'slug');
    if (!id || slug === null) continue;
    slugByCategory.set(id, slug);
  }
  const slugByMaster = new Map<string, string | null>();
  for (const m of denseArrayElements(ownProp(input, 'masters'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(m)) continue;
    const id = readOwnNonEmptyId(m, 'id');
    if (!id) continue;
    const categoryId = readOwnNonEmptyId(m, 'category_id');
    slugByMaster.set(id, categoryId ? (slugByCategory.get(categoryId) ?? null) : null);
  }
  const out = new Map<string, string | null>();
  for (const l of denseArrayElements(ownProp(input, 'listings'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(l)) continue;
    const id = readOwnNonEmptyId(l, 'id');
    if (!id) continue;
    const clusterId = readOwnNonEmptyId(l, 'cluster_id');
    out.set(id, clusterId ? (slugByMaster.get(clusterId) ?? null) : null);
  }
  return out;
}

/** The value of every review, by review id. */
export function buildReviewValues(input: {
  reviews: readonly ValueReviewRow[];
  points: readonly ValuePointRow[];
  listings: readonly ValueListingRow[];
  masters: readonly PointMasterRow[];
  categories: readonly CategoryRow[];
}): Map<string, ReviewValue> {
  if (!isPlainRecord(input)) {
    return new Map();
  }
  const linesByReview = new Map<string, ValuePointRow[]>();
  for (const line of denseArrayElements(ownProp(input, 'points'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(line)) continue;
    const reviewId = readOwnNonEmptyId(line, 'review_id');
    if (!reviewId) continue;
    const lines = linesByReview.get(reviewId) ?? [];
    appendArrayElement(lines, line as unknown as ValuePointRow);
    linesByReview.set(reviewId, lines);
  }
  const slugOf = categoryByListing(input);
  const out = new Map<string, ReviewValue>();
  for (const review of denseArrayElements(
    ownProp(input, 'reviews'),
    MAX_CATALOG_ARRAY_ITEMS,
    true
  )) {
    if (!isPlainRecord(review)) continue;
    const id = readOwnNonEmptyId(review, 'id');
    if (!id) continue;
    const origin = ownProp(review, 'origin');
    if (typeof origin !== 'string' || !SCORED_REVIEW_ORIGINS.has(origin)) continue;
    const productId = readOwnNonEmptyId(review, 'product_id');
    out.set(
      id,
      reviewValue(
        reviewValueInput(
          review as unknown as ValueReviewRow,
          linesByReview.get(id) ?? [],
          (productId ? slugOf.get(productId) : null) ?? null
        )
      )
    );
  }
  return out;
}

/** JSON with sorted keys, so a stored jsonb and a computed object compare. */
export function canonical(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): string {
  if (depth > 16) return '"[DepthLimit]"';
  if (
    value === null ||
    value === undefined ||
    typeof value === 'symbol' ||
    typeof value === 'function'
  ) {
    return 'null';
  }
  if (typeof value === 'bigint') {
    return JSON.stringify(value.toString());
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(value === 0 ? 0 : value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(toWellFormedUtf16(value));
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      let rawLength = 0;
      try {
        rawLength = value.length;
      } catch {
        return '[]';
      }
      const limit =
        typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
          ? Math.min(rawLength, MAX_DENSE_ARRAY_ITEMS)
          : 0;
      if (limit === 0) return '[]';
      let ownNames: string[];
      try {
        ownNames = Object.getOwnPropertyNames(value);
      } catch {
        return '[]';
      }
      const byIndex = new Map<number, string>();
      for (let k = 0; k < ownNames.length; k += 1) {
        const key = ownNames[k]!;
        if (!ARRAY_INDEX_KEY_RE.test(key)) continue;
        const idx = Number(key);
        if (!Number.isSafeInteger(idx) || idx < 0 || idx >= limit) continue;
        try {
          byIndex.set(idx, canonical((value as Record<number, unknown>)[idx], depth + 1, seen));
        } catch {
          byIndex.set(idx, 'null');
        }
      }
      const items: string[] = [];
      for (let i = 0; i < limit; i += 1) {
        appendArrayElement(items, byIndex.get(i) ?? 'null');
      }
      return `[${items.join(',')}]`;
    }
    if (!isPlainRecord(value)) {
      return '{}';
    }
    let rawKeys: string[];
    try {
      rawKeys = Object.keys(value);
    } catch {
      return '{}';
    }
    const keys = rawKeys
      .filter(k => !isUnsafeObjectKey(k))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const k of keys) {
      const propVal = readOwnPropStrict(value, k);
      if (propVal === OWN_PROP_THREW) continue;
      appendArrayElement(parts, `${JSON.stringify(k)}:${canonical(propVal, depth + 1, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * The rows to store: reviews whose stored number, breakdown or public tier
 * differs from the computed value. They are ordered by master, then review
 * id: each writer call refreshes the masters of its batch, so a master's
 * reviews in one or two batches refresh it once or twice, not once per
 * batch. The writer still locks each batch in review id order.
 */
const normalizeEditedAt = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 64 ||
    /\p{Cc}/u.test(trimmed) ||
    toWellFormedUtf16(trimmed) !== trimmed
  ) {
    return null;
  }
  return trimmed;
};

export function changedValues(
  values: ReadonlyMap<string, ReviewValue>,
  stored: readonly StoredValueRow[],
  tierById: ReadonlyMap<string, string | null>,
  masterById: ReadonlyMap<string, string | null> = new Map(),
  editedAtById: ReadonlyMap<string, string | null> = new Map()
): ReviewValueWrite[] {
  if (!isSafeMap(values)) {
    return [];
  }
  const safeTierById = isSafeMap(tierById)
    ? (tierById as ReadonlyMap<string, string | null>)
    : new Map<string, string | null>();
  const safeMasterById = isSafeMap(masterById)
    ? (masterById as ReadonlyMap<string, string | null>)
    : new Map<string, string | null>();
  const safeEditedAtById = isSafeMap(editedAtById)
    ? (editedAtById as ReadonlyMap<string, string | null>)
    : new Map<string, string | null>();

  const storedById = new Map<string, { value_score: unknown; value_breakdown: unknown }>();
  for (const row of denseArrayElements(stored, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(row)) continue;
    const reviewId = readOwnNonEmptyId(row, 'review_id');
    if (!reviewId) continue;
    const rawScore = readOwnPropStrict(row, 'value_score');
    const rawBreakdown = readOwnPropStrict(row, 'value_breakdown');
    if (rawScore === OWN_PROP_THREW || rawBreakdown === OWN_PROP_THREW) continue;
    storedById.set(reviewId, {
      value_score: rawScore,
      value_breakdown: rawBreakdown,
    });
  }
  const out: ReviewValueWrite[] = [];
  for (const [id, value] of values) {
    if (
      typeof id !== 'string' ||
      !id ||
      /\p{Cc}/u.test(id) ||
      isUnsafeObjectKey(id) ||
      !isPlainRecord(value)
    ) {
      continue;
    }
    const valueScore = parseFiniteNumber(ownProp(value, 'score'));
    if (valueScore === null) continue;
    const valueTier = readOwnString(value, 'tier');
    const row = storedById.get(id);
    const storedScore = row !== undefined ? parseFiniteNumber(row.value_score) : null;
    const same =
      row !== undefined &&
      storedScore !== null &&
      storedScore === valueScore &&
      canonical(row.value_breakdown) === canonical(value) &&
      (safeTierById.get(id) ?? null) === valueTier;
    if (!same) {
      appendArrayElement(out, {
        id,
        score: valueScore,
        breakdown: value as unknown as ReviewValue,
        edited_at: normalizeEditedAt(safeEditedAtById.get(id)),
      });
    }
  }
  const order = (row: ReviewValueWrite) => `${safeMasterById.get(row.id) ?? '~'}|${row.id}`;
  return out.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
}

/** Writer calls of at most BATCH_ROWS rows and BATCH_BYTES bytes each. */
export function batchValues(rows: readonly ReviewValueWrite[]): ReviewValueWrite[][] {
  const safeRows = denseArrayElements<ReviewValueWrite>(rows, MAX_CATALOG_ARRAY_ITEMS, true);
  const out: ReviewValueWrite[][] = [];
  let batch: ReviewValueWrite[] = [];
  let bytes = 2;
  for (const row of safeRows) {
    if (!isPlainRecord(row)) continue;
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(toJsonSafeValue(row, 0, new WeakSet<object>(), true));
    } catch {
      continue;
    }
    if (typeof serialized !== 'string') continue;
    const size = Buffer.byteLength(serialized, 'utf8') + 1;
    if (batch.length > 0 && (batch.length >= BATCH_ROWS || bytes + size > BATCH_BYTES)) {
      appendArrayElement(out, batch);
      batch = [];
      bytes = 2;
    }
    appendArrayElement(batch, row);
    bytes += size;
  }
  if (batch.length > 0) appendArrayElement(out, batch);
  return out;
}

// The rating is computed in exact integers, as PostgreSQL's numeric does: a
// weight in millionths (helpfulness_weight has 2 decimals, the factor 4), a
// star or criterion value in ten-thousandths. Floating point would flip D9's
// `>= 1.5` threshold on sums like 0.7 + 0.35 + 0.45.
const W_UNIT = 1_000_000n;
const V_UNIT = 10_000n;
const PRIOR_SUM = 126n * W_UNIT * V_UNIT; // k x mu = 3 x 4.2 = 12.6, x 10
const PRIOR_WEIGHT = 3n * W_UNIT;

const toUnits = (value: number, unit: bigint): bigint => {
  if (!Number.isFinite(value)) return 0n;
  const scaled = Math.round(value * Number(unit));
  return Number.isSafeInteger(scaled) ? BigInt(scaled) : 0n;
};

/** round(num / den, digits) half away from zero, for num, den >= 0. */
const divRound = (num: bigint, den: bigint, digits: number): number => {
  const scale = 10n ** BigInt(digits);
  return Number((2n * num * scale + den) / (2n * den)) / Number(scale);
};

/** (k x mu + sum(w x v)) / (k + sum(w)) at 3 decimals; sumWV carries PRIOR_SUM's /10. */
const bayes = (sumW: bigint, sumWV: bigint): number =>
  divRound(PRIOR_SUM + 10n * sumWV, 10n * V_UNIT * (PRIOR_WEIGHT + sumW), 3);

const weightSum = (sumW: bigint): number => divRound(sumW, W_UNIT, 2);

/** What rate.master_rating_extras gives for a master, from the rows read. */
export interface MasterRatingExpected {
  rating_score: number | null;
  rating_weight_sum: number;
  criteria_scores: Record<string, { score: number; weight_sum: number; writers: number }>;
}

const CRITERION_KEY = /^[a-z_]{2,32}$/;
const DISALLOWED_CRITERION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

type Eligible = { w: bigint; star: number; criteria: unknown };

/** The rating, weight sum and criteria of one scope's eligible reviews. */
function ratingOf(eligible: readonly Eligible[]): MasterRatingExpected {
  const rated = eligible.filter(e => Number.isFinite(e.star) && e.star >= 1 && e.star <= 5);
  const sumW = rated.reduce((s, e) => s + e.w, 0n);
  const sumWS = rated.reduce((s, e) => s + e.w * toUnits(e.star, V_UNIT), 0n);
  const perKey = new Map<string, { writers: number; w: bigint; shown: bigint; ws: bigint }>();
  for (const e of eligible) {
    if (!isPlainRecord(e.criteria)) continue;
    let keys: string[];
    try {
      keys = Object.keys(e.criteria);
    } catch {
      continue;
    }
    for (const key of keys) {
      if (
        !CRITERION_KEY.test(key) ||
        DISALLOWED_CRITERION_KEYS.has(key) ||
        isUnsafeObjectKey(key)
      ) {
        continue;
      }
      const value = ownProp(e.criteria, key);
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > 5) {
        continue;
      }
      const acc = perKey.get(key) ?? { writers: 0, w: 0n, shown: 0n, ws: 0n };
      acc.writers += 1;
      acc.w += e.w;
      acc.shown += e.w < W_UNIT ? e.w : W_UNIT;
      acc.ws += e.w * toUnits(value, V_UNIT);
      perKey.set(key, acc);
    }
  }
  const criteria: MasterRatingExpected['criteria_scores'] = {};
  for (const [key, acc] of perKey) {
    if (acc.writers < 3 || 2n * acc.shown < 3n * W_UNIT) continue;
    defineOwnDataProp(
      criteria,
      key,
      {
        score: bayes(acc.w, acc.ws),
        weight_sum: weightSum(acc.w),
        writers: acc.writers,
      },
      true
    );
  }
  return {
    rating_score: sumW > 0n ? bayes(sumW, sumWS) : null,
    rating_weight_sum: weightSum(sumW),
    criteria_scores: criteria,
  };
}

/**
 * P2's rating with P6's weight, per master, in the scope of
 * rate.master_rating_extras: user reviews with a flag that does not exclude
 * them and a weight above 0, each weighing LEAST(3, weight x factor).
 *   - a master with an Item (`masterItems`) counts the reviews of every crawled
 *     listing of that Item (products.item_id, whatever the variant) and the
 *     Item's own community reviews (product_id NULL, item_id set), so sibling
 *     variants share one rating;
 *   - any other master counts the reviews of the crawled listings of its
 *     cluster_id, crawl or community.
 * `masterItems` maps a master id to its item_id; omitted, every master is
 * rated on its cluster. A master with no eligible review is absent from the
 * result (it expects no rating).
 */
export function expectedMasterRatings(input: {
  reviews: readonly ValueReviewRow[];
  listings: readonly ValueListingRow[];
  values: ReadonlyMap<string, { weightCompleteness: unknown }>;
  masterItems?: ReadonlyMap<string, string | null>;
}): Map<string, MasterRatingExpected> {
  if (!isPlainRecord(input)) {
    return new Map();
  }
  const listingById = new Map<
    string,
    { id: string; cluster_id: string | null; item_id: string | null }
  >();
  for (const l of denseArrayElements(ownProp(input, 'listings'), MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(l)) continue;
    if (ownProp(l, 'origin') !== 'crawl') continue;
    const id = readOwnNonEmptyId(l, 'id');
    if (!id) continue;
    listingById.set(id, {
      id,
      cluster_id: readOwnNonEmptyId(l, 'cluster_id'),
      item_id: readOwnNonEmptyId(l, 'item_id'),
    });
  }
  const rawValues = ownProp(input, 'values');
  const valuesMap = isSafeMap(rawValues) ? rawValues : new Map();
  const byScope = new Map<string, Eligible[]>();
  for (const review of denseArrayElements(
    ownProp(input, 'reviews'),
    MAX_CATALOG_ARRAY_ITEMS,
    true
  )) {
    if (!isPlainRecord(review)) continue;
    const reviewId = readOwnNonEmptyId(review, 'id');
    if (!reviewId) continue;
    const productId = readOwnNonEmptyId(review, 'product_id');
    const reviewOrigin = ownProp(review, 'origin');
    const reviewItemId = readOwnNonEmptyId(review, 'item_id');
    const scopes: string[] = [];
    if (productId) {
      const listing = listingById.get(productId);
      if (!listing) continue;
      if (listing.cluster_id) {
        appendArrayElement(scopes, `master:${listing.cluster_id}`);
      }
      if (listing.item_id) {
        appendArrayElement(scopes, `item:${listing.item_id}`);
      }
    } else if (reviewOrigin === 'community' && reviewItemId) {
      appendArrayElement(scopes, `item:${reviewItemId}`);
    }
    if (scopes.length === 0) continue;
    const flag = flagOf(review);
    const weight = parseFiniteNonNegativeNumber(ownProp(review, 'helpfulness_weight'));
    const includeInRating = flag !== null ? ownProp(flag, 'include_in_rating') : undefined;
    if (
      typeof reviewOrigin !== 'string' ||
      !SCORED_REVIEW_ORIGINS.has(reviewOrigin) ||
      ownProp(review, 'reviewer_type') !== 'user' ||
      flag === null ||
      includeInRating === false ||
      weight <= 0
    ) {
      continue;
    }
    const rawExact = ownProp(review, 'rating_exact');
    const star =
      rawExact !== null && rawExact !== undefined
        ? (parseFiniteNumber(rawExact) ?? Number.NaN)
        : (parseFiniteNumber(ownProp(review, 'rating_star')) ?? Number.NaN);
    const valEntry = valuesMap.get(reviewId);
    const weightCompleteness = isPlainRecord(valEntry)
      ? ownProp(valEntry, 'weightCompleteness')
      : undefined;
    const factor = completenessWeightFactor(weightCompleteness);
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor < 0) continue;
    const boundedFactor = Math.min(factor, 100);
    const w = toUnits(Math.min(weight, 3), 100n) * toUnits(boundedFactor, V_UNIT);
    const rawCriteria = ownProp(review, 'criteria_ratings');
    const eligible: Eligible = {
      // LEAST(3, helpfulness_weight x factor), as reviewRatingWeight, in millionths.
      w: w < 3n * W_UNIT ? w : 3n * W_UNIT,
      star,
      criteria: isPlainRecord(rawCriteria) ? rawCriteria : null,
    };
    for (const scope of scopes) {
      const list = byScope.get(scope) ?? [];
      appendArrayElement(list, eligible);
      byScope.set(scope, list);
    }
  }
  const rawMasterItems = ownProp(input, 'masterItems');
  const masterItemsMap = isSafeMap(rawMasterItems)
    ? (rawMasterItems as ReadonlyMap<string, string | null>)
    : undefined;
  const out = new Map<string, MasterRatingExpected>();
  const itemOf = (masterId: string): string | null => {
    const raw = masterItemsMap?.get(masterId);
    return typeof raw === 'string' && raw && !/\p{Cc}/u.test(raw) && !isUnsafeObjectKey(raw)
      ? raw
      : null;
  };
  // A master with an Item is rated on the Item, one without on its cluster.
  for (const [scope, eligible] of byScope) {
    if (!scope.startsWith('master:')) continue;
    const masterId = scope.slice('master:'.length);
    if (itemOf(masterId) === null) out.set(masterId, ratingOf(eligible));
  }
  const byItem = new Map<string, MasterRatingExpected>();
  for (const masterId of masterItemsMap?.keys() ?? []) {
    if (
      typeof masterId !== 'string' ||
      !masterId ||
      /\p{Cc}/u.test(masterId) ||
      isUnsafeObjectKey(masterId)
    ) {
      continue;
    }
    const itemId = itemOf(masterId);
    const eligible = itemId === null ? undefined : byScope.get(`item:${itemId}`);
    if (itemId === null || !eligible) continue;
    const rating = byItem.get(itemId) ?? ratingOf(eligible);
    byItem.set(itemId, rating);
    out.set(masterId, rating);
  }
  return out;
}

/** Equal at `digits` decimals, as V5 compares the stored numeric exactly. */
const close = (a: unknown, b: number | null, digits: number): boolean => {
  if (a === null || a === undefined || b === null) return (a ?? null) === b;
  const numA = parseFiniteNumber(a);
  if (numA === null || !Number.isFinite(b)) return false;
  const scale = 10 ** digits;
  return Math.round(numA * scale) === Math.round(b * scale);
};

/** Whether a stored master equals what the rating gives (V5 of the verify file). */
export function masterRatingMatches(
  row: MasterRatingRow,
  expected: MasterRatingExpected | undefined
): boolean {
  if (!isPlainRecord(row)) return false;
  if (expected !== undefined && !isPlainRecord(expected)) return false;
  const wantScore =
    expected === undefined ? null : parseFiniteNumber(ownProp(expected, 'rating_score'));
  const wantWeightSum =
    expected === undefined ? 0 : (parseFiniteNumber(ownProp(expected, 'rating_weight_sum')) ?? 0);
  const wantCriteriaRaw = expected === undefined ? {} : ownProp(expected, 'criteria_scores');
  if (!isPlainRecord(wantCriteriaRaw)) return false;

  const rowScore = readOwnPropStrict(row, 'rating_score');
  const rowWeightSum = readOwnPropStrict(row, 'rating_weight_sum');
  const rawCriteria = readOwnPropStrict(row, 'criteria_scores');
  if (
    rowScore === OWN_PROP_THREW ||
    rowWeightSum === OWN_PROP_THREW ||
    rawCriteria === OWN_PROP_THREW ||
    !isPlainRecord(rawCriteria)
  ) {
    return false;
  }
  if (!close(rowScore, wantScore, 3)) return false;
  if (!close(rowWeightSum ?? 0, wantWeightSum, 2)) return false;

  let storedKeys: string[];
  let wantKeys: string[];
  try {
    storedKeys = Object.keys(rawCriteria).sort();
    wantKeys = Object.keys(wantCriteriaRaw).sort();
  } catch {
    return false;
  }
  if (storedKeys.some(k => isUnsafeObjectKey(k)) || wantKeys.some(k => isUnsafeObjectKey(k))) {
    return false;
  }
  if (canonical(storedKeys) !== canonical(wantKeys)) return false;
  return wantKeys.every(key => {
    const storedEntry = readOwnPropStrict(rawCriteria, key);
    const wantEntry = readOwnPropStrict(wantCriteriaRaw, key);
    if (!isPlainRecord(storedEntry) || !isPlainRecord(wantEntry)) return false;
    const wScore = parseFiniteNumber(ownProp(wantEntry, 'score'));
    const wWeightSum = parseFiniteNumber(ownProp(wantEntry, 'weight_sum'));
    const wWriters = parseFiniteNumber(ownProp(wantEntry, 'writers'));
    if (wScore === null || wWeightSum === null || wWriters === null) return false;

    const sScore = readOwnPropStrict(storedEntry, 'score');
    const sWeightSum = readOwnPropStrict(storedEntry, 'weight_sum');
    const sWriters = readOwnPropStrict(storedEntry, 'writers');
    if (sScore === OWN_PROP_THREW || sWeightSum === OWN_PROP_THREW || sWriters === OWN_PROP_THREW) {
      return false;
    }
    return (
      close(sScore, wScore, 3) &&
      close(sWeightSum, wWeightSum, 2) &&
      parseFiniteNumber(sWriters) === wWriters
    );
  });
}

function chunks<T>(items: readonly T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) appendArrayElement(out, items.slice(i, i + size));
  return out;
}

/** The rows whose `column` is one of `ids`, every page of each chunk. */
export async function selectIn<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  column: string,
  ids: readonly string[],
  key = 'id',
  /** Extra filter on the same query, e.g. `q => q.is('product_id', null)`. */
  refine: KeysetFilter = query => query,
  fetchRows: typeof fetchByKey = fetchByKey
): Promise<T[]> {
  const safeIds = denseArrayElements<string>(ids, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    (id): id is string => typeof id === 'string' && id.length > 0 && !/\p{Cc}/u.test(id)
  );
  const fetcher = typeof fetchRows === 'function' ? fetchRows : fetchByKey;
  const uniqueSortedIds = [...new Set(safeIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const rows: T[] = [];
  for (const part of chunks(uniqueSortedIds)) {
    const fetched = validateFetchedPlainRows<T>(
      await fetcher<T>(supabase, table, columns, key, query =>
        refine(query.in(column, part) as never)
      ),
      table
    );
    if (rows.length + fetched.length > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of fetched) {
      appendArrayElement(rows, row);
    }
  }
  return rows;
}

export interface ReviewValuesCliArgs {
  readonly apply: boolean;
  readonly masterId: string | null;
}

/**
 * Strictly parses CLI arguments (`process.argv.slice(2)`) for `review-values.ts`.
 * Supports `--master <uuid>` and `--master=<uuid>`, failing closed on missing,
 * empty, malformed, repeated, or unknown flags before any auth or DB call.
 */
export function parseReviewValuesArgs(argv: readonly string[]): ReviewValuesCliArgs {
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
    throw new Error('CLI arguments could not be read.');
  }
  const presentIndices = new Set<number>();
  for (let k = 0; k < ownNames.length; k += 1) {
    const key = ownNames[k]!;
    if (!ARRAY_INDEX_KEY_RE.test(key)) continue;
    const idx = Number(key);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < rawLength) {
      presentIndices.add(idx);
    }
  }
  if (presentIndices.size !== rawLength) {
    throw new Error('CLI arguments must not contain sparse holes.');
  }

  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    let item: unknown;
    try {
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') {
      throw new Error('CLI argument must be a string.');
    }
    if (
      item.length > MAX_CLI_ARG_LENGTH ||
      /\p{Cc}/u.test(item) ||
      toWellFormedUtf16(item) !== item
    ) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    appendArrayElement(args, item);
  }

  let apply = false;
  let masterId: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated.');
      apply = true;
      continue;
    }
    if (arg === '--master') {
      if (masterId !== null) throw new Error('--master is repeated.');
      const next = args[i + 1];
      if (next === undefined || next === '' || next.startsWith('-')) {
        throw new Error('--master requires a valid UUID.');
      }
      masterId = parseStrictMasterUuid(next, '--master');
      i += 1;
      continue;
    }
    if (arg.startsWith('--master=')) {
      if (masterId !== null) throw new Error('--master is repeated.');
      const raw = arg.slice('--master='.length);
      if (!raw) throw new Error('--master requires a valid UUID.');
      masterId = parseStrictMasterUuid(raw, '--master');
      continue;
    }
    throw new Error(`Unknown CLI argument: ${JSON.stringify(arg)}.`);
  }
  return { apply, masterId };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Stores one batch, retrying a deadlock; returns the rows the writer changed. */
export async function storeBatch(
  supabase: RateSupabaseClient,
  batch: readonly ReviewValueWrite[],
  wait: (ms: number) => Promise<unknown> = sleep
): Promise<number> {
  const safeBatch = denseArrayElements<ReviewValueWrite>(
    batch,
    MAX_CATALOG_ARRAY_ITEMS,
    true
  ).filter(isPlainRecord) as unknown as ReviewValueWrite[];
  const waitFn = typeof wait === 'function' ? wait : sleep;
  for (let attempt = 1; ; attempt++) {
    const rpcOp = callClientMethod(
      supabase,
      'rpc',
      'store_review_values',
      toJsonSafeValue({ p_values: safeBatch })
    );
    const { raw: rawRes } = await awaitQueryResult(rpcOp);
    const { data, errorCode, errorMessage, retryableDeadlock } = readSupabaseRpcResponse(rawRes, {
      allowNoContent: false,
    });
    if (errorMessage === null && data !== null) {
      return data;
    }
    if (retryableDeadlock && attempt < DEADLOCK_ATTEMPTS) {
      logger.warn(
        'review_values.deadlock',
        `Batch of ${safeBatch.length} hit a deadlock; retrying (${attempt}/${DEADLOCK_ATTEMPTS - 1}).`,
        { attempt }
      );
      await waitFn(250 * 2 ** (attempt - 1));
      continue;
    }
    // 22023: the writer refused a row the module produced, so the module and
    // the database disagree (a REVIEW_VALUE_VERSION change needs DOS-Me first).
    throw new Error(
      `store_review_values (${errorCode ?? 'no code'}): ${errorMessage ?? 'unknown error'}`
    );
  }
}

const LISTING_COLUMNS = 'id, cluster_id, origin, item_id';
const MASTER_RATING_COLUMNS = 'id, rating_score, rating_weight_sum, criteria_scores, item_id';

const uniqueById = <T extends { id: string }>(rows: readonly T[]): T[] => {
  const byId = new Map<string, T>();
  for (const row of denseArrayElements(rows, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(row)) continue;
    const id = readOwnNonEmptyId(row, 'id');
    if (!id) continue;
    byId.set(id, row as unknown as T);
  }
  return [...byId.values()];
};

/**
 * The rows a master's rating reads, read again on their own: the master's
 * cluster listings, and for a master with an Item every listing of that Item
 * and the Item's own community reviews (the scope of rate.master_rating_extras).
 */
async function loadMasterRating(
  supabase: RateSupabaseClient,
  masterIds: readonly string[]
): Promise<{
  rows: MasterRatingRow[];
  expected: Map<string, MasterRatingExpected>;
}> {
  const rows = await selectIn<MasterRatingRow>(
    supabase,
    'master_products',
    MASTER_RATING_COLUMNS,
    'id',
    masterIds
  );
  const masterItems = new Map<string, string | null>();
  for (const row of rows) {
    const id = readOwnNonEmptyId(row, 'id');
    if (!id) continue;
    masterItems.set(id, readOwnNonEmptyId(row, 'item_id'));
  }
  const itemIds = [...new Set([...masterItems.values()].filter((id): id is string => !!id))];
  const listings = uniqueById([
    ...(await selectIn<ValueListingRow>(
      supabase,
      'products',
      LISTING_COLUMNS,
      'cluster_id',
      masterIds
    )),
    ...(await selectIn<ValueListingRow>(supabase, 'products', LISTING_COLUMNS, 'item_id', itemIds)),
  ]);
  const listingIds = listings
    .map(l => readOwnNonEmptyId(l, 'id'))
    .filter((id): id is string => id !== null);
  const reviews = uniqueById([
    ...(await selectIn<ValueReviewRow>(
      supabase,
      'reviews',
      REVIEW_COLUMNS,
      'product_id',
      listingIds
    )),
    // The Item's own reviews: no listing, only item_id.
    ...(await selectIn<ValueReviewRow>(
      supabase,
      'reviews',
      REVIEW_COLUMNS,
      'item_id',
      itemIds,
      'id',
      query => (query as { is: (c: string, v: null) => unknown }).is('product_id', null)
    )),
  ]);
  const reviewIds = reviews
    .map(r => readOwnNonEmptyId(r, 'id'))
    .filter((id): id is string => id !== null);
  const stored = await selectIn<StoredValueRow>(
    supabase,
    'review_values',
    'review_id, value_score, value_breakdown',
    'review_id',
    reviewIds,
    'review_id'
  );
  const values = new Map<string, { weightCompleteness: unknown }>();
  for (const row of stored) {
    const reviewId = readOwnNonEmptyId(row, 'review_id');
    if (!reviewId) continue;
    const rawBreakdown = ownProp(row, 'value_breakdown');
    values.set(reviewId, {
      weightCompleteness: isPlainRecord(rawBreakdown)
        ? ownProp(rawBreakdown, 'weightCompleteness')
        : undefined,
    });
  }
  return { rows, expected: expectedMasterRatings({ reviews, listings, values, masterItems }) };
}

export interface ReviewValuesResult {
  apply: boolean;
  reviews: number;
  changed: number;
  stored: number;
  batches: number;
  masters: number;
  staleMasters: string[];
}

export async function runReviewValuesJob(
  supabase: RateSupabaseClient,
  options: {
    apply?: boolean;
    masterId?: string | null;
    wait?: (ms: number) => Promise<unknown>;
  } = {}
): Promise<ReviewValuesResult> {
  const safeOptions = isPlainRecord(options) ? options : {};
  const apply = ownProp(safeOptions, 'apply') === true;
  const rawMasterId = ownProp(safeOptions, 'masterId');
  const only =
    rawMasterId === undefined || rawMasterId === null
      ? null
      : parseStrictMasterUuid(rawMasterId, '--master');
  const rawWait = ownProp(safeOptions, 'wait');
  const waitFn =
    typeof rawWait === 'function' ? (rawWait as (ms: number) => Promise<unknown>) : sleep;

  // One master: its listings first, then their reviews. Otherwise every scored review.
  const scopedListings =
    only === null
      ? null
      : await selectIn<ValueListingRow>(supabase, 'products', LISTING_COLUMNS, 'cluster_id', [
          only,
        ]);
  const reviews =
    scopedListings === null
      ? validateFetchedPlainRows<ValueReviewRow>(
          await fetchByKey<ValueReviewRow>(supabase, 'reviews', REVIEW_COLUMNS, 'id', query =>
            query.in('origin', SCORED_REVIEW_ORIGIN_LIST)
          ),
          'reviews'
        )
      : (
          await selectIn<ValueReviewRow>(
            supabase,
            'reviews',
            REVIEW_COLUMNS,
            'product_id',
            scopedListings
              .map(l => readOwnNonEmptyId(l, 'id'))
              .filter((id): id is string => id !== null)
          )
        ).filter(r => {
          const origin = ownProp(r, 'origin');
          return typeof origin === 'string' && SCORED_REVIEW_ORIGINS.has(origin);
        });
  const reviewIds = reviews
    .map(r => readOwnNonEmptyId(r, 'id'))
    .filter((id): id is string => id !== null);
  const pointColumns = 'id, review_id, kind, criterion_key, body, method';
  const points =
    only === null
      ? validateFetchedPlainRows<ValuePointRow>(
          await fetchByKey<ValuePointRow>(supabase, 'review_points', pointColumns, 'id'),
          'review_points'
        )
      : await selectIn<ValuePointRow>(
          supabase,
          'review_points',
          pointColumns,
          'review_id',
          reviewIds
        );
  const valueColumns = 'review_id, value_score, value_breakdown';
  const stored =
    only === null
      ? validateFetchedPlainRows<StoredValueRow>(
          await fetchByKey<StoredValueRow>(supabase, 'review_values', valueColumns, 'review_id'),
          'review_values'
        )
      : await selectIn<StoredValueRow>(
          supabase,
          'review_values',
          valueColumns,
          'review_id',
          reviewIds,
          'review_id'
        );
  const listings =
    scopedListings ??
    (await selectIn<ValueListingRow>(
      supabase,
      'products',
      LISTING_COLUMNS,
      'id',
      reviews.map(r => readOwnNonEmptyId(r, 'product_id')).filter((id): id is string => id !== null)
    ));
  const masterIds = [
    ...new Set(
      listings
        .map(l => readOwnNonEmptyId(l, 'cluster_id'))
        .filter((id): id is string => id !== null)
    ),
  ];
  const masters = await selectIn<MasterScopeRow>(
    supabase,
    'master_products',
    'id, category_id, item_id',
    'id',
    masterIds
  );
  const categories = validateFetchedPlainRows<CategoryRow>(
    await fetchByKey<CategoryRow>(supabase, 'categories', 'id, slug', 'id'),
    'categories'
  );

  const values = buildReviewValues({ reviews, points, listings, masters, categories });
  const masterOfListing = new Map<string, string | null>();
  for (const l of listings) {
    const id = readOwnNonEmptyId(l, 'id');
    if (!id) continue;
    masterOfListing.set(id, readOwnNonEmptyId(l, 'cluster_id'));
  }
  const tierById = new Map<string, string | null>();
  const masterById = new Map<string, string | null>();
  const editedAtById = new Map<string, string | null>();
  for (const r of reviews) {
    const rId = readOwnNonEmptyId(r, 'id');
    if (!rId) continue;
    tierById.set(rId, readOwnString(r, 'value_tier'));
    const pId = readOwnNonEmptyId(r, 'product_id');
    masterById.set(rId, (pId ? masterOfListing.get(pId) : null) ?? null);
    editedAtById.set(rId, normalizeEditedAt(ownProp(r, 'edited_at')));
  }
  const changed = changedValues(values, stored, tierById, masterById, editedAtById);
  const batches = batchValues(changed);
  logger.info(
    'review_values.plan',
    `${apply ? 'Storing' : 'Would store'} ${changed.length} of ${values.size} review values in ${batches.length} batches.`,
    { apply, reviews: values.size, changed: changed.length, batches: batches.length }
  );

  let written = 0;
  if (apply) {
    for (const [index, batch] of batches.entries()) {
      written += await storeBatch(supabase, batch, waitFn);
      logger.info(
        'review_values.batch',
        `Stored batch ${index + 1}/${batches.length} (${batch.length} rows).`,
        { batch: index + 1, rows: batch.length }
      );
    }
  }

  // V5: in a dry run, the values stored now; after --apply, the values just stored.
  const effective = new Map<string, { weightCompleteness: unknown }>();
  for (const row of stored) {
    const reviewId = readOwnNonEmptyId(row, 'review_id');
    if (!reviewId) continue;
    const rawBreakdown = ownProp(row, 'value_breakdown');
    effective.set(reviewId, {
      weightCompleteness: isPlainRecord(rawBreakdown)
        ? ownProp(rawBreakdown, 'weightCompleteness')
        : undefined,
    });
  }
  if (apply) for (const row of changed) effective.set(row.id, row.breakdown);
  // A master with an Item is rated on the Item (#2118): the masters of the Items
  // these reviews touch are checked too, siblings without a review of their own.
  const itemIds = [
    ...new Set([
      ...masters
        .map(m => readOwnNonEmptyId(m, 'item_id'))
        .filter((id): id is string => id !== null),
      // An Item reached only through listings (cluster_id NULL) has masters too.
      ...listings
        .map(l => readOwnNonEmptyId(l, 'item_id'))
        .filter((id): id is string => id !== null),
      ...reviews
        .filter(r => !readOwnNonEmptyId(r, 'product_id'))
        .map(r => readOwnNonEmptyId(r, 'item_id'))
        .filter((id): id is string => id !== null),
    ]),
  ];
  const itemMasters =
    only === null
      ? await selectIn<MasterScopeRow>(
          supabase,
          'master_products',
          'id, item_id',
          'item_id',
          itemIds
        )
      : [];
  const masterItems = new Map<string, string | null>();
  for (const m of [...masters, ...itemMasters]) {
    const id = readOwnNonEmptyId(m, 'id');
    if (!id) continue;
    masterItems.set(id, readOwnNonEmptyId(m, 'item_id'));
  }
  const expected = expectedMasterRatings({ reviews, listings, values: effective, masterItems });
  const ratedMasters = [
    ...new Set([
      ...expected.keys(),
      ...masterIds,
      ...itemMasters.map(m => readOwnNonEmptyId(m, 'id')).filter((id): id is string => id !== null),
    ]),
  ];
  const current = await selectIn<MasterRatingRow>(
    supabase,
    'master_products',
    MASTER_RATING_COLUMNS,
    'id',
    ratedMasters
  );
  // A one-master run reads that master's listings only, so an Item's other
  // listings and reviews are missing: its masters are always read again whole.
  const suspects = current.filter(row => {
    const id = readOwnNonEmptyId(row, 'id');
    if (!id) return false;
    return !masterRatingMatches(row, expected.get(id)) || (only !== null && !!masterItems.get(id));
  });
  let staleMasters: string[] = [];
  if (suspects.length > 0) {
    const suspectIds = suspects
      .map(row => readOwnNonEmptyId(row, 'id'))
      .filter((id): id is string => id !== null);
    const again = await loadMasterRating(supabase, suspectIds);
    staleMasters = again.rows
      .map(row => {
        const id = readOwnNonEmptyId(row, 'id');
        return id !== null && !masterRatingMatches(row, again.expected.get(id)) ? id : null;
      })
      .filter((id): id is string => id !== null)
      .sort();
  }
  if (staleMasters.length > 0) {
    logger.warn(
      'review_values.stale_masters',
      `${staleMasters.length} masters differ from their computed rating (V5); service_role refreshes them with rate.refresh_master_rating_extras.`,
      {
        masters: staleMasters.slice(0, STALE_LOGGED),
        more: Math.max(0, staleMasters.length - STALE_LOGGED),
      }
    );
  }

  logger.info(
    'review_values.done',
    `${apply ? 'Stored' : 'Dry run:'} ${apply ? written : changed.length} review values; ${ratedMasters.length} masters checked, ${staleMasters.length} stale.`,
    {
      apply,
      reviews: values.size,
      changed: changed.length,
      stored: written,
      masters: ratedMasters.length,
      stale: staleMasters.length,
    }
  );
  return {
    apply,
    reviews: values.size,
    changed: changed.length,
    stored: written,
    batches: batches.length,
    masters: ratedMasters.length,
    staleMasters,
  };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  (async () => {
    const { apply, masterId } = parseReviewValuesArgs(process.argv.slice(2));
    const { createClient } = await import('@supabase/supabase-js');
    const rawUrl =
      readEnvString(process.env, 'SUPABASE_URL') ||
      readEnvString(process.env, 'NEXT_PUBLIC_SUPABASE_URL');
    // The publishable key plus the worker user's sign-in: its access token
    // carries the rate_worker role, which reads the review tables and writes
    // values only through rate.store_review_values.
    const key = (
      readEnvString(process.env, 'SUPABASE_PUBLISHABLE_KEY') ||
      readEnvString(process.env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY')
    ).trim();
    const email = readEnvString(process.env, 'RATE_WORKER_EMAIL').trim();
    const password = readEnvString(process.env, 'RATE_WORKER_PASSWORD');
    const broker = takeRateWorkerBrokerConfig(process.env);
    if (!rawUrl.trim() || !key || (!broker && (!email || !password))) {
      throw new Error(
        broker
          ? 'Missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY in environment.'
          : 'Missing SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, RATE_WORKER_EMAIL or RATE_WORKER_PASSWORD in environment.'
      );
    }
    const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
    const client = createClient(url, key, { auth: { persistSession: false } });
    await withRateWorkerSession(client, broker ? { broker } : { email, password }, async () => {
      const supabase = scopeSupabaseToRate(client);
      // The host is not secret; it shows which project the job reads.
      logger.info('review_values.target', `Target: ${host} (${apply ? 'apply' : 'dry run'})`, {
        host,
      });
      const result = await runReviewValuesJob(supabase, { apply, masterId });
      if (result.staleMasters.length > 0) process.exitCode = 2;
    });
  })().catch((err: unknown) => {
    logger.error(
      'review_values.fatal',
      `Review values job failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
