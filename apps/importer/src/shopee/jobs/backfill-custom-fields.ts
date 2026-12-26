/**
 * Custom-field gap backfill for published masters with fewer than 3 spec rows (DOS/Rate#2870).
 *
 * Usage (from apps/importer):
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/backfill-custom-fields.ts
 *       Dry run (the default): reads masters and their listings, prints the plan per category
 *       and writes nothing.
 *   ... backfill-custom-fields.ts --only <model_key,...>
 *       Plans only these masters.
 *   ... backfill-custom-fields.ts --only <model_key,...> --include-non-thin
 *       Also plans a named master that already shows 3+ spec rows (the required key specs of
 *       DOS/Rate#3675 can be missing on one). Needs --only; an unscoped run stays thin-only.
 *   ... backfill-custom-fields.ts --apply --expect <n>
 *       Writes `specifications.custom_fields` of exactly the n masters the plan changes; it
 *       stops before the first write when the plan holds another number.
 *
 * What it writes: only keys the product page shows for the category (see
 * `GAP_FILL_KEYS_BY_CATEGORY`), only where the master has no value yet, only from a source
 * of that master (its metadata, its listings' metadata and `custom:*` attributes, the Tiki
 * "Made in" attribute, its titles). Nothing is invented and nothing already stored is
 * replaced or dropped (entries the sanitizer would not keep stay as they are and are
 * reported). Each write lands only while the row's `updated_at` is the one that was read;
 * a row changed since is skipped and reported. It touches `rate.master_products.specifications`
 * of masters in the plan and no other table or column.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { sanitizeCustomFields } from '@repo/shared-data/rules';
import {
  GAP_FILL_KEYS_BY_CATEGORY,
  planCustomFieldGapFill,
  type GapListing,
  type GapPlan,
} from '../custom-field-gap.js';
import { createImporterLogger } from '../logger.js';
import { onlyHint } from '../only-filter.js';
import { listKeysWithRenames } from '../renamed-keys.js';
import { PAGE_ROWS, resolveBackfillSupabaseTarget } from '../paging.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('BackfillCustomFieldsJob');

/** Spec rows the page shows below this are "thin". */
export const MIN_SPEC_ROWS = 3;
const LISTING_CHUNK = 100;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_CLI_ARG_LENGTH = 65_536;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');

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

function safeIsArray(value: unknown): value is readonly unknown[] {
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
    return !Object.hasOwn(value, '__proto__');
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
  if (!value.trim() || /\p{Cc}/u.test(value) || isUnsafeObjectKey(value)) {
    return null;
  }
  return value;
}

function readEnvString(env: unknown, key: string): string {
  if (!isEnvRecord(env)) return '';
  const value = ownProp(env, key);
  return typeof value === 'string' ? value : '';
}

function ownSafeKeys(obj: unknown): string[] {
  if (!isPlainRecord(obj)) return [];
  try {
    return Object.keys(obj).filter(key => !isUnsafeObjectKey(key));
  } catch {
    return [];
  }
}

function clonePlainRecordSafe(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ownSafeKeys(obj)) {
    const val = readOwnPropStrict(obj, key);
    if (val !== OWN_PROP_THREW && val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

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

function sanitizePlainRows<T>(rows: unknown): T[] {
  return denseArrayElements(rows, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    isPlainRecord
  ) as unknown as T[];
}

function copyOwnPlainTree(
  value: unknown,
  nullProtoObjects = false,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return denseArrayElements(value, MAX_DENSE_ARRAY_ITEMS).map(item =>
        copyOwnPlainTree(item, nullProtoObjects, depth + 1, seen)
      );
    }
    if (!isPlainRecord(value)) return undefined;
    const out: Record<string, unknown> = nullProtoObjects
      ? (Object.create(null) as Record<string, unknown>)
      : {};
    for (const key of ownSafeKeys(value)) {
      const prop = readOwnPropStrict(value, key);
      if (prop === OWN_PROP_THREW || prop === undefined) continue;
      const cloned = copyOwnPlainTree(prop, nullProtoObjects, depth + 1, seen);
      if (cloned !== undefined) {
        out[key] = cloned;
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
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
        if (Object.prototype.hasOwnProperty.call(value, 'then')) {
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

function sanitizeControlText(raw: string, maxLen = 500): string {
  return raw
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, maxLen);
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW) return 'unknown error';
  if (typeof rawError === 'string') {
    return sanitizeControlText(rawError) || 'unknown error';
  }
  if (typeof rawError === 'boolean') {
    return `unexpected error value (${String(rawError)})`;
  }
  if (typeof rawError === 'number') {
    return `unexpected error value (${Object.is(rawError, -0) ? '-0' : String(rawError)})`;
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const msg = readOwnPropStrict(rawError, 'message');
  if (msg === OWN_PROP_THREW) return 'unknown error';
  if (typeof msg === 'string') {
    const cleaned = sanitizeControlText(msg);
    if (cleaned) return cleaned;
  }
  const details = readOwnPropStrict(rawError, 'details');
  if (details === OWN_PROP_THREW) return 'unknown error';
  if (typeof details === 'string') {
    const cleaned = sanitizeControlText(details);
    if (cleaned) return cleaned;
  }
  const code = readOwnPropStrict(rawError, 'code');
  if (code === OWN_PROP_THREW) return 'unknown error';
  if (typeof code === 'string') {
    const cleaned = sanitizeControlText(code);
    if (cleaned) return cleaned;
  }
  return 'unknown error';
}

type PostgrestStatusValidation =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validatePostgrestStatus(envelope: Record<string, unknown>): PostgrestStatusValidation {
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
  if (rawStatus < 200 || rawStatus >= 300 || rawStatus === 204 || rawStatus === 205) {
    return { ok: false, problem: `PostgREST returned HTTP status ${rawStatus}` };
  }
  return { ok: true, status: rawStatus };
}

function validateSupabaseDataArray(data: unknown): string | null {
  if (!safeIsArray(data)) {
    return 'PostgREST returned non-array data';
  }
  try {
    const len = data.length;
    if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) {
      return 'PostgREST returned array with invalid length';
    }
  } catch {
    return 'PostgREST response data length getter threw';
  }
  return null;
}

function readSupabaseResponse(raw: unknown): {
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

  const statusResult = validatePostgrestStatus(raw);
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

  if (!hasData || rawData === undefined) {
    return {
      data: null,
      errorMessage: 'PostgREST returned a response without data',
    };
  }

  return {
    data: rawData,
    errorMessage: null,
  };
}

export interface BackfillCustomFieldsArgs {
  readonly apply: boolean;
  readonly only?: readonly string[];
  readonly expect?: number;
  /**
   * With `--only`: also plan a named master that already shows 3+ spec rows. The required key
   * specs (DOS/Rate#3675) can be missing on a master that is not thin.
   */
  readonly includeNonThin?: boolean;
}

/** Strict, like `backfill-specs`: an unknown argument or a repeat fails instead of widening a run. */
export function parseBackfillCustomFieldsArgs(argv: readonly string[]): BackfillCustomFieldsArgs {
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
  let includeNonThin = false;
  let onlyRaw: string | undefined;
  let expectRaw: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error(`${arg} is repeated`);
      apply = true;
      continue;
    }
    if (arg === '--include-non-thin') {
      if (includeNonThin) throw new Error(`${arg} is repeated`);
      includeNonThin = true;
      continue;
    }
    if (arg === '--only' || arg === '--expect') {
      if ((arg === '--only' ? onlyRaw : expectRaw) !== undefined) {
        throw new Error(`${arg} is repeated`);
      }
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--only') onlyRaw = next;
      else expectRaw = next;
      i++;
      continue;
    }
    throw new Error(
      `unknown argument ${JSON.stringify(arg)}: this job takes --apply, --only <model_key,...>, --include-non-thin (with --only) and --expect <n>`
    );
  }
  let only: string[] | undefined;
  if (onlyRaw !== undefined) {
    only = [...new Set(onlyRaw.split(',').map(k => k.trim()))];
    if (
      only.length === 0 ||
      only.some(k => k === '' || /[\s\p{Cc}]/u.test(k) || isUnsafeObjectKey(k))
    ) {
      throw new Error('--only needs a comma-separated list of model_keys');
    }
  }
  if (includeNonThin && only === undefined) {
    throw new Error(
      '--include-non-thin needs --only <model_key,...>: it never widens an unscoped run'
    );
  }
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^(0|[1-9]\d{0,5})$/.test(expectRaw)) throw new Error('--expect needs a whole number');
    expect = Number(expectRaw);
  }
  if (apply && expect === undefined) {
    throw new Error('--apply needs --expect <n>: the number of masters the plan changes');
  }
  if (!apply && expect !== undefined) {
    // A dry run only reports whether the plan matches; it never needs the number.
    return {
      apply,
      ...(only ? { only } : {}),
      expect,
      ...(includeNonThin ? { includeNonThin } : {}),
    };
  }
  return {
    apply,
    ...(only ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(includeNonThin ? { includeNonThin } : {}),
  };
}

const isFilled = (v: unknown): boolean => {
  if (v === null || v === undefined) return false;
  if (typeof v === 'function' || typeof v === 'symbol') return false;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return v.trim() !== '' && v.trim() !== '-';
  if (Array.isArray(v)) return denseArrayElements(v, MAX_DENSE_ARRAY_ITEMS).length > 0;
  if (isPlainRecord(v)) return ownSafeKeys(v).length > 0;
  if (typeof v === 'object') return false;
  return true;
};

/**
 * The spec rows a master's page can show from its stored specs: every filled value in a
 * spec group, `availability` and `category_slug` not counted (the audit's rule, DOS/Rate#2864).
 */
export function countSpecRows(specifications: unknown): number {
  if (!isPlainRecord(specifications)) return 0;
  let rows = 0;
  for (const group of ownSafeKeys(specifications)) {
    if (group === 'availability' || group === 'category_slug') continue;
    const value = readOwnPropStrict(specifications, group);
    if (value === OWN_PROP_THREW) continue;
    if (isPlainRecord(value)) {
      for (const leafKey of ownSafeKeys(value)) {
        const leaf = readOwnPropStrict(value, leafKey);
        if (leaf !== OWN_PROP_THREW && isFilled(leaf)) rows++;
      }
    } else if (isFilled(value)) {
      rows++;
    }
  }
  return rows;
}

export interface MasterRow {
  readonly id: string;
  readonly model_key: string;
  readonly name: string;
  readonly categorySlug: string;
  readonly key_specs?: unknown;
  readonly specifications: unknown;
  readonly metadata: unknown;
  /** `updated_at` as read: the write only lands while the row still has this value. */
  readonly updatedAt?: string | null;
}

/** Same bound the sanitizer puts on a `custom_fields` record. */
const MAX_CUSTOM_FIELDS = 64;

export interface PlannedMaster {
  readonly id: string;
  readonly modelKey: string;
  readonly name: string;
  readonly categorySlug: string;
  readonly rowsBefore: number;
  readonly rowsAfter: number;
  readonly updatedAt?: string | null;
  readonly plan: GapPlan;
  /** Stored entries the sanitizer would drop. They are kept as they are, and reported. */
  readonly keptUnsanitized: readonly string[];
  /** Why the master was left alone, when it was. */
  readonly note?: string;
  /** The full `specifications` to write. */
  readonly specifications: Record<string, unknown>;
}

function sanitizeGapListingsForPlan(rawListings: unknown): GapListing[] {
  const dense = denseArrayElements<unknown>(rawListings, MAX_CATALOG_ARRAY_ITEMS, true);
  const out: GapListing[] = [];
  for (const item of dense) {
    if (!isPlainRecord(item)) continue;
    const rawTitle = readOwnPropStrict(item, 'title');
    const rawMeta = readOwnPropStrict(item, 'metadata');
    const rawAttrs = readOwnPropStrict(item, 'attributes');
    if (rawTitle === OWN_PROP_THREW || rawMeta === OWN_PROP_THREW || rawAttrs === OWN_PROP_THREW) {
      continue;
    }
    const cleanListing = Object.create(null) as {
      title: string | null;
      metadata: unknown;
      attributes: unknown;
    };
    cleanListing.title = typeof rawTitle === 'string' ? rawTitle : null;
    if (isPlainRecord(rawMeta)) {
      const cleanMeta = Object.create(null) as Record<string, unknown>;
      const rawCustom = readOwnPropStrict(rawMeta, 'custom_fields');
      if (rawCustom !== OWN_PROP_THREW && isPlainRecord(rawCustom)) {
        cleanMeta.custom_fields = copyOwnPlainTree(rawCustom, true);
      }
      cleanListing.metadata = cleanMeta;
    } else {
      cleanListing.metadata = null;
    }
    if (Array.isArray(rawAttrs)) {
      const cleanAttrs: unknown[] = [];
      for (const attr of denseArrayElements(rawAttrs, MAX_DENSE_ARRAY_ITEMS)) {
        if (!isPlainRecord(attr)) continue;
        const cloned = copyOwnPlainTree(attr, true);
        if (cloned !== undefined) cleanAttrs.push(cloned);
      }
      cleanListing.attributes = cleanAttrs;
    } else {
      cleanListing.attributes = null;
    }
    out.push(cleanListing);
  }
  return out;
}

/** The plan for the thin masters among `masters`, with their listings keyed by master id. */
export function planBackfill(
  masters: readonly MasterRow[],
  listingsByMaster: ReadonlyMap<string, readonly GapListing[]>,
  only?: readonly string[],
  options: { includeNonThin?: boolean } = {}
): { planned: PlannedMaster[]; thin: PlannedMaster[] } {
  const safeMasters = denseArrayElements<MasterRow>(masters, MAX_CATALOG_ARRAY_ITEMS, true);
  const safeListingsByMaster =
    listingsByMaster instanceof Map ? listingsByMaster : new Map<string, readonly GapListing[]>();
  let scope: Set<string> | undefined;
  if (only !== undefined) {
    const safeOnly = denseArrayElements<unknown>(only, MAX_CATALOG_ARRAY_ITEMS, true);
    scope = new Set<string>();
    for (const k of safeOnly) {
      if (typeof k === 'string' && k.trim() && !/\p{Cc}/u.test(k) && !isUnsafeObjectKey(k)) {
        scope.add(k);
      }
    }
  }
  const planned: PlannedMaster[] = [];
  const thin: PlannedMaster[] = [];
  for (const m of safeMasters) {
    if (!isPlainRecord(m)) continue;
    const id = readOwnNonEmptyId(m, 'id');
    const modelKey = readOwnNonEmptyId(m, 'model_key');
    const name = readOwnString(m, 'name');
    const categorySlug = readOwnString(m, 'categorySlug');
    if (
      !id ||
      !modelKey ||
      name === null ||
      categorySlug === null ||
      isUnsafeObjectKey(categorySlug)
    ) {
      continue;
    }
    if (scope && !scope.has(modelKey)) continue;
    if (!Object.hasOwn(GAP_FILL_KEYS_BY_CATEGORY, categorySlug)) continue;

    const rawKeySpecs = readOwnPropStrict(m, 'key_specs');
    const rawSpecs = readOwnPropStrict(m, 'specifications');
    const rawMeta = readOwnPropStrict(m, 'metadata');
    const rawUpdatedAt = readOwnPropStrict(m, 'updatedAt');
    if (
      rawKeySpecs === OWN_PROP_THREW ||
      rawSpecs === OWN_PROP_THREW ||
      rawMeta === OWN_PROP_THREW ||
      rawUpdatedAt === OWN_PROP_THREW
    ) {
      continue;
    }

    const rawStored = isPlainRecord(rawSpecs)
      ? readOwnPropStrict(rawSpecs, 'custom_fields')
      : undefined;
    if (rawStored === OWN_PROP_THREW) continue;

    const specs = isPlainRecord(rawSpecs)
      ? ((copyOwnPlainTree(rawSpecs) as Record<string, unknown> | undefined) ?? {})
      : {};
    const rowsBefore = countSpecRows(rawSpecs);
    if (rowsBefore >= MIN_SPEC_ROWS && !(scope && options.includeNonThin === true)) continue;

    const storedIsObject = isPlainRecord(rawStored);
    const blocked = rawStored !== undefined && rawStored !== null && !storedIsObject;
    const stored = storedIsObject
      ? ((copyOwnPlainTree(rawStored) as Record<string, unknown> | undefined) ?? {})
      : undefined;

    const rawMetaCustom = isPlainRecord(rawMeta)
      ? readOwnPropStrict(rawMeta, 'custom_fields')
      : undefined;
    if (rawMetaCustom === OWN_PROP_THREW) continue;
    const safeMetaCustom = isPlainRecord(rawMetaCustom)
      ? copyOwnPlainTree(rawMetaCustom, true)
      : undefined;
    const safeKeySpecs = isPlainRecord(rawKeySpecs)
      ? copyOwnPlainTree(rawKeySpecs, true)
      : undefined;
    const safeStoredForGap = storedIsObject ? copyOwnPlainTree(rawStored, true) : undefined;
    const safeListings = sanitizeGapListingsForPlan(safeListingsByMaster.get(id));

    const plan: GapPlan = blocked
      ? { add: {}, sources: {} }
      : planCustomFieldGapFill({
          categorySlug,
          name,
          storedCustomFields: safeStoredForGap,
          metadataCustomFields: safeMetaCustom,
          keySpecs: safeKeySpecs,
          listings: safeListings,
        });
    // Only add keys: the stored object is the base as it is, so no stored entry is dropped,
    // reordered or rewritten, including those the sanitizer would not keep.
    const base: Record<string, unknown> = stored ? clonePlainRecordSafe(stored) : {};
    const room = Math.max(0, MAX_CUSTOM_FIELDS - Object.keys(base).length);
    const rawPlanAdd = isPlainRecord(plan.add) ? plan.add : {};
    const planAddEntries = ownSafeKeys(rawPlanAdd)
      .map(k => [k, ownProp(rawPlanAdd, k)] as const)
      .filter((entry): entry is readonly [string, NonNullable<GapPlan['add'][string]>] => {
        return entry[1] !== undefined;
      });
    const add = Object.fromEntries(planAddEntries.slice(0, room)) as GapPlan['add'];
    const keptUnsanitized = stored
      ? ownSafeKeys(stored)
          .map(k => [k, ownProp(stored, k)] as const)
          .filter(
            ([k, v], i) => i >= MAX_CUSTOM_FIELDS || sanitizeCustomFields({ [k]: v }) === undefined
          )
          .map(([k]) => k)
      : [];
    const rawPlanSources = isPlainRecord(plan.sources) ? plan.sources : {};
    const addKeys = ownSafeKeys(add);
    const effective: GapPlan =
      addKeys.length === planAddEntries.length
        ? {
            add: Object.fromEntries(planAddEntries) as GapPlan['add'],
            sources: clonePlainRecordSafe(rawPlanSources) as GapPlan['sources'],
          }
        : {
            add,
            sources: Object.fromEntries(
              ownSafeKeys(rawPlanSources)
                .filter(k => Object.hasOwn(add, k))
                .map(k => [k, ownProp(rawPlanSources, k)])
            ) as GapPlan['sources'],
          };
    const specifications: Record<string, unknown> = clonePlainRecordSafe(specs);
    if (addKeys.length > 0) {
      const merged: Record<string, unknown> = clonePlainRecordSafe(base);
      for (const k of addKeys) {
        merged[k] = effective.add[k];
      }
      specifications.custom_fields = merged;
    }
    const updatedAt =
      typeof rawUpdatedAt === 'string' && rawUpdatedAt.trim() && !/\p{Cc}/u.test(rawUpdatedAt)
        ? rawUpdatedAt
        : null;
    const row: PlannedMaster = {
      id,
      modelKey,
      name,
      categorySlug,
      rowsBefore,
      rowsAfter: countSpecRows(specifications),
      updatedAt,
      plan: effective,
      keptUnsanitized,
      ...(blocked ? { note: 'custom_fields is not an object; left alone' } : {}),
      specifications,
    };
    thin.push(row);
    if (addKeys.length > 0) planned.push(row);
  }
  return { planned, thin };
}

export interface CategorySummary {
  readonly category: string;
  readonly thin: number;
  readonly changed: number;
  readonly reach3: number;
  readonly stillThin: number;
}

export function summarizeByCategory(thin: readonly PlannedMaster[]): CategorySummary[] {
  const safeThin = denseArrayElements<PlannedMaster>(thin, MAX_CATALOG_ARRAY_ITEMS, true);
  const by = new Map<string, { thin: number; changed: number; reach3: number }>();
  for (const t of safeThin) {
    if (!isPlainRecord(t)) continue;
    const categorySlug = readOwnString(t, 'categorySlug');
    if (!categorySlug || isUnsafeObjectKey(categorySlug)) continue;
    const rawPlan = readOwnPropStrict(t, 'plan');
    const rawRowsAfter = readOwnPropStrict(t, 'rowsAfter');
    if (rawPlan === OWN_PROP_THREW || rawRowsAfter === OWN_PROP_THREW) continue;
    const rawAdd = isPlainRecord(rawPlan) ? readOwnPropStrict(rawPlan, 'add') : undefined;
    if (rawAdd === OWN_PROP_THREW) continue;

    const s = by.get(categorySlug) ?? { thin: 0, changed: 0, reach3: 0 };
    s.thin++;
    if (isPlainRecord(rawAdd) && ownSafeKeys(rawAdd).length > 0) s.changed++;
    if (
      typeof rawRowsAfter === 'number' &&
      Number.isFinite(rawRowsAfter) &&
      rawRowsAfter >= MIN_SPEC_ROWS
    ) {
      s.reach3++;
    }
    by.set(categorySlug, s);
  }
  return [...by.entries()]
    .map(([category, s]) => ({ category, ...s, stillThin: s.thin - s.reach3 }))
    .sort((a, b) => b.thin - a.thin);
}

async function fetchCatalogByKey<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  key: string,
  refine: (query: unknown) => unknown = query => query
): Promise<T[]> {
  const rawTable = typeof table === 'string' ? table.trim() : '';
  if (!rawTable || /[\s\p{Cc}]/u.test(rawTable) || isUnsafeObjectKey(rawTable)) {
    throw new Error('fetchCatalogByKey: table must be a non-empty table name');
  }
  const safeKey = typeof key === 'string' ? key.trim() : '';
  if (!safeKey || /[\s\p{Cc}]/u.test(safeKey) || isUnsafeObjectKey(safeKey)) {
    throw new Error(`${rawTable}: key must be a non-empty column name`);
  }
  if (typeof columns !== 'string' || !columns.trim() || /\p{Cc}/u.test(columns)) {
    throw new Error(`${rawTable}: columns must be a non-empty string`);
  }
  if (typeof refine !== 'function') {
    throw new Error(`${rawTable}: refine must be a function`);
  }

  const out: T[] = [];
  const seenCursors = new Set<string>();
  let totalRawRows = 0;
  let last: string | null = null;

  for (;;) {
    const tableBuilder = callClientMethod(supabase, 'from', rawTable);
    const selected = callClientMethod(tableBuilder, 'select', columns);
    const refined = refine(selected);
    const gtQuery = last !== null ? callClientMethod(refined, 'gt', safeKey, last) : refined;
    const ordered = callClientMethod(gtQuery, 'order', safeKey);
    const limited = callClientMethod(ordered, 'limit', PAGE_ROWS);
    const { raw: rawRes } = await awaitQueryResult(limited);
    const { data, errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null) {
      throw new Error(`Failed to read ${rawTable}: ${errorMessage}`);
    }
    const arrayErr = validateSupabaseDataArray(data);
    if (arrayErr !== null) {
      throw new Error(`Failed to read ${rawTable}: ${arrayErr}`);
    }
    const rawRows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
    if (rawRows.length === 0) {
      return out;
    }
    totalRawRows += rawRows.length;
    if (totalRawRows > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of rawRows) {
      if (isPlainRecord(row)) {
        out.push(row as T);
      }
    }
    let nextCursor = '';
    for (let i = rawRows.length - 1; i >= 0; i -= 1) {
      const candidate = rawRows[i];
      if (!isPlainRecord(candidate)) continue;
      const rawCursor = readOwnPropStrict(candidate, safeKey);
      if (rawCursor === OWN_PROP_THREW) continue;
      if (
        typeof rawCursor === 'string' &&
        rawCursor.trim().length > 0 &&
        !/\p{Cc}/u.test(rawCursor) &&
        !isUnsafeObjectKey(rawCursor)
      ) {
        nextCursor = rawCursor;
        break;
      }
      if (typeof rawCursor === 'number' && Number.isFinite(rawCursor)) {
        nextCursor = String(rawCursor);
        break;
      }
    }
    if (!nextCursor) {
      throw new Error(`${rawTable}: missing key "${safeKey}" on page tail row`);
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(
        `${rawTable}: keyset cursor "${safeKey}" did not advance past "${nextCursor}"`
      );
    }
    seenCursors.add(nextCursor);
    last = nextCursor;
  }
}

async function readMasters(supabase: RateSupabaseClient): Promise<MasterRow[]> {
  const slugs = Object.keys(GAP_FILL_KEYS_BY_CATEGORY);
  const catTable = callClientMethod(supabase, 'from', 'categories');
  const catSelect = callClientMethod(catTable, 'select', 'id, slug');
  const catIn = callClientMethod(catSelect, 'in', 'slug', slugs);
  const { raw: catRes } = await awaitQueryResult(catIn);
  const { data: rawCats, errorMessage: catErr } = readSupabaseResponse(catRes);
  if (catErr !== null) throw new Error(`Failed to read categories: ${catErr}`);
  const catArrayErr = validateSupabaseDataArray(rawCats);
  if (catArrayErr !== null) throw new Error(`Failed to read categories: ${catArrayErr}`);
  const cats = sanitizePlainRows<{ id?: unknown; slug?: unknown }>(rawCats);
  const slugById = new Map<string, string>();
  for (const c of cats) {
    const id = readOwnNonEmptyId(c, 'id');
    const slug = readOwnString(c, 'slug');
    if (!id || slug === null || isUnsafeObjectKey(slug)) continue;
    slugById.set(id, slug);
  }
  if (slugById.size === 0) return [];
  const categoryIds = [...slugById.keys()];
  const rows = await fetchCatalogByKey<Record<string, unknown>>(
    supabase,
    'master_products',
    'id, model_key, name, category_id, key_specs, specifications, metadata, updated_at',
    'id',
    q =>
      callClientMethod(
        callClientMethod(q, 'eq', 'status', 'published'),
        'in',
        'category_id',
        categoryIds
      )
  );
  const out: MasterRow[] = [];
  for (const r of rows) {
    const id = readOwnNonEmptyId(r, 'id');
    const modelKey = readOwnNonEmptyId(r, 'model_key');
    const rawName = readOwnPropStrict(r, 'name');
    const catId = readOwnNonEmptyId(r, 'category_id');
    const rawKeySpecs = readOwnPropStrict(r, 'key_specs');
    const rawSpecs = readOwnPropStrict(r, 'specifications');
    const rawMeta = readOwnPropStrict(r, 'metadata');
    const rawUpdatedAt = readOwnPropStrict(r, 'updated_at');
    if (
      !id ||
      !modelKey ||
      rawName === OWN_PROP_THREW ||
      typeof rawName !== 'string' ||
      rawKeySpecs === OWN_PROP_THREW ||
      rawSpecs === OWN_PROP_THREW ||
      rawMeta === OWN_PROP_THREW ||
      rawUpdatedAt === OWN_PROP_THREW
    ) {
      continue;
    }
    out.push({
      id,
      model_key: modelKey,
      name: rawName,
      categorySlug: catId ? (slugById.get(catId) ?? '') : '',
      key_specs: rawKeySpecs,
      specifications: rawSpecs,
      metadata: rawMeta,
      updatedAt: typeof rawUpdatedAt === 'string' ? rawUpdatedAt : null,
    });
  }
  return out;
}

async function readListings(
  supabase: RateSupabaseClient,
  masterIds: readonly string[]
): Promise<Map<string, GapListing[]>> {
  const safeIds = denseArrayElements<string>(masterIds, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    (id): id is string =>
      typeof id === 'string' &&
      id.trim().length > 0 &&
      !/\p{Cc}/u.test(id) &&
      !isUnsafeObjectKey(id)
  );
  const out = new Map<string, GapListing[]>();
  let totalRows = 0;
  for (let i = 0; i < safeIds.length; i += LISTING_CHUNK) {
    const chunk = safeIds.slice(i, i + LISTING_CHUNK);
    const rows = await fetchCatalogByKey<Record<string, unknown>>(
      supabase,
      'products',
      'id, cluster_id, title, metadata, attributes',
      'id',
      q => callClientMethod(q, 'in', 'cluster_id', chunk)
    );
    totalRows += rows.length;
    if (totalRows > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const r of rows) {
      const clusterId = readOwnNonEmptyId(r, 'cluster_id');
      if (!clusterId) continue;
      const rawTitle = readOwnPropStrict(r, 'title');
      const rawMeta = readOwnPropStrict(r, 'metadata');
      const rawAttrs = readOwnPropStrict(r, 'attributes');
      if (
        rawTitle === OWN_PROP_THREW ||
        rawMeta === OWN_PROP_THREW ||
        rawAttrs === OWN_PROP_THREW
      ) {
        continue;
      }
      const list = out.get(clusterId) ?? [];
      list.push({
        title: typeof rawTitle === 'string' ? rawTitle : null,
        metadata: isPlainRecord(rawMeta) ? copyOwnPlainTree(rawMeta) : null,
        attributes: Array.isArray(rawAttrs) ? copyOwnPlainTree(rawAttrs) : null,
      });
      out.set(clusterId, list);
    }
  }
  return out;
}

function normalizeBackfillArgs(rawArgs: unknown): BackfillCustomFieldsArgs {
  if (!isPlainRecord(rawArgs)) {
    throw new Error('runBackfillCustomFields requires a plain args object.');
  }
  const rawApply = readOwnPropStrict(rawArgs, 'apply');
  const rawOnly = readOwnPropStrict(rawArgs, 'only');
  const rawExpect = readOwnPropStrict(rawArgs, 'expect');
  const rawNonThin = readOwnPropStrict(rawArgs, 'includeNonThin');
  if (
    rawApply === OWN_PROP_THREW ||
    rawOnly === OWN_PROP_THREW ||
    rawExpect === OWN_PROP_THREW ||
    rawNonThin === OWN_PROP_THREW
  ) {
    throw new Error('runBackfillCustomFields could not read args properties.');
  }
  const apply = rawApply === true;
  let only: string[] | undefined;
  if (rawOnly !== undefined) {
    if (!Array.isArray(rawOnly)) {
      throw new Error('--only needs a comma-separated list of model_keys');
    }
    const denseOnly = denseArrayElements<unknown>(rawOnly, MAX_CATALOG_ARRAY_ITEMS, true);
    const cleanOnly: string[] = [];
    for (const item of denseOnly) {
      if (typeof item !== 'string') {
        throw new Error('--only needs a comma-separated list of model_keys');
      }
      const trimmed = item.trim();
      if (!trimmed || /[\s\p{Cc}]/u.test(trimmed) || isUnsafeObjectKey(trimmed)) {
        throw new Error('--only needs a comma-separated list of model_keys');
      }
      if (!cleanOnly.includes(trimmed)) {
        cleanOnly.push(trimmed);
      }
    }
    only = cleanOnly;
  }
  let expect: number | undefined;
  if (rawExpect !== undefined) {
    if (typeof rawExpect !== 'number' || !Number.isSafeInteger(rawExpect) || rawExpect < 0) {
      throw new Error('--expect needs a whole number');
    }
    expect = rawExpect;
  }
  const includeNonThin = rawNonThin === true;
  if (includeNonThin && only === undefined) {
    throw new Error(
      '--include-non-thin needs --only <model_key,...>: it never widens an unscoped run'
    );
  }
  return {
    apply,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(includeNonThin ? { includeNonThin } : {}),
  };
}

export async function runBackfillCustomFieldsWith(
  supabase: RateSupabaseClient,
  args: BackfillCustomFieldsArgs
): Promise<number> {
  const safeArgs = normalizeBackfillArgs(args);
  const apply = ownProp(safeArgs, 'apply') === true;
  const only = ownProp(safeArgs, 'only') as readonly string[] | undefined;
  const expect = ownProp(safeArgs, 'expect') as number | undefined;
  const includeNonThin = ownProp(safeArgs, 'includeNonThin') === true;
  const masters = await readMasters(supabase);
  const onlySet = only ? new Set(only) : undefined;
  const scoped = onlySet ? masters.filter(m => onlySet.has(m.model_key)) : masters;
  if (only) {
    const found = new Set(masters.map(m => m.model_key));
    const missing = only.filter(k => !found.has(k));
    if (missing.length > 0) {
      throw new Error(
        `--only names no published master in these categories: ${await listKeysWithRenames(supabase, missing)}`
      );
    }
  }
  const listings = await readListings(
    supabase,
    scoped.map(m => m.id)
  );
  const { planned, thin } = planBackfill(scoped, listings, only, { includeNonThin });

  for (const s of summarizeByCategory(thin)) {
    logger.info(
      'backfill_custom_fields.category',
      `${s.category}: thin ${s.thin}, changed ${s.changed}, reach ${MIN_SPEC_ROWS}+ rows ${s.reach3}, still thin ${s.stillThin}`,
      { ...s }
    );
  }
  for (const t of thin) {
    const note = readOwnString(t, 'note');
    if (t.keptUnsanitized.length > 0 || note) {
      logger.warn(
        'backfill_custom_fields.kept_entries',
        `${t.modelKey}: ${note ?? `keeps ${t.keptUnsanitized.length} stored custom_fields entr(ies) the sanitizer would drop: ${t.keptUnsanitized.join(', ')}`}`
      );
    }
  }
  for (const p of planned) {
    logger.info(
      'backfill_custom_fields.master',
      `${p.modelKey}: ${p.rowsBefore} -> ${p.rowsAfter} rows, adds ${JSON.stringify(p.plan.add)}`,
      { modelKey: p.modelKey, sources: p.plan.sources }
    );
  }

  const pin = onlyHint(planned.map(p => p.modelKey));
  if (pin !== null) logger.info('backfill_custom_fields.only', `To pin this plan: ${pin}`);

  if (expect !== undefined && planned.length !== expect) {
    const message = `the plan changes ${planned.length} master(s), not the expected ${expect}`;
    if (apply) throw new Error(`Stopping before any write: ${message}`);
    logger.warn('backfill_custom_fields.expect_mismatch', `DRY-RUN: ${message}`);
  }
  if (!apply) {
    logger.info(
      'backfill_custom_fields.dry_run',
      `DRY-RUN: ${planned.length} master(s) would change; nothing written. Re-run with --apply --expect ${planned.length} to write.`
    );
    return planned.length;
  }
  const { updated, changed } = await applyPlanned(supabase as unknown as MasterWriter, planned);
  if (changed.length > 0) {
    logger.warn(
      'backfill_custom_fields.skipped_changed',
      `SKIPPED ${changed.length} master(s) changed since they were read: ${changed.join(', ')}. Re-run the dry run to plan them again.`
    );
  }
  logger.info(
    'backfill_custom_fields.applied',
    `UPDATED ${updated} master(s); skipped ${changed.length} changed since read.`
  );
  return updated;
}

export async function runBackfillCustomFields(args: BackfillCustomFieldsArgs): Promise<number> {
  const safeArgs = normalizeBackfillArgs(args);
  const { createClient } = await import('@supabase/supabase-js');
  const rawUrl =
    readEnvString(process.env, 'SUPABASE_URL') ||
    readEnvString(process.env, 'NEXT_PUBLIC_SUPABASE_URL');
  const key = (
    readEnvString(process.env, 'SUPABASE_SECRET_KEY') || readEnvString(process.env, 'SUPABASE_KEY')
  ).trim();
  if (!rawUrl.trim() || !key || /\p{Cc}/u.test(key)) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const supabase = scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
  return runBackfillCustomFieldsWith(supabase, safeArgs);
}

interface UpdateChain {
  eq(column: string, value: string): UpdateChain;
  is(column: string, value: null): UpdateChain;
  select(columns: string): PromiseLike<{
    data: readonly unknown[] | null;
    error: { message: string } | null;
  }>;
}

/** The slice of the Supabase client the write needs (a test passes a fake). */
export interface MasterWriter {
  from(table: 'master_products'): { update(values: Record<string, unknown>): UpdateChain };
}

/**
 * Writes one master's specs only while the row still has the `updated_at` it was read with
 * (the table's trigger moves it on every update), so a change made after the read is never
 * overwritten from the stale snapshot. 'changed' means the row no longer matched: no write.
 */
export async function updateMasterIfUnchanged(
  writer: MasterWriter,
  p: Pick<PlannedMaster, 'id' | 'modelKey' | 'updatedAt' | 'specifications'>
): Promise<'updated' | 'changed'> {
  if (!isPlainRecord(p)) {
    throw new Error('updateMasterIfUnchanged requires a plain planned master record.');
  }
  const id = readOwnNonEmptyId(p, 'id');
  const modelKey = readOwnNonEmptyId(p, 'modelKey') ?? readOwnString(p, 'modelKey');
  const rawUpdatedAt = readOwnPropStrict(p, 'updatedAt');
  const rawSpecs = readOwnPropStrict(p, 'specifications');
  if (
    !id ||
    !modelKey ||
    !/\S/.test(modelKey) ||
    /\p{Cc}/u.test(modelKey) ||
    rawUpdatedAt === OWN_PROP_THREW ||
    rawSpecs === OWN_PROP_THREW ||
    !isPlainRecord(rawSpecs)
  ) {
    throw new Error('updateMasterIfUnchanged received invalid master update payload.');
  }
  const safeSpecs = copyOwnPlainTree(rawSpecs);
  if (!isPlainRecord(safeSpecs)) {
    throw new Error('updateMasterIfUnchanged received invalid specifications.');
  }
  const updatedAt =
    typeof rawUpdatedAt === 'string' && rawUpdatedAt.trim() && !/\p{Cc}/u.test(rawUpdatedAt)
      ? rawUpdatedAt
      : null;

  const table = callClientMethod(writer, 'from', 'master_products');
  const base = callClientMethod(table, 'update', { specifications: safeSpecs });
  const byId = callClientMethod(base, 'eq', 'id', id);
  const guarded = updatedAt
    ? callClientMethod(byId, 'eq', 'updated_at', updatedAt)
    : callClientMethod(byId, 'is', 'updated_at', null);
  const selectOp = callClientMethod(guarded, 'select', 'id');
  const { raw: rawRes } = await awaitQueryResult(selectOp);
  const { data, errorMessage } = readSupabaseResponse(rawRes);
  if (errorMessage !== null) {
    throw new Error(`Failed to update specs of ${sanitizeControlText(modelKey)}: ${errorMessage}`);
  }
  const arrayErr = validateSupabaseDataArray(data);
  if (arrayErr !== null) {
    throw new Error(`Failed to update specs of ${sanitizeControlText(modelKey)}: ${arrayErr}`);
  }
  const rows = denseArrayElements(data, MAX_CATALOG_ARRAY_ITEMS, true).filter(isPlainRecord);
  if (rows.length > 1) {
    throw new Error(
      `Failed to update specs of ${sanitizeControlText(modelKey)}: expected at most 1 updated row, got ${rows.length}`
    );
  }
  return rows.length === 1 ? 'updated' : 'changed';
}

export async function applyPlanned(
  writer: MasterWriter,
  planned: readonly PlannedMaster[]
): Promise<{ updated: number; changed: string[] }> {
  const safePlanned = denseArrayElements<PlannedMaster>(planned, MAX_CATALOG_ARRAY_ITEMS, true);
  let updated = 0;
  const changed: string[] = [];
  for (const p of safePlanned) {
    if (!isPlainRecord(p)) continue;
    const modelKey = readOwnNonEmptyId(p, 'modelKey') ?? readOwnString(p, 'modelKey');
    if ((await updateMasterIfUnchanged(writer, p)) === 'updated') updated++;
    else if (modelKey !== null) changed.push(modelKey);
  }
  return { updated, changed };
}

export async function runBackfillCustomFieldsCli(
  argv: readonly string[],
  run: (args: BackfillCustomFieldsArgs) => Promise<number> = runBackfillCustomFields
): Promise<number> {
  const parsed = parseBackfillCustomFieldsArgs(argv);
  const runFn = typeof run === 'function' ? run : runBackfillCustomFields;
  return runFn(parsed);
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
  const rawArgv = Array.isArray(process.argv) ? process.argv : [];
  void runBackfillCustomFieldsCli(rawArgv.slice(2)).catch((err: unknown) => {
    const rawMsg = err instanceof Error ? err.message : String(err);
    logger.error(
      'backfill_custom_fields.fatal',
      `Custom-field backfill failed: ${sanitizeControlText(rawMsg)}`
    );
    process.exit(1);
  });
}
