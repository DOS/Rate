/**
 * Dedicated Spec-Only Catalog Backfill & Cloud Spec Audit Job (Audit T2)
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/backfill-specs.ts              (Dry-run + audit, zero DB writes)
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/backfill-specs.ts --apply      (Apply spec updates to rate.master_products)
 *   An unscoped run updates masters only: a seed with no master row is skipped with a
 *   warning, never inserted. A new seed goes in through the scoped insert below
 *   (DOS/Rate#1739).
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/backfill-specs.ts --audit-only (Read-only Field Group audit)
 *
 * Scoped run (DOS/Rate#1464), for an approved fix of named masters only:
 *   ... backfill-specs.ts --only <model_key,...>                  (Dry-run: per-row field diff + planned count)
 *   ... backfill-specs.ts --only <model_key,...> --apply --expect <n>
 *   --only <keys>  Plans and writes only these model_keys: each is a seed or a canonical
 *                  entry (CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY, DOS/Rate#1804). No other seed
 *                  or canonical master is inserted or updated, no AI master and no rate.items
 *                  row is touched. A key that is neither fails before any database read. A
 *                  canonical key is planned, diffed and counted like a seed, and is never
 *                  inserted: with no master row it stops an --apply (even with
 *                  --insert-missing) before any write.
 *   --expect <n>   With --apply, stops before the first write unless the plan updates or
 *                  inserts exactly n masters. A dry run logs whether the plan matches.
 *   --expect-inserts <n>  Optional, like --expect for the inserts alone, so a row that appears
 *                  between the dry run and the apply cannot pass as an update (DOS/Rate#1739).
 *   A scoped run only updates existing masters: a named key with no master row stops an
 *   --apply before any write (a dry run warns). Any unknown argument, `--flag=value` or a
 *   repeated flag fails. None of --apply, --only, --expect, --expect-inserts or
 *   --insert-missing combines with --audit-only. The read-only catalog
 *   audit still runs at the end over the whole catalog, but only a master the run names can
 *   fail it: an unrelated master's failure is logged as a warning (DOS/Rate#1910). The
 *   unscoped run and --audit-only still fail on any master.
 *
 * Scoped insert (DOS/Rate#1737), for an approved new seed (a model with no master yet):
 *   ... backfill-specs.ts --only <model_key,...> --insert-missing                (Dry-run)
 *   ... backfill-specs.ts --only <model_key,...> --insert-missing --apply --expect <n> --expect-inserts <i>
 *   --insert-missing  A named key with no master row is inserted as a draft master instead of
 *                     stopping the run; named keys that have a row are updated as usual. It
 *                     needs --only, and with --apply also --expect, so the plan (inserts plus
 *                     updates) is checked before the first write. A seed slug held by
 *                     another master stops the run before any write. The job writes no
 *                     rate.items row (a database master trigger may create a draft Item where
 *                     the Item model is deployed), and the draft master stays unpublished
 *                     until someone publishes it.
 *
 * Safety invariant:
 * - Dry-run by default (`apply = false`): never mutates `rate.master_products` unless `--apply` is passed.
 * - Inserts a master only for a seed named with `--only ... --insert-missing` (DOS/Rate#1739).
 * - Never writes listings (`rate.products`), merchants, reviews, price_history, or fabricated scores.
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { ProductSpecificationsSchema, type ProductSpecifications } from '@repo/shared-data';
import { getCategorySpecTemplate, RATING_DEVICE_CATEGORIES } from '@repo/shared-data/rules';
import { AiSpecEnricher, mergeProductSpecifications } from '../ai-spec-enricher.js';
import { fetchByKey, resolveBackfillSupabaseTarget } from '../paging.js';
import {
  CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY,
  FLAGSHIP_DEVICES_TO_SEED,
  flagshipSeedsByItem,
  type FlagshipDeviceSeed,
  type FlagshipItemSeed,
} from '../flagship-seed-data.js';
import { withoutRetractedSpecs } from '../spec-retraction.js';

export { withoutRetractedSpecs };
import type { ItemModelMode } from '../item-model-flag.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('BackfillSpecsJob');

const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_CLI_ARG_LENGTH = 65_536;
const MAX_SPEC_OBJECT_KEYS = 1_000;
const MAX_SPEC_TREE_NODES = 10_000;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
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

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isValidArrayIndex(key: string): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const n = Number(key);
  return Number.isSafeInteger(n) && n >= 0 && n < 0xffff_ffff;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function sanitizeUtf16(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i]!;
    }
  }
  return out;
}

function safeTruncateUtf16(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function normalizeFiniteNumber(value: number): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  return Object.is(value, -0) ? 0 : value;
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

function isEnvRecord(value: unknown): value is Record<string, string | undefined> {
  if (isPlainRecord(value)) {
    return true;
  }
  try {
    return typeof process !== 'undefined' && value === process.env;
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

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string') return null;
  if (
    !value.trim() ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value) ||
    isUnsafeObjectKey(value)
  ) {
    return null;
  }
  return value;
}

function readEnvString(env: unknown, key: string): string {
  if (!isEnvRecord(env)) return '';
  const value = ownProp(env, key);
  return typeof value === 'string' ? value : '';
}

function ownSafeKeys(obj: unknown, maxKeys = MAX_SPEC_OBJECT_KEYS): string[] {
  if (!isPlainRecord(obj)) return [];
  try {
    const keys = Object.keys(obj);
    const out: string[] = [];
    for (const key of keys) {
      if (isUnsafeObjectKey(key)) continue;
      out.push(key);
      if (out.length >= maxKeys) break;
    }
    return out;
  } catch {
    return [];
  }
}

function clonePlainRecordSafe(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ownSafeKeys(obj)) {
    const val = readOwnPropStrict(obj, key);
    if (val !== OWN_PROP_THREW && val !== undefined) {
      defineOwnDataProperty(out, key, val);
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
  if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) || rawLength <= 0) {
    return [];
  }
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(value);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const key of rawKeys) {
    if (out.length >= safeMax) break;
    if (!isValidArrayIndex(key)) continue;
    const idx = Number(key);
    if (idx >= rawLength) continue;
    try {
      out.push(value[idx] as T);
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
    const cleaned = safeTruncateUtf16(
      stripKeySpecControlChars(sanitizeUtf16(rawError)).trim(),
      500
    );
    return cleaned || 'unknown error';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const msg = readOwnPropStrict(rawError, 'message');
  if (typeof msg === 'string') {
    const cleaned = safeTruncateUtf16(stripKeySpecControlChars(sanitizeUtf16(msg)).trim(), 500);
    return cleaned || 'unknown error';
  }
  return 'unknown error';
}

function readSupabaseResponse(raw: unknown): {
  data: unknown;
  errorMessage: string | null;
} {
  if (typeof raw !== 'object' || raw === null || safeIsArray(raw)) {
    return { data: null, errorMessage: null };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  const errorMessage = readSupabaseErrorMessage(rawError);
  const rawData = readOwnPropStrict(raw, 'data');
  const data = rawData === OWN_PROP_THREW || rawData === undefined ? null : rawData;
  return {
    data,
    errorMessage,
  };
}

function isSafeSpecPath(path: unknown): path is string {
  if (
    typeof path !== 'string' ||
    !path ||
    path.length > 256 ||
    /\p{Cc}/u.test(path) ||
    hasLoneSurrogate(path)
  ) {
    return false;
  }
  const parts = path.split('.');
  return parts.length <= 4 && !parts.some(p => isUnsafeObjectKey(p));
}

function readRetractSpecFields(obj: unknown): readonly string[] | undefined {
  const raw = ownProp(obj, 'retract_spec_fields');
  if (!safeIsArray(raw)) return undefined;
  return denseArrayElements<string>(raw, MAX_DENSE_ARRAY_ITEMS).filter(isSafeSpecPath);
}

function copyOwnPlainTree(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
  budget: { remaining: number } = { remaining: MAX_SPEC_TREE_NODES }
): unknown {
  if (depth > 8 || value === null || value === undefined || budget.remaining <= 0) return undefined;
  if (typeof value !== 'object') {
    if (typeof value === 'number') return normalizeFiniteNumber(value);
    if (typeof value === 'string') return sanitizeUtf16(value);
    return value;
  }
  if (seen.has(value)) return undefined;
  budget.remaining -= 1;
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      const items = denseArrayElements(value, MAX_DENSE_ARRAY_ITEMS);
      const out: unknown[] = [];
      for (const item of items) {
        if (budget.remaining <= 0) break;
        out.push(copyOwnPlainTree(item, depth + 1, seen, budget));
      }
      return out;
    }
    if (!isPlainRecord(value)) return undefined;
    const out: Record<string, unknown> = {};
    for (const key of ownSafeKeys(value)) {
      if (budget.remaining <= 0) break;
      const prop = readOwnPropStrict(value, key);
      if (prop === OWN_PROP_THREW) {
        return undefined;
      }
      defineOwnDataProperty(out, key, copyOwnPlainTree(prop, depth + 1, seen, budget));
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function safeJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

export const REQUIRED_10_SPEC_GROUPS = [
  'availability',
  'design',
  'display',
  'hardware',
  'battery',
  'camera',
  'connectivity',
  'cellular',
  'multimedia',
  'regulatory',
] as const;

/**
 * The spec groups a master must carry: all 10, less the groups its category's spec template
 * removes (a watch has no camera; earbuds have no display, camera or cellular). The importer
 * stores a new master through that template, so an auto-created watch or earbuds master
 * never has those groups and would fail an audit of all 10 (DOS/Rate#1792). A category the
 * templates do not know, or none, keeps all 10.
 */
export function requiredSpecGroups(
  categorySlug: unknown
): ReadonlyArray<(typeof REQUIRED_10_SPEC_GROUPS)[number]> {
  const safeSlug =
    typeof categorySlug === 'string' &&
    categorySlug.length <= 200 &&
    !/\p{Cc}/u.test(categorySlug) &&
    !hasLoneSurrogate(categorySlug) &&
    !isUnsafeObjectKey(categorySlug.trim())
      ? categorySlug
      : undefined;
  const template = getCategorySpecTemplate(safeSlug);
  const groupSet = new Set(denseArrayElements<string>(ownProp(template, 'groups')));
  return REQUIRED_10_SPEC_GROUPS.filter(group => groupSet.has(group));
}

const DEVICE_AUDIT_CATEGORIES: ReadonlySet<string> = new Set(RATING_DEVICE_CATEGORIES);

/**
 * The spec groups the catalog audit requires of a master (DOS/Rate#1910). A device category
 * (`RATING_DEVICE_CATEGORIES`: phones, tablets, laptops, watches, earbuds) keeps
 * `requiredSpecGroups`, and so does a master with no category or one the spec templates do
 * not know (all 10, as before). A category with a template of its own that is not a device
 * (TVs, home appliances, bank savings, internet plans, places, ...) requires none: its
 * catalog is not built from device spec sheets, so its template lists the groups its page
 * may show, not groups every master must carry. Such a master still goes through the schema
 * and camera checks. A new device category must join `RATING_DEVICE_CATEGORIES`, or its
 * masters are not held to any group: spec-audit-categories-1910.test.ts fails on a template
 * category that is neither a device nor a known non-device.
 */
export function auditedSpecGroups(
  categorySlug: unknown
): ReadonlyArray<(typeof REQUIRED_10_SPEC_GROUPS)[number]> {
  const rawSlug =
    typeof categorySlug === 'string' &&
    categorySlug.length <= 200 &&
    !/\p{Cc}/u.test(categorySlug) &&
    !hasLoneSurrogate(categorySlug)
      ? categorySlug.trim().toLowerCase()
      : '';
  const slug = rawSlug && !isUnsafeObjectKey(rawSlug) ? rawSlug : '';
  if (DEVICE_AUDIT_CATEGORIES.has(slug)) return requiredSpecGroups(slug);
  const hasOwnTemplate =
    slug !== '' && getCategorySpecTemplate(slug) !== getCategorySpecTemplate(undefined);
  return hasOwnTemplate ? [] : requiredSpecGroups(slug);
}

export interface BackfillSpecsOptions {
  readonly apply?: boolean;
  /**
   * `--only`: the seed or canonical `model_key`s to update. Nothing else is inserted or
   * updated: no other seed or canonical master, no AI master, no `rate.items` row. A key
   * that is neither a seed nor a canonical entry is an error before any read; a key with no
   * master row stops an apply before any write (a canonical key even with `insertMissing`).
   */
  readonly only?: readonly string[];
  /**
   * `--expect`: the number of masters the plan must update or insert. With `apply`, a plan
   * of any other size stops before the first write; a dry run only reports the comparison.
   */
  readonly expect?: number;
  /**
   * `--expect-inserts`: the number of masters the plan must insert, checked like `expect`.
   * Optional; it tells an insert from an update, which `expect` alone does not.
   */
  readonly expectInserts?: number;
  /**
   * `--insert-missing` (with `only`): a named key with no master row is inserted as a draft
   * instead of stopping the run. With `apply`, `expect` is required.
   */
  readonly insertMissing?: boolean;
}

export interface BackfillSpecsResult {
  readonly apply: boolean;
  /** Masters the plan updates or inserts (seeds, canonical entries, AI candidates). */
  readonly planned: number;
  readonly catalogUpdated: number;
  readonly catalogInserted: number;
  /** Seeds with no master row that an unscoped run left out (it never inserts). */
  readonly insertsSkipped: number;
  /** Items whose specs the seeds set (RATE_ITEM_MODEL on only; 0 otherwise). */
  readonly itemsUpdated: number;
  readonly skipped: number;
  /** Masters whose planned write changes no field: neither counted nor written (DOS/Rate#2461). */
  readonly noop: number;
  readonly totalAudited: number;
}

/** Item specs carry no storage or RAM: those are per variant (design doc 4.1). */
export function withoutVariantSpecs(specs: ProductSpecifications): ProductSpecifications {
  if (!isPlainRecord(specs)) return {};
  const out = clonePlainRecordSafe(specs);
  const hardware = readOwnPropStrict(specs, 'hardware');
  if (hardware === OWN_PROP_THREW) {
    delete out.hardware;
    return out as ProductSpecifications;
  }
  if (!isPlainRecord(hardware)) {
    if (hardware !== undefined && hardware !== null) {
      delete out.hardware;
    }
    return out as ProductSpecifications;
  }
  const cleanHardware = clonePlainRecordSafe(hardware);
  delete cleanHardware.storage_gb;
  delete cleanHardware.ram_gb;
  defineOwnDataProperty(out, 'hardware', cleanHardware);
  return out as ProductSpecifications;
}

export function withoutVariantKeySpecs(keySpecs: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainRecord(keySpecs)) return {};
  const rest = clonePlainRecordSafe(keySpecs);
  delete rest.storage;
  delete rest.ram;
  return rest;
}

/**
 * Whether a value states nothing: null, undefined, a blank string, a non-finite number, an
 * empty list or an empty object. `false` and `0` are values (a Wi-Fi iPad has_5g `false`).
 */
export function isEmptySpecValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return sanitizeUtf16(value).trim().length === 0;
  if (typeof value === 'number') return !Number.isFinite(value);
  if (typeof value === 'function' || typeof value === 'symbol') return true;
  if (safeIsArray(value)) {
    let rawLength = 0;
    try {
      rawLength = value.length;
    } catch {
      return true;
    }
    if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) || rawLength <= 0) {
      return true;
    }
    let rawKeys: string[];
    try {
      rawKeys = Object.keys(value);
    } catch {
      return true;
    }
    for (const key of rawKeys) {
      if (isValidArrayIndex(key) && Number(key) < rawLength) {
        return false;
      }
    }
    return true;
  }
  if (typeof value === 'object') {
    if (!isPlainRecord(value)) return true;
    return ownSafeKeys(value, 1).length === 0;
  }
  return false;
}

/**
 * The payload minus every column whose new value is empty while the stored one is not: a
 * backfill fills, it never erases (DOS/Rate#2461). `updated_at` passes through.
 */
export function withoutEmptyOverwrites(
  stored: Record<string, unknown> | null | undefined,
  payload: Record<string, unknown>
): Record<string, unknown> {
  if (!isPlainRecord(payload)) return {};
  const safeStored = isPlainRecord(stored) ? stored : null;
  const out: Record<string, unknown> = {};
  for (const key of ownSafeKeys(payload)) {
    const value = readOwnPropStrict(payload, key);
    if (value === OWN_PROP_THREW) continue;
    const rawStored = safeStored ? readOwnPropStrict(safeStored, key) : undefined;
    const storedVal = rawStored === OWN_PROP_THREW ? undefined : rawStored;
    if (key !== 'updated_at' && isEmptySpecValue(value) && !isEmptySpecValue(storedVal)) {
      continue;
    }
    defineOwnDataProperty(out, key, value);
  }
  return out;
}

/** Two leaves are the same when both say nothing, or print the same (10.9 and "10.9"). */
function sameSpecLeaf(a: unknown, b: unknown): boolean {
  if (isEmptySpecValue(a) && isEmptySpecValue(b)) return true;
  if (
    (typeof a === 'number' || typeof a === 'string') &&
    (typeof b === 'number' || typeof b === 'string')
  ) {
    return String(a) === String(b);
  }
  const strA = safeJsonStringify(a);
  const strB = safeJsonStringify(b);
  if (strA === undefined || strB === undefined) {
    return Object.is(a, b);
  }
  return strA === strB;
}

/**
 * The leaf paths an update changes on a stored row, with their old and new values
 * ("specifications.battery.capacity_mah: 5200 -> 5000"), for the dry-run log. An empty list
 * means the update changes nothing: a `noop`, not an update (DOS/Rate#2461).
 */
export function specUpdateChanges(
  stored: Record<string, unknown> | null | undefined,
  update: Record<string, unknown>
): string[] {
  if (!isPlainRecord(update)) return [];
  const safeStored = isPlainRecord(stored) ? stored : null;
  const leaves = (
    value: unknown,
    path: string,
    out: Map<string, unknown>,
    depth = 0,
    seen: WeakSet<object> = new WeakSet<object>()
  ) => {
    if (out.size >= MAX_SPEC_TREE_NODES) return out;
    if (depth <= 16 && isPlainRecord(value)) {
      if (seen.has(value)) return out;
      seen.add(value);
      try {
        for (const k of ownSafeKeys(value)) {
          if (out.size >= MAX_SPEC_TREE_NODES) break;
          const v = readOwnPropStrict(value, k);
          if (v === OWN_PROP_THREW) continue;
          leaves(v, path ? `${path}.${k}` : k, out, depth + 1, seen);
        }
      } finally {
        seen.delete(value);
      }
    } else {
      out.set(path, value);
    }
    return out;
  };
  const before = new Map<string, unknown>();
  const after = new Map<string, unknown>();
  for (const key of ownSafeKeys(update)) {
    const updateVal = readOwnPropStrict(update, key);
    if (updateVal === OWN_PROP_THREW) continue;
    const rawStoredVal = safeStored ? readOwnPropStrict(safeStored, key) : undefined;
    const storedVal = rawStoredVal === OWN_PROP_THREW ? undefined : rawStoredVal;
    leaves(storedVal, key, before);
    leaves(updateVal, key, after);
  }
  const show = (v: unknown) =>
    v === undefined ? '(none)' : (safeJsonStringify(v) ?? '(unserializable)');
  const allPaths = new Set<string>();
  for (const p of before.keys()) allPaths.add(p);
  for (const p of after.keys()) allPaths.add(p);
  const changed: string[] = [];
  for (const path of allPaths) {
    if (!sameSpecLeaf(before.get(path), after.get(path))) {
      changed.push(path);
    }
  }
  changed.sort();
  return changed.map(path => `${path}: ${show(before.get(path))} -> ${show(after.get(path))}`);
}

/**
 * The spec columns a seed writes onto its existing master: specs and key specs merged into
 * the stored ones, minus the seed's retracted paths, and for a replaced seed its variant
 * name and value columns. Ensures no seed update keeps a retracted value.
 */
export function seedMasterSpecUpdate(
  existing: { specifications?: unknown; key_specs?: unknown } | null | undefined,
  seed: FlagshipDeviceSeed
): Record<string, unknown> {
  if (!isPlainRecord(seed)) {
    return { specifications: {}, key_specs: {} };
  }
  const safeExisting = isPlainRecord(existing) ? existing : null;
  const existingSpecs = safeExisting ? ownProp(safeExisting, 'specifications') : undefined;
  const existingKeySpecs = safeExisting ? ownProp(safeExisting, 'key_specs') : undefined;
  const seedSpecs = ownProp(seed, 'specifications');
  const seedColors = denseArrayElements<string>(
    ownProp(seed, 'colors'),
    MAX_DENSE_ARRAY_ITEMS
  ).filter((c): c is string => typeof c === 'string');
  const rawSeedKeySpecs = ownProp(seed, 'key_specs');
  const retractFields = readRetractSpecFields(seed);
  return {
    specifications: withoutRetractedSpecs(
      mergeProductSpecifications(existingSpecs, seedSpecs, seedColors),
      retractFields,
      'specifications'
    ),
    key_specs: withoutRetractedSpecs(
      mergeKeySpecs(existingKeySpecs, isPlainRecord(rawSeedKeySpecs) ? rawSeedKeySpecs : undefined),
      retractFields,
      'key_specs'
    ),
    // A replaced, unsourced seed's label ("16GB/256GB") and columns (RAM, battery, colours)
    // follow the new one, on both entry points.
    ...(retractFields
      ? {
          variant_name: ownProp(seed, 'variant_name'),
          description: ownProp(seed, 'description'),
          ram_gb: ownProp(seed, 'ram_gb'),
          storage_gb: ownProp(seed, 'storage_gb'),
          screen_size_inch: ownProp(seed, 'screen_size_inch'),
          battery_mah: ownProp(seed, 'battery_mah'),
          has_5g: ownProp(seed, 'has_5g'),
          colors: seedColors,
        }
      : {}),
  };
}

/**
 * Writes each seed Item's specs, key specs, description and images onto its `rate.items`
 * row (design doc 4.1, 5.3, DOS/Rate#1152). Variant-only fields (storage) stay on the
 * variants. Items are never created here: the M1 sync trigger and M2 backfill own that,
 * so an Item not found is skipped. Dry-run unless `apply` is true.
 */
export async function syncItemSeedSpecs(
  supabase: RateSupabaseClient,
  options: {
    apply?: boolean;
    seeds?: readonly FlagshipItemSeed[];
    itemModel?: ItemModelMode;
  } = {}
): Promise<{ updated: number; missing: string[] }> {
  const safeOptions = isPlainRecord(options) ? options : {};
  void ownProp(safeOptions, 'itemModel');
  const apply = ownProp(safeOptions, 'apply') === true;
  const rawSeeds = ownProp(safeOptions, 'seeds');
  const seeds =
    rawSeeds === undefined
      ? flagshipSeedsByItem()
      : denseArrayElements<FlagshipItemSeed>(rawSeeds, MAX_CATALOG_ARRAY_ITEMS, true);
  const missing: string[] = [];
  let updated = 0;
  for (const seed of seeds) {
    if (!isPlainRecord(seed)) continue;
    const itemKey = readOwnNonEmptyId(seed, 'itemKey');
    if (!itemKey) continue;
    const itemsTable = callClientMethod(supabase, 'from', 'items');
    const selected = callClientMethod(itemsTable, 'select', 'id, specifications, key_specs');
    const eqQuery = callClientMethod(selected, 'eq', 'item_key', itemKey);
    const maybeSingleOp = callClientMethod(eqQuery, 'maybeSingle');
    const lookupRes = await awaitQueryResult(maybeSingleOp);
    const { data: rawItem, errorMessage: lookupErr } = readSupabaseResponse(lookupRes);
    if (lookupErr !== null) {
      throw new Error(`Failed to look up Item ${itemKey}: ${lookupErr}`);
    }
    if (!isPlainRecord(rawItem)) {
      missing.push(itemKey);
      continue;
    }
    const rowId = readOwnNonEmptyId(rawItem, 'id');
    if (!rowId) {
      missing.push(itemKey);
      continue;
    }
    const retractFields = readRetractSpecFields(seed);
    const seedImages = denseArrayElements<string>(
      ownProp(seed, 'images'),
      MAX_DENSE_ARRAY_ITEMS
    ).filter((img): img is string => typeof img === 'string');
    const rawSeedKeySpecs = ownProp(seed, 'key_specs');
    const seedName = readOwnString(seed, 'name') ?? itemKey;
    if (apply) {
      const updatePayload = {
        description: ownProp(seed, 'description'),
        specifications: withoutRetractedSpecs(
          withoutVariantSpecs(
            mergeProductSpecifications(
              ownProp(rawItem, 'specifications'),
              ownProp(seed, 'specifications')
            )
          ),
          retractFields,
          'specifications'
        ),
        key_specs: withoutRetractedSpecs(
          withoutVariantKeySpecs(
            mergeKeySpecs(
              ownProp(rawItem, 'key_specs'),
              isPlainRecord(rawSeedKeySpecs) ? rawSeedKeySpecs : undefined
            )
          ),
          retractFields,
          'key_specs'
        ),
        ...(seedImages.length > 0 ? { images: seedImages, thumbnail: seedImages[0] } : {}),
        updated_at: new Date().toISOString(),
      };
      const updateTable = callClientMethod(supabase, 'from', 'items');
      const updateBuilder = callClientMethod(updateTable, 'update', updatePayload);
      const updateOp = callClientMethod(updateBuilder, 'eq', 'id', rowId);
      const updateRes = await awaitQueryResult(updateOp);
      const { errorMessage: upErr } = readSupabaseResponse(updateRes);
      if (upErr !== null) {
        throw new Error(`Failed to update Item specs of ${itemKey}: ${upErr}`);
      }
    }
    updated++;
    logger.info(
      'backfill.item_specs',
      `[Item Specs] ${seedName} (${itemKey}): ${apply ? 'UPDATED' : 'DRY-RUN WOULD UPDATE'}`,
      { itemKey, apply }
    );
  }
  if (missing.length > 0) {
    logger.warn('backfill.item_missing', `${missing.length} seed Item(s) have no rate.items row`, {
      missing,
    });
  }
  return { updated, missing };
}

/**
 * Whether `camera.rear_setup` declares a single rear camera ("Single Camera", the label the
 * normalizer gives a one-camera benchmark model) and no third or fourth camera contradicts
 * it. Such a device has no second camera to audit: the iPhone 16e has one camera on the
 * back (DOS/Rate#1718).
 */
export function hasSingleRearCamera(
  camera:
    { rear_setup?: unknown; third_camera?: unknown; fourth_camera?: unknown } | null | undefined
): boolean {
  if (!isPlainRecord(camera)) return false;
  const setup = ownProp(camera, 'rear_setup');
  if (
    typeof setup !== 'string' ||
    setup.length > 500 ||
    hasLoneSurrogate(setup) ||
    !/^single\b/i.test(setup.trim())
  ) {
    return false;
  }
  const filled = (v: unknown) =>
    typeof v === 'string' && v.length <= 2000 && !hasLoneSurrogate(v) && v.trim().length > 0;
  return !filled(ownProp(camera, 'third_camera')) && !filled(ownProp(camera, 'fourth_camera'));
}

/**
 * Whether the camera group states any rear camera (a rear setup label, or a main, second,
 * third or fourth camera). A group that states none (a watch or earbuds, a laptop with
 * only its webcam, a listing no source describes) has no rear camera to audit: the
 * importer writes no guessed camera (DOS/Rate#1787).
 */
export function statesRearCamera(
  camera:
    | {
        rear_setup?: unknown;
        main_camera?: unknown;
        second_camera?: unknown;
        third_camera?: unknown;
        fourth_camera?: unknown;
      }
    | null
    | undefined
): boolean {
  if (!isPlainRecord(camera)) return false;
  const filled = (v: unknown) =>
    typeof v === 'string' && v.length <= 2000 && !hasLoneSurrogate(v) && v.trim().length > 0;
  return (
    filled(ownProp(camera, 'rear_setup')) ||
    filled(ownProp(camera, 'main_camera')) ||
    filled(ownProp(camera, 'second_camera')) ||
    filled(ownProp(camera, 'third_camera')) ||
    filled(ownProp(camera, 'fourth_camera'))
  );
}

/**
 * Spec-only audit: every master product must carry the Field Groups its category requires
 * (`auditedSpecGroups`: all 10 for a device, less the ones its category does not have; none
 * for a non-device category). A master whose
 * camera group states a rear camera must carry the main camera, plus a second camera
 * unless `camera.rear_setup` declares a single rear camera.
 * Deliberately asserts nothing about offers, reviews or ratings.
 *
 * `scope` (a scoped `--only` run, DOS/Rate#1910): the whole catalog is still read and
 * checked, but only a master whose model_key is in `scope` fails the audit; the others'
 * failures are logged as a warning. A scoped run is the gate for the masters it names, and an
 * unrelated master (often another line's catalog) must not fail an approved fix; the
 * unscoped run and `--audit-only` still fail on any master.
 */
export async function auditMasterSpecs(
  supabase: RateSupabaseClient,
  options: { readonly scope?: Iterable<string> } = {}
): Promise<number> {
  const safeOptions = isPlainRecord(options) ? options : {};
  const rawScope = ownProp(safeOptions, 'scope');
  let scope: Set<string> | undefined;
  if (rawScope !== undefined) {
    let iteratorFn: unknown;
    try {
      iteratorFn =
        typeof rawScope === 'object' && rawScope !== null
          ? (rawScope as Iterable<unknown>)[Symbol.iterator]
          : undefined;
    } catch {
      iteratorFn = undefined;
    }
    if (typeof iteratorFn !== 'function') {
      throw new Error('auditMasterSpecs: options.scope must be an iterable of model keys');
    }
    const scopeItems = safeIsArray(rawScope)
      ? denseArrayElements(rawScope, MAX_CATALOG_ARRAY_ITEMS, true)
      : (() => {
          const items: unknown[] = [];
          for (const item of rawScope as Iterable<unknown>) {
            if (items.length >= MAX_CATALOG_ARRAY_ITEMS) {
              throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
            }
            items.push(item);
          }
          return items;
        })();
    scope = new Set(
      scopeItems.map(k =>
        typeof k === 'string' && !/\p{Cc}/u.test(k) && !hasLoneSurrogate(k) ? k.trim() : ''
      )
    );
  }
  // Paged by keyset: an unpaged read stops at PostgREST's 1000-row cap, and OFFSET
  // would skip or duplicate rows under concurrent crawl writes.
  const rows = sanitizePlainRows<{
    id: string;
    name: string;
    model_key: string;
    specifications?: ProductSpecifications | null;
  }>(
    await fetchByKey<{
      id: string;
      name: string;
      model_key: string;
      specifications?: ProductSpecifications | null;
    }>(supabase, 'master_products', 'id, name, model_key, specifications', 'id')
  );

  const failures: string[] = [];
  const outOfScopeFailures: string[] = [];
  for (const row of rows) {
    const rawModelKey = readOwnString(row, 'model_key');
    const inScope =
      scope === undefined ||
      (rawModelKey !== null &&
        !/\p{Cc}/u.test(rawModelKey) &&
        rawModelKey.trim().length > 0 &&
        scope.has(rawModelKey.trim()));
    const rowFailures = inScope ? failures : outOfScopeFailures;
    const rawName = readOwnString(row, 'name');
    const safeName =
      safeTruncateUtf16(
        stripKeySpecControlChars(sanitizeUtf16(rawName ?? ''))
          .replace(/\s+/g, ' ')
          .trim(),
        200
      ) || '(unnamed)';
    const safeModelKey =
      safeTruncateUtf16(
        stripKeySpecControlChars(sanitizeUtf16(rawModelKey ?? ''))
          .replace(/\s+/g, ' ')
          .trim(),
        160
      ) || '(no-key)';
    const label = `${safeName} (${safeModelKey})`;
    const rawSpecs = readOwnPropStrict(row, 'specifications');
    const cleanSpecs =
      rawSpecs === OWN_PROP_THREW || !isPlainRecord(rawSpecs)
        ? undefined
        : copyOwnPlainTree(rawSpecs);
    const specCheck = ProductSpecificationsSchema.safeParse(cleanSpecs);
    if (!specCheck.success) {
      rowFailures.push(`${label} failed ProductSpecificationsSchema validation`);
    }
    const specs = isPlainRecord(cleanSpecs) ? cleanSpecs : null;
    for (const grp of auditedSpecGroups(specs ? ownProp(specs, 'category_slug') : undefined)) {
      if (!specs || !ownProp(specs, grp)) {
        rowFailures.push(`${label} is missing specification group "${grp}"`);
      }
    }
    const camera = specs ? ownProp(specs, 'camera') : undefined;
    if (statesRearCamera(camera as Parameters<typeof statesRearCamera>[0])) {
      const mainCam = ownProp(camera, 'main_camera');
      if (typeof mainCam !== 'string' || !mainCam.trim()) {
        rowFailures.push(`${label} is missing camera.main_camera`);
      }
      const secondCam = ownProp(camera, 'second_camera');
      if (
        !hasSingleRearCamera(camera as Parameters<typeof hasSingleRearCamera>[0]) &&
        (typeof secondCam !== 'string' || !secondCam.trim())
      ) {
        rowFailures.push(`${label} is missing camera.second_camera`);
      }
    }
  }

  if (outOfScopeFailures.length > 0) {
    logger.warn(
      'backfill.audit_out_of_scope',
      `Spec audit: ${outOfScopeFailures.length} failure(s) on masters outside this scoped run (not failing it; the unscoped audit still does):\n  - ${outOfScopeFailures.join('\n  - ')}`,
      { outOfScopeFailures: outOfScopeFailures.length }
    );
  }
  assert.equal(
    failures.length,
    0,
    `Spec audit failed (${failures.length}):\n  - ${failures.join('\n  - ')}`
  );
  return rows.length;
}

export const MAX_KEY_SPEC_STRING_LENGTH = 500;
export const MAX_KEY_SPEC_KEY_LENGTH = 100;
export const MAX_KEY_SPEC_OBJECT_KEYS = 100;

const UNSAFE_KEY_SPEC_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function stripKeySpecControlChars(input: string): string {
  return input.replace(/\p{Cc}+/gu, ' ');
}

function isPlainSpecObject(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value);
}

export function sanitizeKeySpecKey(key: string): string | null {
  if (typeof key !== 'string' || key.length > 4096 || hasLoneSurrogate(key)) return null;
  const cleaned = stripKeySpecControlChars(key).replace(/\s+/g, ' ').trim();
  if (
    !cleaned ||
    cleaned.length > MAX_KEY_SPEC_KEY_LENGTH ||
    UNSAFE_KEY_SPEC_KEYS.has(cleaned) ||
    isUnsafeObjectKey(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

function sanitizeKeySpecValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > 4 || value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return normalizeFiniteNumber(value);
  }
  if (typeof value === 'string') {
    const cleaned = safeTruncateUtf16(
      stripKeySpecControlChars(sanitizeUtf16(safeTruncateUtf16(value, 10_000)))
        .replace(/\s+/g, ' ')
        .trim(),
      MAX_KEY_SPEC_STRING_LENGTH
    ).trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (safeIsArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      return denseArrayElements(value, 50)
        .map(item => sanitizeKeySpecValue(item, depth + 1, seen))
        .filter(item => item !== undefined);
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainSpecObject(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      const objOut: Record<string, unknown> = {};
      let count = 0;
      for (const k of ownSafeKeys(value)) {
        const v = readOwnPropStrict(value, k);
        if (v === OWN_PROP_THREW) continue;
        const safeKey = sanitizeKeySpecKey(k);
        if (!safeKey) continue;
        if (count >= MAX_KEY_SPEC_OBJECT_KEYS && !Object.hasOwn(objOut, safeKey)) continue;
        const sanitized = sanitizeKeySpecValue(v, depth + 1, seen);
        if (sanitized !== undefined) {
          if (!Object.hasOwn(objOut, safeKey)) count += 1;
          defineOwnDataProperty(objOut, safeKey, sanitized);
        }
      }
      return objOut;
    } finally {
      seen.delete(value);
    }
  }
  return undefined;
}

export function mergeKeySpecs(
  existing: unknown,
  incoming: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  const base = isPlainSpecObject(existing) ? existing : {};
  const next = isPlainSpecObject(incoming) ? incoming : {};
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const source of [base, next]) {
    for (const k of ownSafeKeys(source)) {
      const v = readOwnPropStrict(source, k);
      if (v === OWN_PROP_THREW) continue;
      const safeKey = sanitizeKeySpecKey(k);
      if (!safeKey) continue;
      if (count >= MAX_KEY_SPEC_OBJECT_KEYS && !Object.hasOwn(out, safeKey)) continue;
      const sanitized = sanitizeKeySpecValue(v, 0, new WeakSet<object>([source]));
      if (sanitized !== undefined) {
        if (!Object.hasOwn(out, safeKey)) count += 1;
        defineOwnDataProperty(out, safeKey, sanitized);
      }
    }
  }
  return out;
}

/** The CLI flags of this job (see the usage header). */
export interface BackfillSpecsArgs {
  readonly apply: boolean;
  readonly auditOnly: boolean;
  readonly only?: readonly string[];
  readonly expect?: number;
  readonly expectInserts?: number;
  readonly insertMissing?: boolean;
}

/** Parses the job's flags; throws on a malformed `--only`, `--expect` or `--expect-inserts`. */
export function parseBackfillSpecsArgs(argv: readonly string[]): BackfillSpecsArgs {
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

  let ownKeys: string[];
  try {
    ownKeys = Object.keys(argv);
  } catch {
    throw new Error('CLI arguments could not be enumerated.');
  }
  let ownIndexCount = 0;
  for (const key of ownKeys) {
    if (isValidArrayIndex(key) && Number(key) < rawLength) {
      ownIndexCount += 1;
    }
  }
  if (ownIndexCount !== rawLength) {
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
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item) || hasLoneSurrogate(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    args.push(item);
  }

  // Strict: an argument this job does not know (a typo, `--only=keys`) or a repeated flag
  // fails, so it can never turn a scoped run into a full one.
  let apply = false;
  let auditOnly = false;
  let onlyRaw: string | undefined;
  let expectRaw: string | undefined;
  let expectInsertsRaw: string | undefined;
  let insertMissing = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--insert-missing') {
      if (insertMissing) throw new Error(`${arg} is repeated`);
      insertMissing = true;
      continue;
    }
    if (arg === '--apply' || arg === '--audit-only') {
      if ((arg === '--apply' ? apply : auditOnly) === true) throw new Error(`${arg} is repeated`);
      if (arg === '--apply') apply = true;
      else auditOnly = true;
      continue;
    }
    if (arg === '--only' || arg === '--expect' || arg === '--expect-inserts') {
      const seen = arg === '--only' ? onlyRaw : arg === '--expect' ? expectRaw : expectInsertsRaw;
      if (seen !== undefined) {
        throw new Error(`${arg} is repeated`);
      }
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`${arg} needs a value`);
      }
      if (arg === '--only') onlyRaw = next;
      else if (arg === '--expect') expectRaw = next;
      else expectInsertsRaw = next;
      i++;
      continue;
    }
    throw new Error(
      `unknown argument ${JSON.stringify(arg)}: this job takes --apply, --audit-only, --only <model_key,...>, --expect <n>, --expect-inserts <n> and --insert-missing`
    );
  }
  let only: string[] | undefined;
  if (onlyRaw !== undefined) {
    only = [
      ...new Set(
        onlyRaw
          .split(',')
          .map(k => k.trim())
          .filter(Boolean)
      ),
    ];
    if (only.length === 0) throw new Error('--only needs at least one model_key');
  }
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    const trimmed = expectRaw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`--expect takes a whole number of masters, got "${expectRaw}"`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`--expect takes a whole number of masters, got "${expectRaw}"`);
    }
    expect = parsed;
  }
  let expectInserts: number | undefined;
  if (expectInsertsRaw !== undefined) {
    const trimmed = expectInsertsRaw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(
        `--expect-inserts takes a whole number of masters, got "${expectInsertsRaw}"`
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(
        `--expect-inserts takes a whole number of masters, got "${expectInsertsRaw}"`
      );
    }
    expectInserts = parsed;
  }
  if (auditOnly && apply) {
    throw new Error('--apply does not combine with --audit-only');
  }
  if (auditOnly && (only !== undefined || expect !== undefined || expectInserts !== undefined)) {
    throw new Error('--only, --expect and --expect-inserts do not combine with --audit-only');
  }
  if (insertMissing) {
    if (auditOnly) throw new Error('--insert-missing does not combine with --audit-only');
    if (only === undefined) throw new Error('--insert-missing needs --only');
    if (apply && expect === undefined) {
      throw new Error('--insert-missing --apply needs --expect');
    }
  }
  return {
    apply,
    auditOnly,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(expectInserts !== undefined ? { expectInserts } : {}),
    ...(insertMissing ? { insertMissing } : {}),
  };
}

/**
 * The seeds a `--only` list names, in seed order. Throws, naming them, on keys with no seed,
 * so a typo never turns a scoped run into a smaller one.
 */
export function selectOnlySeeds(
  only: readonly string[],
  seeds: readonly FlagshipDeviceSeed[] = FLAGSHIP_DEVICES_TO_SEED
): FlagshipDeviceSeed[] {
  if (!safeIsArray(only)) {
    throw new Error('--only needs at least one model_key');
  }
  const safeOnly = denseArrayElements(only, MAX_CATALOG_ARRAY_ITEMS, true);
  if (safeOnly.length === 0) {
    throw new Error('--only needs at least one model_key');
  }
  const safeSeeds = denseArrayElements<FlagshipDeviceSeed>(
    seeds,
    MAX_CATALOG_ARRAY_ITEMS,
    true
  ).filter(isPlainRecord);
  const wanted = new Set(
    safeOnly.map(k =>
      typeof k === 'string' && !/\p{Cc}/u.test(k) && !hasLoneSurrogate(k) ? k.trim() : ''
    )
  );
  const seedKeys = new Set(
    safeSeeds.map(s => readOwnNonEmptyId(s, 'model_key')).filter((k): k is string => k !== null)
  );
  const unknown = [...wanted].filter(k => !k || !seedKeys.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `--only names ${unknown.length} key(s) with no seed: ${unknown.map(k => JSON.stringify(k)).join(', ')}`
    );
  }
  return safeSeeds.filter(s => {
    const key = readOwnNonEmptyId(s, 'model_key');
    return key !== null && wanted.has(key);
  });
}

type CanonicalBackfillEntry = (typeof CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY)[string];

/**
 * The masters a backfill `--only` list names: the seeds, in seed order, and the canonical
 * entries (`CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY`), in list order (DOS/Rate#1804). A key
 * that is both stays a seed, as in an unscoped run. Throws, naming them, on keys that are
 * neither, so a typo never turns a scoped run into a smaller one.
 */
export function selectOnlyScope(
  only: readonly string[],
  seeds: readonly FlagshipDeviceSeed[] = FLAGSHIP_DEVICES_TO_SEED,
  canonical: Readonly<
    Record<string, CanonicalBackfillEntry>
  > = CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY
): { seeds: FlagshipDeviceSeed[]; canonicalKeys: string[] } {
  if (!safeIsArray(only)) {
    throw new Error('--only needs at least one model_key');
  }
  const safeOnly = denseArrayElements(only, MAX_CATALOG_ARRAY_ITEMS, true);
  if (safeOnly.length === 0) {
    throw new Error('--only needs at least one model_key');
  }
  const safeSeeds = denseArrayElements<FlagshipDeviceSeed>(
    seeds,
    MAX_CATALOG_ARRAY_ITEMS,
    true
  ).filter(isPlainRecord);
  const safeCanonical = isPlainRecord(canonical) ? canonical : {};
  const wanted = new Set(
    safeOnly.map(k =>
      typeof k === 'string' && !/\p{Cc}/u.test(k) && !hasLoneSurrogate(k) ? k.trim() : ''
    )
  );
  const seedKeys = new Set(
    safeSeeds.map(s => readOwnNonEmptyId(s, 'model_key')).filter((k): k is string => k !== null)
  );
  const isCanonical = (k: string) =>
    !isUnsafeObjectKey(k) &&
    Object.hasOwn(safeCanonical, k) &&
    isPlainRecord(ownProp(safeCanonical, k));
  const unknown = [...wanted].filter(k => !k || (!seedKeys.has(k) && !isCanonical(k)));
  if (unknown.length > 0) {
    throw new Error(
      `--only names ${unknown.length} key(s) with no seed and no canonical entry: ${unknown.map(k => JSON.stringify(k)).join(', ')}`
    );
  }
  return {
    seeds: safeSeeds.filter(s => {
      const key = readOwnNonEmptyId(s, 'model_key');
      return key !== null && wanted.has(key);
    }),
    canonicalKeys: [...wanted].filter(k => !seedKeys.has(k)),
  };
}

/**
 * The columns a canonical entry writes onto its existing master: its value columns, and its
 * specs and key specs merged into the stored ones. No timestamp. Shared by the unscoped run
 * and a scoped `--only` run, so both write the same thing.
 */
export function canonicalMasterUpdate(
  existing: { specifications?: unknown; key_specs?: unknown } | null | undefined,
  entry: CanonicalBackfillEntry
): Record<string, unknown> {
  if (!isPlainRecord(entry)) {
    return { specifications: {}, key_specs: {} };
  }
  const safeExisting = isPlainRecord(existing) ? existing : null;
  const entryColors = denseArrayElements<string>(
    ownProp(entry, 'colors'),
    MAX_DENSE_ARRAY_ITEMS
  ).filter((c): c is string => typeof c === 'string');
  const rawEntryKeySpecs = ownProp(entry, 'key_specs');
  return {
    ram_gb: ownProp(entry, 'ram_gb'),
    storage_gb: ownProp(entry, 'storage_gb'),
    screen_size_inch: ownProp(entry, 'screen_size_inch'),
    battery_mah: ownProp(entry, 'battery_mah'),
    has_5g: ownProp(entry, 'has_5g'),
    colors: entryColors,
    specifications: mergeProductSpecifications(
      safeExisting ? ownProp(safeExisting, 'specifications') : undefined,
      ownProp(entry, 'specifications'),
      entryColors
    ),
    key_specs: mergeKeySpecs(
      safeExisting ? ownProp(safeExisting, 'key_specs') : undefined,
      isPlainRecord(rawEntryKeySpecs) ? rawEntryKeySpecs : undefined
    ),
  };
}

/** What the job needs besides the client, so tests can pass stand-ins. */
export interface BackfillSpecsDeps {
  readonly enricher: { isConfigured(): boolean };
  readonly matcher: { enrichMasterProductById(masterId: string): Promise<boolean> };
  /** The seed list; the flagship seeds unless a test passes its own. */
  readonly seeds?: readonly FlagshipDeviceSeed[];
}

type SeedWrite =
  | {
      kind: 'seed-update';
      device: FlagshipDeviceSeed;
      modelKey: string;
      name: string;
      id: string;
      payload: Record<string, unknown>;
      changes?: string[];
    }
  | {
      kind: 'seed-insert';
      device: FlagshipDeviceSeed;
      modelKey: string;
      name: string;
      payload: Record<string, unknown>;
      changes?: string[];
    };

type MasterWrite =
  | {
      kind: 'canonical-update';
      id: string;
      modelKey: string;
      name: string;
      payload: Record<string, unknown>;
      /** The field diff, for a canonical key named in a scoped run (DOS/Rate#1804). */
      changes?: string[];
    }
  | { kind: 'ai-enrich'; id: string; name: string };

/**
 * Logs a field diff in parts of at most 50 lines: the logger keeps only the first 50 items
 * of an array, and a part beyond that would drop silently. A diff of 50 lines or fewer
 * logs exactly as before.
 */
function logDiff(message: string, modelKey: string, changes: readonly string[]): void {
  const PART = 50;
  const parts = Math.max(1, Math.ceil(changes.length / PART));
  for (let i = 0; i < parts; i++) {
    logger.info(
      'backfill.catalog_diff',
      parts === 1 ? message : `${message} (part ${i + 1}/${parts}, ${changes.length} lines)`,
      { modelKey, changes: changes.slice(i * PART, (i + 1) * PART) }
    );
  }
}

/** A write payload without its timestamp, for the field diff. */
function withoutTimestamp(payload: Record<string, unknown>): Record<string, unknown> {
  const rest = clonePlainRecordSafe(payload);
  delete rest.updated_at;
  return rest;
}

/**
 * Spec-only catalog sync for `rate.master_products`.
 * Defaults to dry-run (`apply = false`) unless explicitly invoked with `{ apply: true }`.
 */
export async function runMasterSpecsBackfill(
  options: BackfillSpecsOptions = {}
): Promise<BackfillSpecsResult> {
  const safeOptions: BackfillSpecsOptions = isPlainRecord(options)
    ? (clonePlainRecordSafe(options as Record<string, unknown>) as BackfillSpecsOptions)
    : {};
  const rawOnly = ownProp(safeOptions, 'only');
  // An unknown --only key fails before the client exists.
  if (rawOnly !== undefined) selectOnlyScope(rawOnly as readonly string[]);
  const apply = ownProp(safeOptions, 'apply') === true;

  const { createClient } = await import('@supabase/supabase-js');
  const { EntityMatcher } = await import('../entity-matcher.js');

  const rawUrl =
    readEnvString(process.env, 'SUPABASE_URL') ||
    readEnvString(process.env, 'NEXT_PUBLIC_SUPABASE_URL');
  const key = (
    readEnvString(process.env, 'SUPABASE_SECRET_KEY') || readEnvString(process.env, 'SUPABASE_KEY')
  ).trim();
  if (!rawUrl.trim() || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);

  const supabase = scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
  const enricher = new AiSpecEnricher();
  const matcher = new EntityMatcher(supabase, enricher);

  const aiInfo = enricher.getProviderInfo();
  logger.info(
    'backfill.start',
    `Running Spec-Only Catalog Sync for rate.master_products [mode=${apply ? 'APPLY' : 'DRY-RUN'}]`,
    {
      mode: apply ? 'APPLY' : 'DRY-RUN',
      provider: aiInfo.provider,
      model: aiInfo.model,
      configured: aiInfo.configured,
    }
  );

  return runMasterSpecsBackfillWith(supabase, { enricher, matcher }, safeOptions);
}

/**
 * The backfill on a given client. It plans every master write first (reads only), checks
 * `expect` against the plan, then writes, so a mismatch stops before the first write.
 */
export async function runMasterSpecsBackfillWith(
  supabase: RateSupabaseClient,
  deps: BackfillSpecsDeps,
  rawOptions: BackfillSpecsOptions = {}
): Promise<BackfillSpecsResult> {
  const safeOptions = isPlainRecord(rawOptions) ? rawOptions : {};
  const options = Object.create(null) as { apply?: unknown };
  options.apply = ownProp(safeOptions, 'apply');
  if (!isPlainRecord(deps)) {
    throw new Error('runMasterSpecsBackfillWith requires a plain deps object');
  }
  const apply = options.apply === true;
  const rawSeeds = ownProp(deps, 'seeds');
  const allSeeds =
    rawSeeds === undefined
      ? FLAGSHIP_DEVICES_TO_SEED
      : denseArrayElements<FlagshipDeviceSeed>(rawSeeds, MAX_CATALOG_ARRAY_ITEMS, true).filter(
          isPlainRecord
        );
  const rawOnly = ownProp(safeOptions, 'only');
  const scoped = rawOnly !== undefined;
  const scope = scoped ? selectOnlyScope(rawOnly as readonly string[], allSeeds) : undefined;
  const seeds = scope ? scope.seeds : allSeeds;
  const expect = ownProp(safeOptions, 'expect') as number | undefined;
  if (
    expect !== undefined &&
    (typeof expect !== 'number' || !Number.isSafeInteger(expect) || expect < 0)
  ) {
    throw new Error(`expect must be a whole number of masters, got ${String(expect)}`);
  }
  const expectInserts = ownProp(safeOptions, 'expectInserts') as number | undefined;
  if (
    expectInserts !== undefined &&
    (typeof expectInserts !== 'number' || !Number.isSafeInteger(expectInserts) || expectInserts < 0)
  ) {
    throw new Error(
      `expectInserts must be a whole number of masters, got ${String(expectInserts)}`
    );
  }
  // Checked again here (not only by the CLI parser), before any read.
  const insertMissing = ownProp(safeOptions, 'insertMissing') === true;
  if (insertMissing && !scoped) throw new Error('insertMissing needs only');
  if (insertMissing && apply && expect === undefined) {
    throw new Error('insertMissing with apply needs expect');
  }
  const enricher = ownProp(deps, 'enricher');
  const matcher = ownProp(deps, 'matcher');
  const isEnricherConfigured = (): boolean => {
    const fn = resolveObjectMethod<() => unknown>(enricher, 'isConfigured');
    return fn ? fn() === true : false;
  };

  const catTable = callClientMethod(supabase, 'from', 'categories');
  const catOp = callClientMethod(catTable, 'select', 'id, slug, name');
  const catRes = await awaitQueryResult(catOp);
  const { data: rawCategories, errorMessage: catErr } = readSupabaseResponse(catRes);
  if (catErr !== null) {
    throw new Error(`Failed to fetch categories: ${catErr}`);
  }
  const categories = sanitizePlainRows<{ id?: unknown; slug?: unknown }>(rawCategories);
  const categoryIdBySlug = new Map<string, string>();
  for (const c of categories) {
    const rawSlug = readOwnString(c, 'slug');
    const rawCatId = readOwnString(c, 'id');
    const safeSlug = rawSlug !== null ? stripKeySpecControlChars(rawSlug).trim().slice(0, 120) : '';
    const safeCatId =
      rawCatId !== null && !/\p{Cc}/u.test(rawCatId.trim()) ? rawCatId.trim().slice(0, 128) : '';
    if (safeSlug && safeCatId) {
      categoryIdBySlug.set(safeSlug, safeCatId);
    }
  }

  // Plan: reads only.
  // Typed as a plain string: the client then reads rows as records, not a parsed column union.
  // Both runs read every column a write sets, so an empty new value never erases a stored one
  // and a write that changes nothing is a noop (DOS/Rate#2461).
  const lookupColumns: string =
    'id, category_id, key_specs, specifications, variant_name, description, ram_gb, storage_gb, screen_size_inch, battery_mah, has_5g, colors, images, thumbnail';
  const catalogModelKeys = new Set<string>(
    allSeeds.map(d => readOwnNonEmptyId(d, 'model_key')).filter((k): k is string => k !== null)
  );
  const seedWrites: SeedWrite[] = [];
  // Masters whose planned write changes no field (DOS/Rate#2461).
  const noopKeys: string[] = [];
  // Seeds with no master row in an unscoped run: never inserted there (DOS/Rate#1739).
  const insertsSkippedKeys: string[] = [];
  for (const device of seeds) {
    if (!isPlainRecord(device)) continue;
    const modelKey = readOwnNonEmptyId(device, 'model_key');
    if (!modelKey) continue;
    const deviceName = readOwnString(device, 'name') ?? modelKey;
    const categorySlug = readOwnString(device, 'categorySlug') ?? '';
    const deviceSlug = readOwnString(device, 'slug') ?? '';
    const categoryId = categoryIdBySlug.get(categorySlug) || null;
    const colors = denseArrayElements<string>(
      ownProp(device, 'colors'),
      MAX_DENSE_ARRAY_ITEMS
    ).filter((c): c is string => typeof c === 'string');
    const images = denseArrayElements<string>(
      ownProp(device, 'images'),
      MAX_DENSE_ARRAY_ITEMS
    ).filter((img): img is string => typeof img === 'string');
    const rawSeedKeySpecs = ownProp(device, 'key_specs');
    const retractFields = readRetractSpecFields(device);
    const specFields = {
      description: ownProp(device, 'description'),
      ram_gb: ownProp(device, 'ram_gb'),
      storage_gb: ownProp(device, 'storage_gb'),
      screen_size_inch: ownProp(device, 'screen_size_inch'),
      battery_mah: ownProp(device, 'battery_mah'),
      has_5g: ownProp(device, 'has_5g'),
      specifications: ownProp(device, 'specifications'),
      key_specs: mergeKeySpecs(
        undefined,
        isPlainRecord(rawSeedKeySpecs) ? rawSeedKeySpecs : undefined
      ),
      colors,
      ...(images.length > 0 ? { images, thumbnail: images[0] } : {}),
      updated_at: new Date().toISOString(),
    };

    const mpTable = callClientMethod(supabase, 'from', 'master_products');
    const mpSel = callClientMethod(mpTable, 'select', lookupColumns);
    const mpEq = callClientMethod(mpSel, 'eq', 'model_key', modelKey);
    const mpMaybe = callClientMethod(mpEq, 'maybeSingle');
    const lookupRes = await awaitQueryResult(mpMaybe);
    const { data: rawExisting, errorMessage: lookupErr } = readSupabaseResponse(lookupRes);
    if (lookupErr !== null) {
      throw new Error(`Failed to look up master product ${modelKey}: ${lookupErr}`);
    }
    const existing = isPlainRecord(rawExisting) ? rawExisting : null;

    if (existing) {
      const existingId = readOwnNonEmptyId(existing, 'id');
      if (!existingId) {
        throw new Error(`Master product ${modelKey} has no usable id: stopped before any write`);
      }
      const specUpdate = seedMasterSpecUpdate(
        existing as { specifications?: unknown; key_specs?: unknown },
        device
      );
      const fullPayload = {
        ...specFields,
        ...specUpdate,
        ...(categoryId ? { category_id: categoryId } : {}),
      };
      // A backfill fills: an empty seed value never replaces a stored one, `false` included
      // (DOS/Rate#2461). A seed that retracts fields replaces on purpose, so it keeps its write.
      const payload = retractFields ? fullPayload : withoutEmptyOverwrites(existing, fullPayload);
      const fieldChanges = specUpdateChanges(existing, withoutTimestamp(payload));
      if (fieldChanges.length === 0) {
        noopKeys.push(modelKey);
        continue;
      }
      // A replaced seed shows exactly what it changes, so a dry-run can be checked against
      // the expected diff before an apply (DOS/Rate#1459). A scoped run shows it for every
      // row, over everything the update writes (DOS/Rate#1464).
      const changes = scoped
        ? fieldChanges
        : retractFields
          ? specUpdateChanges(existing, specUpdate)
          : undefined;
      seedWrites.push({
        kind: 'seed-update',
        device,
        modelKey,
        name: deviceName,
        id: existingId,
        payload,
        changes,
      });
    } else if (!scoped) {
      // An unscoped run updates masters only: a new seed is inserted only when named,
      // with --only ... --insert-missing --apply --expect n (DOS/Rate#1739).
      insertsSkippedKeys.push(modelKey);
    } else {
      const payload = {
        ...specFields,
        specifications: mergeProductSpecifications(
          undefined,
          ownProp(device, 'specifications'),
          colors
        ),
        category_id: categoryId,
        brand: ownProp(device, 'brand'),
        model: ownProp(device, 'model'),
        variant_name: ownProp(device, 'variant_name'),
        model_key: modelKey,
        name: deviceName,
        slug: deviceSlug,
        merchant_count: 0,
        status: 'draft',
        metadata: { category_slug: categorySlug },
      };
      // A named insert (--insert-missing) checks the unique slug in the plan, so a clash
      // stops the run before the first write instead of after a partial insert.
      if (insertMissing) {
        const slugTable = callClientMethod(supabase, 'from', 'master_products');
        const slugSel = callClientMethod(slugTable, 'select', 'id, model_key');
        const slugEq = callClientMethod(slugSel, 'eq', 'slug', deviceSlug);
        const slugMaybe = callClientMethod(slugEq, 'maybeSingle');
        const slugRes = await awaitQueryResult(slugMaybe);
        const { data: rawSlugOwner, errorMessage: slugErr } = readSupabaseResponse(slugRes);
        if (slugErr !== null) {
          throw new Error(`Failed to look up slug ${deviceSlug}: ${slugErr}`);
        }
        if (isPlainRecord(rawSlugOwner)) {
          const rawOwner = readOwnString(rawSlugOwner, 'model_key');
          const owner = rawOwner ? stripKeySpecControlChars(rawOwner).trim().slice(0, 160) : '';
          throw new Error(
            `--insert-missing: slug ${deviceSlug} already belongs to ${owner || 'another master'}: stopped before any write`
          );
        }
      }
      seedWrites.push({
        kind: 'seed-insert',
        device,
        modelKey,
        name: deviceName,
        payload,
        ...(scoped ? { changes: specUpdateChanges(null, withoutTimestamp(payload)) } : {}),
      });
    }
  }

  // Canonical masters a scoped run names (DOS/Rate#1804): read by model_key, planned and
  // diffed like a seed. A canonical entry has no insert payload, so a missing row is never
  // inserted. No other canonical or AI master is read in a scoped run.
  const masterWrites: MasterWrite[] = [];
  const scopedCanonicalMissing: string[] = [];
  for (const modelKey of scope?.canonicalKeys ?? []) {
    const entry =
      !isUnsafeObjectKey(modelKey) && Object.hasOwn(CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY, modelKey)
        ? CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY[modelKey]
        : undefined;
    if (!entry) continue;
    const mpTable = callClientMethod(supabase, 'from', 'master_products');
    const mpSel = callClientMethod(
      mpTable,
      'select',
      'id, name, key_specs, specifications, ram_gb, storage_gb, screen_size_inch, battery_mah, has_5g, colors'
    );
    const mpEq = callClientMethod(mpSel, 'eq', 'model_key', modelKey);
    const mpMaybe = callClientMethod(mpEq, 'maybeSingle');
    const lookupRes = await awaitQueryResult(mpMaybe);
    const { data: rawExisting, errorMessage: lookupErr } = readSupabaseResponse(lookupRes);
    if (lookupErr !== null) {
      throw new Error(`Failed to look up master product ${modelKey}: ${lookupErr}`);
    }
    const existing = isPlainRecord(rawExisting) ? rawExisting : null;
    if (!existing) {
      scopedCanonicalMissing.push(modelKey);
      continue;
    }
    // The update goes by id: an id the unscoped run would skip stops the plan instead.
    const existingId = readOwnNonEmptyId(existing, 'id');
    if (!existingId) {
      throw new Error(`Master product ${modelKey} has no usable id: stopped before any write`);
    }
    const update = withoutEmptyOverwrites(
      existing,
      canonicalMasterUpdate(existing as { specifications?: unknown; key_specs?: unknown }, entry)
    );
    const updateChanges = specUpdateChanges(existing, update);
    if (updateChanges.length === 0) {
      noopKeys.push(modelKey);
      continue;
    }
    const rawName = readOwnString(existing, 'name');
    masterWrites.push({
      kind: 'canonical-update',
      id: existingId,
      modelKey,
      name:
        rawName !== null
          ? stripKeySpecControlChars(rawName).replace(/\s+/g, ' ').trim().slice(0, 200) ||
            '(unnamed)'
          : '(unnamed)',
      payload: { ...update, updated_at: new Date().toISOString() },
      changes: updateChanges,
    });
  }

  // Unnamed canonical and AI masters: never in a scoped run.
  let skipped = 0;
  if (!scoped) {
    const masters = sanitizePlainRows<{
      id?: unknown;
      name?: unknown;
      model_key?: unknown;
      key_specs?: unknown;
      specifications?: unknown;
      ram_gb?: unknown;
      storage_gb?: unknown;
      screen_size_inch?: unknown;
      battery_mah?: unknown;
      has_5g?: unknown;
      colors?: unknown;
    }>(
      await fetchByKey<{
        id?: unknown;
        name?: unknown;
        model_key?: unknown;
        key_specs?: unknown;
        specifications?: unknown;
        ram_gb?: unknown;
        storage_gb?: unknown;
        screen_size_inch?: unknown;
        battery_mah?: unknown;
        has_5g?: unknown;
        colors?: unknown;
      }>(
        supabase,
        'master_products',
        'id, name, model_key, key_specs, specifications, ram_gb, storage_gb, screen_size_inch, battery_mah, has_5g, colors',
        'id'
      )
    );

    for (const m of masters) {
      const rawId = readOwnString(m, 'id');
      const rawModelKey = readOwnString(m, 'model_key');
      const rawName = readOwnString(m, 'name');
      const safeMasterId =
        rawId !== null && !/\p{Cc}/u.test(rawId.trim()) && !isUnsafeObjectKey(rawId.trim())
          ? rawId.trim().slice(0, 128)
          : '';
      const safeModelKey =
        rawModelKey !== null ? stripKeySpecControlChars(rawModelKey).trim().slice(0, 160) : '';
      const safeName =
        rawName !== null
          ? stripKeySpecControlChars(rawName).replace(/\s+/g, ' ').trim().slice(0, 200) ||
            '(unnamed)'
          : '(unnamed)';
      if (!safeMasterId || !safeModelKey || isUnsafeObjectKey(safeModelKey)) {
        skipped++;
        continue;
      }
      if (catalogModelKeys.has(safeModelKey)) continue;

      const canonicalEntry = Object.hasOwn(CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY, safeModelKey)
        ? CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY[safeModelKey]
        : undefined;

      if (canonicalEntry) {
        const update = withoutEmptyOverwrites(
          m as Record<string, unknown>,
          canonicalMasterUpdate(
            m as { specifications?: unknown; key_specs?: unknown },
            canonicalEntry
          )
        );
        if (specUpdateChanges(m as Record<string, unknown>, update).length === 0) {
          noopKeys.push(safeModelKey);
          continue;
        }
        masterWrites.push({
          kind: 'canonical-update',
          id: safeMasterId,
          modelKey: safeModelKey,
          name: safeName,
          payload: { ...update, updated_at: new Date().toISOString() },
        });
      } else if (apply && isEnricherConfigured()) {
        masterWrites.push({ kind: 'ai-enrich', id: safeMasterId, name: safeName });
      } else {
        skipped++;
      }
    }
  }

  // A named canonical key with no master row: there is nothing to update and a canonical
  // entry is never inserted, so --expect alone must not hide it (DOS/Rate#1804).
  if (scopedCanonicalMissing.length > 0) {
    const message = `--only: no master row for canonical key(s) ${scopedCanonicalMissing.join(', ')}; a canonical entry is never inserted`;
    if (apply) throw new Error(`${message}: stopped before any write`);
    logger.warn(
      'backfill.scoped_canonical_missing',
      `DRY-RUN: ${message}; an --apply would stop before any write`,
      { modelKeys: scopedCanonicalMissing }
    );
  }

  // A scoped run fixes existing masters: a named key with no master row would insert a draft
  // (and through the master trigger possibly an Item), which --expect alone cannot catch.
  // Unless the run asks for the insert by name (--insert-missing, DOS/Rate#1737).
  const scopedInserts =
    scoped && !insertMissing
      ? seedWrites.filter(w => w.kind === 'seed-insert').map(w => w.modelKey)
      : [];
  if (scopedInserts.length > 0) {
    const message = `--only updates existing masters only; no master row for ${scopedInserts.join(', ')}`;
    if (apply) throw new Error(`${message}: stopped before any write`);
    logger.warn(
      'backfill.scoped_insert',
      `DRY-RUN: ${message}; an --apply would stop before any write`,
      {
        modelKeys: scopedInserts,
      }
    );
  }

  if (insertsSkippedKeys.length > 0) {
    logger.warn(
      'backfill.unscoped_insert_skipped',
      `${insertsSkippedKeys.length} seed(s) with no master row left out: an unscoped run never inserts; use --only <keys> --insert-missing --apply --expect <n> --expect-inserts <i> (${insertsSkippedKeys.join(', ')})`,
      { modelKeys: insertsSkippedKeys }
    );
  }

  // A master whose write changes no field is reported, not planned, counted or written.
  if (noopKeys.length > 0) {
    logger.info(
      'backfill.noop',
      `${noopKeys.length} master(s) already hold every value the backfill would write: noop, no write`,
      { noop: noopKeys.length, modelKeys: noopKeys.slice(0, 50) }
    );
  }

  const planned = seedWrites.length + masterWrites.length;
  const plannedInserts = seedWrites.filter(w => w.kind === 'seed-insert').length;
  const plannedKeys = [
    ...seedWrites.map(w => w.modelKey),
    ...masterWrites.map(w => (w.kind === 'canonical-update' ? w.modelKey : w.id)),
  ];
  logger.info(
    'backfill.plan',
    `Plan [mode=${apply ? 'APPLY' : 'DRY-RUN'}${scoped ? ', scoped' : ''}]: ${planned} master(s) to update or insert (${plannedInserts} insert(s))${expect !== undefined ? `, expected ${expect}` : ''}${expectInserts !== undefined ? `, expected inserts ${expectInserts}` : ''}`,
    {
      apply,
      scoped,
      planned,
      plannedInserts,
      expect,
      expectInserts,
      ...(scoped ? { modelKeys: plannedKeys } : {}),
    }
  );
  if (expect !== undefined && planned !== expect) {
    if (apply) {
      throw new Error(
        `--expect ${expect} does not match the plan of ${planned} master(s) (${plannedKeys.join(', ') || 'none'}): stopped before any write`
      );
    }
    logger.warn(
      'backfill.expect_mismatch',
      `DRY-RUN: the plan holds ${planned} master(s), not the expected ${expect}; an --apply with this --expect would stop before any write`,
      { planned, expect }
    );
  }
  if (expectInserts !== undefined && plannedInserts !== expectInserts) {
    const insertKeys = seedWrites.filter(w => w.kind === 'seed-insert').map(w => w.modelKey);
    if (apply) {
      throw new Error(
        `--expect-inserts ${expectInserts} does not match the plan of ${plannedInserts} insert(s) (${insertKeys.join(', ') || 'none'}): stopped before any write`
      );
    }
    logger.warn(
      'backfill.expect_inserts_mismatch',
      `DRY-RUN: the plan holds ${plannedInserts} insert(s), not the expected ${expectInserts}; an --apply with this --expect-inserts would stop before any write`,
      { plannedInserts, expectInserts }
    );
  }

  // Write.
  let catalogUpdated = 0;
  let catalogInserted = 0;
  for (const w of seedWrites) {
    if (w.kind === 'seed-update') {
      if (apply) {
        const upTable = callClientMethod(supabase, 'from', 'master_products');
        const upBuilder = callClientMethod(upTable, 'update', w.payload);
        const upOp = callClientMethod(upBuilder, 'eq', 'id', w.id);
        const upRes = await awaitQueryResult(upOp);
        const { errorMessage: upErr } = readSupabaseResponse(upRes);
        if (upErr !== null) {
          throw new Error(`Failed to update specs of ${w.name}: ${upErr}`);
        }
      }
      catalogUpdated++;
      if (w.changes) {
        logDiff(
          `[Catalog Specs] ${w.modelKey}: ${apply ? 'changed' : 'would change'}`,
          w.modelKey,
          w.changes
        );
      }
      logger.info(
        'backfill.catalog_updated',
        `[Catalog Specs] ${w.name} (${w.modelKey}): ${apply ? 'UPDATED' : 'DRY-RUN WOULD UPDATE'}`,
        { modelKey: w.modelKey, apply }
      );
    } else {
      if (apply) {
        const insTable = callClientMethod(supabase, 'from', 'master_products');
        const insOp = callClientMethod(insTable, 'insert', w.payload);
        const insRes = await awaitQueryResult(insOp);
        const { errorMessage: insErr } = readSupabaseResponse(insRes);
        if (insErr !== null) {
          throw new Error(`Failed to insert catalog device ${w.name}: ${insErr}`);
        }
      }
      catalogInserted++;
      if (w.changes) {
        logDiff(
          `[Catalog Draft] ${w.modelKey}: ${apply ? 'inserted' : 'would insert'}`,
          w.modelKey,
          w.changes
        );
      }
      logger.info(
        'backfill.catalog_inserted',
        `[Catalog Draft] ${w.name} (${w.modelKey}): ${apply ? 'INSERTED as draft' : 'DRY-RUN WOULD INSERT'}`,
        { modelKey: w.modelKey, apply }
      );
    }
  }

  // Item-level specs from the seeds, once Items exist (RATE_ITEM_MODEL on, DOS/Rate#1152).
  // A scoped run writes masters only: an Item row spans variants outside the scope.
  let itemsUpdated = 0;
  if (scoped) {
    logger.info(
      'backfill.items_skipped',
      'Scoped run (--only): the job writes no rate.items row (a master trigger may still create a draft Item)'
    );
  } else {
    itemsUpdated = (await syncItemSeedSpecs(supabase, { apply })).updated;
  }

  for (const w of masterWrites) {
    if (w.kind === 'canonical-update') {
      if (apply) {
        const upTable = callClientMethod(supabase, 'from', 'master_products');
        const upBuilder = callClientMethod(upTable, 'update', w.payload);
        const upOp = callClientMethod(upBuilder, 'eq', 'id', w.id);
        const upRes = await awaitQueryResult(upOp);
        const { errorMessage: upErr } = readSupabaseResponse(upRes);

        if (upErr !== null) {
          throw new Error(`Failed to backfill ${w.name}: ${upErr}`);
        }
      }
      catalogUpdated++;
      if (w.changes) {
        logDiff(
          `[Canonical Specs] ${w.modelKey}: ${apply ? 'changed' : 'would change'}`,
          w.modelKey,
          w.changes
        );
      }
      logger.info(
        'backfill.canonical_updated',
        `[Canonical Specs] ${w.name} (${w.modelKey}): ${apply ? 'UPDATED' : 'DRY-RUN WOULD UPDATE'}`,
        { modelKey: w.modelKey, apply }
      );
    } else {
      const enrichFn = resolveObjectMethod<(id: string) => Promise<unknown>>(
        matcher,
        'enrichMasterProductById'
      );
      if (!enrichFn) {
        throw new Error('matcher.enrichMasterProductById is not available');
      }
      const ok = (await enrichFn(w.id)) === true;
      if (ok) {
        catalogUpdated++;
      } else {
        skipped++;
      }
      logger.info(
        'backfill.ai_enriched',
        `[AI Enrich] ${w.name} (${w.id}): ${ok ? 'UPDATED' : 'SKIPPED'}`,
        { masterId: w.id, updated: ok }
      );
    }
  }

  // A scoped run fails only on the masters it names (DOS/Rate#1910).
  const totalAudited = await auditMasterSpecs(
    supabase,
    scoped ? { scope: rawOnly as readonly string[] } : {}
  );
  logger.info(
    'backfill.completed',
    `SPEC CATALOG SYNC COMPLETE [mode=${apply ? 'APPLY' : 'DRY-RUN'}]: ${catalogUpdated} updated, ${catalogInserted} inserted as draft, ${insertsSkippedKeys.length} seed insert(s) left out, ${noopKeys.length} noop, ${skipped} skipped; ${totalAudited} master products audited against their category's Field Groups${scoped ? ' (only the named masters can fail a scoped run)' : ''}.`,
    {
      apply,
      catalogUpdated,
      catalogInserted,
      insertsSkipped: insertsSkippedKeys.length,
      itemsUpdated,
      skipped,
      noop: noopKeys.length,
      totalAudited,
    }
  );

  return {
    apply,
    planned,
    catalogUpdated,
    catalogInserted,
    insertsSkipped: insertsSkippedKeys.length,
    itemsUpdated,
    skipped,
    noop: noopKeys.length,
    totalAudited,
  };
}

/**
 * Read-only quick spec audit (`--audit-only`). Fails closed before loading the Supabase
 * client if `apply` or any scoped/write flag is passed, including from delegating callers
 * such as `test-ai-enricher.ts --audit-only`.
 */
export async function runQuickSpecSyncAndAudit(
  options: BackfillSpecsOptions & { readonly auditOnly?: boolean } = {}
): Promise<number> {
  const safeOptions = isPlainRecord(options) ? options : {};
  if (ownProp(safeOptions, 'apply')) {
    throw new Error('--apply does not combine with --audit-only');
  }
  if (
    ownProp(safeOptions, 'only') !== undefined ||
    ownProp(safeOptions, 'expect') !== undefined ||
    ownProp(safeOptions, 'expectInserts') !== undefined
  ) {
    throw new Error('--only, --expect and --expect-inserts do not combine with --audit-only');
  }
  if (ownProp(safeOptions, 'insertMissing')) {
    throw new Error('--insert-missing does not combine with --audit-only');
  }
  const { createClient } = await import('@supabase/supabase-js');
  const rawSupabaseUrl =
    readEnvString(process.env, 'NEXT_PUBLIC_SUPABASE_URL') ||
    readEnvString(process.env, 'SUPABASE_URL');
  const supabaseKey = (
    readEnvString(process.env, 'SUPABASE_SECRET_KEY') ||
    readEnvString(process.env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY') ||
    readEnvString(process.env, 'SUPABASE_ANON_KEY')
  ).trim();
  if (!rawSupabaseUrl.trim() || !supabaseKey) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY');
  }
  const { url: supabaseUrl } = resolveBackfillSupabaseTarget(rawSupabaseUrl);
  const supabase = scopeSupabaseToRate(
    createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false },
    })
  );

  const total = await auditMasterSpecs(supabase);
  logger.info(
    'backfill.audit_passed',
    `SPEC CLOUD AUDIT PASSED [mode=AUDIT-ONLY]: ${total}/${total} master products on Supabase Cloud verified with their category's Field Groups (devices: up to 10; main camera, and a second camera unless single-camera).`,
    { apply: false, totalAudited: total }
  );
  return total;
}

export interface BackfillSpecsCliRunners {
  readonly parseArgs?: (argv: readonly string[]) => BackfillSpecsArgs;
  readonly runQuickAudit?: (
    options: BackfillSpecsOptions & { readonly auditOnly?: boolean }
  ) => Promise<unknown>;
  readonly runBackfill?: (options: BackfillSpecsOptions) => Promise<unknown>;
}

/**
 * Parses CLI arguments and dispatches to the read-only quick audit (`--audit-only`) or the
 * master spec backfill. Fails closed if `auditOnly` and `apply` ever appear together.
 */
export async function runBackfillSpecsCli(
  argv: readonly string[],
  runners: BackfillSpecsCliRunners = {}
): Promise<unknown> {
  const safeRunners = isPlainRecord(runners) ? runners : {};
  const rawParseArgs = ownProp(safeRunners, 'parseArgs');
  const parseArgs =
    typeof rawParseArgs === 'function'
      ? (rawParseArgs as (argv: readonly string[]) => BackfillSpecsArgs)
      : parseBackfillSpecsArgs;
  const rawArgs = parseArgs(argv);
  const safeArgs = isPlainRecord(rawArgs) ? rawArgs : {};
  const auditOnly = ownProp(safeArgs, 'auditOnly') === true;
  const apply = ownProp(safeArgs, 'apply') === true;
  const only = ownProp(safeArgs, 'only') as readonly string[] | undefined;
  const expect = ownProp(safeArgs, 'expect') as number | undefined;
  const expectInserts = ownProp(safeArgs, 'expectInserts') as number | undefined;
  const insertMissing = ownProp(safeArgs, 'insertMissing') === true;

  if (auditOnly) {
    if (ownProp(safeArgs, 'apply')) {
      throw new Error('--apply does not combine with --audit-only');
    }
    if (only !== undefined || expect !== undefined || expectInserts !== undefined) {
      throw new Error('--only, --expect and --expect-inserts do not combine with --audit-only');
    }
    if (ownProp(safeArgs, 'insertMissing')) {
      throw new Error('--insert-missing does not combine with --audit-only');
    }
    const rawRunQuickAudit = ownProp(safeRunners, 'runQuickAudit');
    const runQuickAudit =
      typeof rawRunQuickAudit === 'function'
        ? (rawRunQuickAudit as (
            options: BackfillSpecsOptions & { readonly auditOnly?: boolean }
          ) => Promise<unknown>)
        : runQuickSpecSyncAndAudit;
    return runQuickAudit({ apply: false, auditOnly: true });
  }
  const rawRunBackfill = ownProp(safeRunners, 'runBackfill');
  const runBackfill =
    typeof rawRunBackfill === 'function'
      ? (rawRunBackfill as (options: BackfillSpecsOptions) => Promise<unknown>)
      : runMasterSpecsBackfill;
  return runBackfill({
    apply,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(expectInserts !== undefined ? { expectInserts } : {}),
    ...(insertMissing ? { insertMissing: true } : {}),
  });
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  safeIsArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  runBackfillSpecsCli(process.argv.slice(2)).catch((err: unknown) => {
    logger.error(
      'backfill.fatal',
      `Spec backfill/audit execution failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
