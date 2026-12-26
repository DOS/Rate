/**
 * Publishes named seed masters or wave-validated crawled Wave E1-E6 drafts in
 * `rate.master_products` (DOS/Rate#1756, DOS/Rate#1918).
 *
 * Seed mode (default, unchanged):
 * A seed master is inserted as a draft (`backfill-specs.ts --only ... --insert-missing`), and
 * rate.vn hides a draft. This job flips `status` from `draft` to `published` for the seeds a
 * run names, and nothing else.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/publish-masters.ts --only <model_key,...>                     (Dry-run)
 *   pnpm exec tsx src/shopee/jobs/publish-masters.ts --only <model_key,...> --apply --expect <n>
 *
 * Crawled Wave E1-E6 mode (explicit opt-in via `--crawled`):
 *   pnpm exec tsx src/shopee/jobs/publish-masters.ts --crawled [--category <slug[,slug2]>] [--only <model_key,...>] [--limit <n>] [--allow-unknown-brand]
 *   pnpm exec tsx src/shopee/jobs/publish-masters.ts --crawled [--category <slug[,slug2]>] --apply --expect <n>
 *
 * Flags:
 *   --crawled              Explicit opt-in for crawled Wave E1-E6 master audit/publish mode.
 *   --category <slugs>     Wave E1-E6 category slug(s), comma-separated. Core 5 tech device
 *                          categories are rejected (use strict seed `--only` mode instead).
 *   --only <keys>          (The dry run prints its plan as `--only ...`: paste it into the apply so the
 *                          approved set cannot drift.) In seed mode: required seed model_keys. In --crawled mode: optional
 *                          filter to specific model_keys.
 *   --limit <n>            Optional positive integer cap (1..1000) on eligible crawled drafts
 *                          selected after deterministic sorting, applied before --expect.
 *   --reject-unknown-brand Default true in --crawled mode; rejects brand "Khac" / "khac:..." keys.
 *   --allow-unknown-brand  Explicit override in --crawled mode to allow unknown brand masters.
 *   --apply                Writes. Always requires --expect.
 *   --expect <n>           With --apply, stops before the first write unless eligible drafts
 *                          match n. A dry run with --expect fails (exit 1) on mismatch.
 *   Unknown, repeated or `--flag=value` arguments fail.
 *
 * Never writes listings, merchants, reviews, prices, specs or images. After each publish it calls
 * the database function `refresh_item_stats` for the master's Item (DOS/Rate#2530), which is the
 * only way this job touches `rate.items`.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  HttpUrlSchema,
  ProductSpecificationsSchema,
  splitModelKey,
  type ProductSpecifications,
} from '@repo/shared-data';
import { RATING_DEVICE_CATEGORIES, foreignBranchLabelInBrand } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, type FlagshipDeviceSeed } from '../flagship-seed-data.js';
import {
  MAX_FETCH_ALL_PAGES_CEILING,
  PAGE_ROWS,
  resolveBackfillSupabaseTarget,
} from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { onlyHint } from '../only-filter.js';
import { findRenamedKeys, listKeysWithRenames } from '../renamed-keys.js';
import {
  BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  SCHOOL_PLACE_CATEGORY_SLUGS,
  ORGANIZATION_CATEGORY_SLUGS,
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  UNKEYED_MODEL_SEGMENT,
  WAVE_E1_CATEGORY_SLUGS,
  WAVE_E2_SERVICE_CATEGORY_SLUGS,
  WAVE_E3_CATEGORY_SLUGS,
  WAVE_E4_PLACE_CATEGORY_SLUGS,
  WAVE_E5_PLACE_CATEGORY_SLUGS,
  WAVE_E5_SERVICE_CATEGORY_SLUGS,
  WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  WAVE_E6_SERVICE_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
  SERVICE_CATEGORY_SLUGS,
  type CanonicalCategorySlug,
} from '../product-normalizer.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';
import {
  placeScriptBlockers,
  resolveProvinceCodeFromAddress,
  UNRESOLVED_PLACE_PROVINCE,
} from '../place-province.js';
import {
  auditedSpecGroups,
  hasSingleRearCamera,
  requiredSpecGroups,
  selectOnlySeeds,
  statesRearCamera,
} from './backfill-specs.js';

const logger = createImporterLogger('PublishMastersJob');

/** Chunk size <= 150 for `.in()` filters so PostgREST request URLs stay short. */
const IN_CHUNK_SIZE = 150;
const MAX_CRAWLED_LIMIT = 1000;
const MAX_SLUG_LENGTH = 120;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_EMBED_ARRAY_ITEMS = 100;
const MAX_CLI_ARG_LENGTH = 65_536;
const MAX_SAFE_URL_LENGTH = 2048;
const MAX_TEXT_FIELD_LENGTH = 1024;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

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

function hasLoneSurrogate(value: string): boolean {
  LONE_SURROGATE_RE.lastIndex = 0;
  return LONE_SURROGATE_RE.test(value);
}

function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE_RE, '');
}

function clipCodePoints(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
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

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function setOwnProperty<T extends object>(target: T, key: PropertyKey, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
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
  return typeof process !== 'undefined' && value === process.env;
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function requireOwnOption(obj: Record<string, unknown>, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Invalid option "${key}": property getter threw`);
  }
  return value;
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string') return null;
  if (
    value.length > MAX_TEXT_FIELD_LENGTH ||
    !value.trim() ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value) ||
    isUnsafeObjectKey(value.trim())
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

function ownSafeKeys(obj: unknown): string[] {
  if (!isPlainRecord(obj)) return [];
  try {
    return Object.keys(obj).filter(key => !isUnsafeObjectKey(key) && !hasLoneSurrogate(key));
  } catch {
    return [];
  }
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
  const limit = Math.min(rawLength, safeMax);
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, limit)) continue;
    if (out.length >= safeMax) break;
    try {
      if (Object.hasOwn(value, key)) {
        appendItem(out, value[Number(key)] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function readStrictBoundedArray(
  value: unknown,
  maxItems: number
): { readonly ok: true; readonly items: unknown[] } | { readonly ok: false } {
  if (!safeIsArray(value)) {
    return { ok: false };
  }
  let rawLength: unknown;
  try {
    rawLength = value.length;
  } catch {
    return { ok: false };
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isInteger(rawLength) ||
    rawLength < 0 ||
    rawLength > maxItems
  ) {
    return { ok: false };
  }
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return { ok: false };
  }
  const indexKeys: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isArrayIndexKey(key, rawLength)) {
      appendItem(indexKeys, key);
    }
  }
  if (indexKeys.length !== rawLength) {
    return { ok: false };
  }
  const items: unknown[] = [];
  for (let i = 0; i < indexKeys.length; i += 1) {
    const key = indexKeys[i]!;
    try {
      if (!Object.hasOwn(value, key)) {
        return { ok: false };
      }
      appendItem(items, value[Number(key)]);
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, items };
}

function copyOwnPlainTree(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return clipCodePoints(stripLoneSurrogates(value), MAX_CLI_ARG_LENGTH);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : value;
  }
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      const copied: unknown[] = [];
      for (const item of denseArrayElements(value, MAX_DENSE_ARRAY_ITEMS)) {
        appendItem(copied, copyOwnPlainTree(item, depth + 1, seen));
      }
      return copied;
    }
    if (!isPlainRecord(value)) return undefined;
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of ownSafeKeys(value)) {
      const prop = readOwnPropStrict(value, key);
      if (prop === OWN_PROP_THREW) {
        return undefined;
      }
      setOwnProperty(out, key, copyOwnPlainTree(prop, depth + 1, seen));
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
    safeIsArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.hasOwn(cur, methodName)) {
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
        if (Object.hasOwn(value, 'then')) {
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

function cleanErrorText(text: string): string {
  const cleaned = clipCodePoints(
    stripLoneSurrogates(text)
      .replace(/\p{Cc}+/gu, ' ')
      .trim(),
    500
  );
  return cleaned || 'unknown error';
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW) return 'PostgREST response error getter threw';
  if (typeof rawError === 'string') {
    return cleanErrorText(rawError);
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'PostgREST returned unexpected error value';
  }
  const rawMessage = readOwnPropStrict(rawError, 'message');
  const rawStatus = readOwnPropStrict(rawError, 'status');
  const rawDetails = readOwnPropStrict(rawError, 'details');
  const rawHint = readOwnPropStrict(rawError, 'hint');
  if (
    rawMessage === OWN_PROP_THREW ||
    rawStatus === OWN_PROP_THREW ||
    rawDetails === OWN_PROP_THREW ||
    rawHint === OWN_PROP_THREW
  ) {
    return 'PostgREST error property getter threw';
  }
  const message =
    typeof rawMessage === 'string' && rawMessage.trim().length > 0
      ? cleanErrorText(rawMessage)
      : '';
  const statusText =
    typeof rawStatus === 'number'
      ? Number.isInteger(rawStatus) && !Object.is(rawStatus, -0)
        ? `HTTP status ${rawStatus}`
        : `invalid HTTP status (${Object.is(rawStatus, -0) ? '-0' : String(rawStatus)})`
      : rawStatus !== undefined && rawStatus !== null
        ? `invalid HTTP status (${typeof rawStatus})`
        : '';
  const details =
    typeof rawDetails === 'string' && rawDetails.trim().length > 0
      ? `details: ${cleanErrorText(rawDetails)}`
      : '';
  const hint =
    typeof rawHint === 'string' && rawHint.trim().length > 0
      ? `hint: ${cleanErrorText(rawHint)}`
      : '';
  const parts = [message, statusText, details, hint].filter(Boolean);
  if (parts.length > 0) {
    return cleanErrorText(parts.join('; '));
  }
  return 'unknown error';
}

function readSupabaseErrorCode(rawError: unknown): string | null {
  if (
    rawError === OWN_PROP_THREW ||
    typeof rawError !== 'object' ||
    rawError === null ||
    safeIsArray(rawError)
  ) {
    return null;
  }
  const rawCode = readOwnPropStrict(rawError, 'code');
  if (typeof rawCode !== 'string' || /\p{Cc}/u.test(rawCode) || hasLoneSurrogate(rawCode)) {
    return null;
  }
  const trimmed = rawCode.trim();
  return trimmed || null;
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
  readonly allowNoContent?: boolean;
}

function readSupabaseResponse(
  raw: unknown,
  options: ReadSupabaseResponseOptions = {}
): {
  data: unknown;
  errorCode: string | null;
  errorMessage: string | null;
} {
  const allowNoContent = ownProp(options, 'allowNoContent') === true;
  if (!isPlainEnvelope(raw)) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST returned an unreadable response envelope',
    };
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return {
      data: null,
      errorCode: readSupabaseErrorCode(rawError),
      errorMessage,
    };
  }

  const statusResult = validatePostgrestStatus(raw, allowNoContent);
  if (!statusResult.ok) {
    return {
      data: null,
      errorCode: null,
      errorMessage: statusResult.problem,
    };
  }

  if (!hasData && !hasError) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  const rawData = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }

  if (rawError === undefined && rawData === undefined) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  if (statusResult.status === 204 && rawData !== null && rawData !== undefined) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST returned HTTP status 204 with unexpected data',
    };
  }

  if (!allowNoContent && (!hasData || rawData === undefined)) {
    return {
      data: null,
      errorCode: null,
      errorMessage: 'PostgREST returned a response without data',
    };
  }

  return {
    data: rawData === undefined ? null : rawData,
    errorCode: null,
    errorMessage: null,
  };
}

function readPageArrayElements(rawData: unknown, table: string): unknown[] {
  if (!safeIsArray(rawData)) {
    const dataDesc = rawData === null ? 'null' : typeof rawData;
    throw new Error(`Failed to fetch ${table}: PostgREST returned non-array data (${dataDesc})`);
  }
  let rawLength: unknown;
  try {
    rawLength = rawData.length;
  } catch {
    throw new Error(`Failed to fetch ${table}: PostgREST returned unreadable array data`);
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    throw new Error(`Failed to fetch ${table}: PostgREST returned unreadable array data`);
  }
  if (rawLength > MAX_CATALOG_ARRAY_ITEMS) {
    throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
  }
  if (rawLength === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(rawData);
  } catch {
    throw new Error(`Failed to fetch ${table}: PostgREST returned unreadable array data`);
  }
  const indices: number[] = [];
  let isSorted = true;
  let prevIdx = -1;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, rawLength)) continue;
    const idx = Number(key);
    if (idx < prevIdx) isSorted = false;
    prevIdx = idx;
    appendItem(indices, idx);
  }
  if (!isSorted) {
    indices.sort((a, b) => a - b);
  }
  const out: unknown[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    const key = String(idx);
    let hasOwnIndex: boolean;
    try {
      hasOwnIndex = Object.hasOwn(rawData, key);
    } catch {
      throw new Error(
        `Failed to fetch ${table}: PostgREST returned unreadable row at index ${key}`
      );
    }
    if (!hasOwnIndex) continue;
    let item: unknown;
    try {
      item = rawData[idx];
    } catch {
      throw new Error(
        `Failed to fetch ${table}: PostgREST returned unreadable row at index ${key}`
      );
    }
    appendItem(out, item);
  }
  return out;
}

function verifyPublishedUpdateRow(
  rawData: unknown,
  targetId: string,
  modelKey: string,
  publishedBefore: number
): Record<string, unknown> {
  if (!safeIsArray(rawData)) {
    const dataDesc = rawData === null ? 'null' : typeof rawData;
    throw new Error(
      `Failed to publish ${modelKey}: PostgREST returned malformed non-array update response (${dataDesc}) (${publishedBefore} published before it)`
    );
  }
  let rawLength: unknown;
  try {
    rawLength = rawData.length;
  } catch {
    throw new Error(
      `Failed to publish ${modelKey}: PostgREST returned unreadable update response (${publishedBefore} published before it)`
    );
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    throw new Error(
      `Failed to publish ${modelKey}: PostgREST returned unreadable update response (${publishedBefore} published before it)`
    );
  }
  if (rawLength !== 1) {
    throw new Error(
      `Publishing ${modelKey} touched ${rawLength} rows, not 1: its status, slug or thumbnail changed after the plan (${publishedBefore} published before it)`
    );
  }
  let hasZero: boolean;
  try {
    hasZero = Object.hasOwn(rawData, '0');
  } catch {
    throw new Error(
      `Failed to publish ${modelKey}: PostgREST returned unreadable update row (${publishedBefore} published before it)`
    );
  }
  if (!hasZero) {
    throw new Error(
      `Failed to publish ${modelKey}: PostgREST returned sparse update response (${publishedBefore} published before it)`
    );
  }
  let updatedRow: unknown;
  try {
    updatedRow = rawData[0];
  } catch {
    throw new Error(
      `Failed to publish ${modelKey}: PostgREST returned unreadable update row (${publishedBefore} published before it)`
    );
  }
  if (!isPlainEnvelope(updatedRow)) {
    throw new Error(
      `Failed to publish ${modelKey}: PostgREST returned malformed update row (${publishedBefore} published before it)`
    );
  }
  const rawReturnedId = readOwnPropStrict(updatedRow, 'id');
  if (rawReturnedId === OWN_PROP_THREW || rawReturnedId !== targetId) {
    const returnedDesc =
      rawReturnedId === OWN_PROP_THREW ? 'throwing getter' : JSON.stringify(rawReturnedId);
    throw new Error(
      `Failed to publish ${modelKey}: PostgREST update returned mismatched row id ${returnedDesc}, expected ${JSON.stringify(targetId)} (${publishedBefore} published before it)`
    );
  }
  return updatedRow;
}

export const CORE_TECH_CATEGORY_SLUGS: ReadonlySet<string> = new Set(RATING_DEVICE_CATEGORIES);

export const WAVE_E_ALL_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...WAVE_E1_CATEGORY_SLUGS,
  ...WAVE_E2_SERVICE_CATEGORY_SLUGS,
  ...WAVE_E3_CATEGORY_SLUGS,
  ...WAVE_E4_PLACE_CATEGORY_SLUGS,
  ...WAVE_E5_PLACE_CATEGORY_SLUGS,
  ...WAVE_E5_SERVICE_CATEGORY_SLUGS,
  ...WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  ...WAVE_E6_SERVICE_CATEGORY_SLUGS,
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  ...HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  ...SCHOOL_PLACE_CATEGORY_SLUGS,
  ...ORGANIZATION_CATEGORY_SLUGS,
];

export const WAVE_E_CATEGORY_SLUGS: ReadonlySet<string> = new Set(WAVE_E_ALL_CATEGORY_SLUGS);

const SERVICE_EXPECTED_CURRENCY: Readonly<Record<string, 'PCT' | 'VND'>> = {
  'bank-savings': 'PCT',
  'internet-telecom': 'VND',
  'credit-cards': 'VND',
  'vps-hosting': 'VND',
};

const PLACEHOLDER_IDENTITY_SEGMENTS: ReadonlySet<string> = new Set([
  UNKEYED_MODEL_SEGMENT,
  'unknown',
  'placeholder',
  'null',
  'undefined',
  'none',
  'tbd',
]);

const PLACEHOLDER_VARIANT_SEGMENTS: ReadonlySet<string> = new Set([
  UNKEYED_MODEL_SEGMENT,
  'placeholder',
  'null',
  'undefined',
  'tbd',
]);

export interface PublishMastersArgs {
  readonly only: string[];
  readonly apply: boolean;
  readonly expect?: number;
}

export interface CrawledPublishArgs {
  readonly crawled: true;
  readonly categories: string[];
  readonly only?: string[];
  readonly limit?: number;
  readonly rejectUnknownBrand: boolean;
  readonly apply: boolean;
  readonly expect?: number;
}

function parseCommaList(raw: string, emptyError: string): string[] {
  const items = [
    ...new Set(
      raw
        .split(',')
        .map(item => item.trim())
        .filter(Boolean)
    ),
  ];
  if (items.length === 0) throw new Error(emptyError);
  return items;
}

function parseWholeNumber(raw: string, flagName: string): number {
  if (typeof raw !== 'string' || raw.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(raw)) {
    throw new Error(`${flagName} needs a whole number, got ${JSON.stringify(raw)}`);
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${flagName} needs a whole number, got ${JSON.stringify(raw)}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${flagName} needs a safe whole number, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function validateWaveECategories(categories: readonly string[]): string[] {
  const checked = readStrictBoundedArray(categories, MAX_DENSE_ARRAY_ITEMS);
  if (!checked.ok) {
    throw new Error('--category must be a dense array within allowed length bounds');
  }
  const normalized: string[] = [];
  for (const raw of checked.items) {
    const slug =
      typeof raw === 'string' && raw.length <= MAX_CLI_ARG_LENGTH && !/\p{Cc}/u.test(raw)
        ? raw.trim().toLowerCase()
        : '';
    if (!slug) {
      throw new Error('--category needs at least one category slug');
    }
    if (CORE_TECH_CATEGORY_SLUGS.has(slug)) {
      throw new Error(
        `--crawled does not support core tech category ${JSON.stringify(slug)}: use strict seed mode --only <model_key,...> instead`
      );
    }
    if (!WAVE_E_CATEGORY_SLUGS.has(slug)) {
      throw new Error(
        `unknown --crawled category ${JSON.stringify(slug)}: allowed categories are ${WAVE_E_ALL_CATEGORY_SLUGS.join(', ')}`
      );
    }
    if (!normalized.includes(slug)) normalized.push(slug);
  }
  if (normalized.length === 0) {
    throw new Error('--category needs at least one category slug');
  }
  return normalized;
}

/** Parses the job's flags for seed or `--crawled` mode; throws on anything invalid. */
export function parsePublishMastersArgs(
  argv: readonly string[]
): PublishMastersArgs | CrawledPublishArgs {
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

  let keys: string[];
  try {
    keys = Object.keys(argv);
  } catch {
    throw new Error('CLI argument keys could not be read.');
  }
  const indexKeys: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isArrayIndexKey(key, rawLength)) {
      appendItem(indexKeys, key);
    }
  }
  if (indexKeys.length !== rawLength) {
    throw new Error('CLI arguments must not contain sparse holes.');
  }

  const args: string[] = [];
  for (let i = 0; i < indexKeys.length; i += 1) {
    const key = indexKeys[i]!;
    if (!Object.hasOwn(argv, key)) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    let item: unknown;
    try {
      item = argv[Number(key)];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') {
      throw new Error('CLI argument must be a string.');
    }
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item) || hasLoneSurrogate(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    appendItem(args, item);
  }

  let crawled = false;
  let apply = false;
  let onlyRaw: string | undefined;
  let categoryRaw: string | undefined;
  let limitRaw: string | undefined;
  let expectRaw: string | undefined;
  let seenRejectUnknownBrand = false;
  let seenAllowUnknownBrand = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--crawled') {
      if (crawled) throw new Error('--crawled is repeated');
      crawled = true;
      continue;
    }
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
      continue;
    }
    if (arg === '--reject-unknown-brand') {
      if (seenRejectUnknownBrand) throw new Error('--reject-unknown-brand is repeated');
      seenRejectUnknownBrand = true;
      continue;
    }
    if (arg === '--allow-unknown-brand') {
      if (seenAllowUnknownBrand) throw new Error('--allow-unknown-brand is repeated');
      seenAllowUnknownBrand = true;
      continue;
    }
    if (arg === '--only' || arg === '--expect' || arg === '--category' || arg === '--limit') {
      const alreadySet =
        (arg === '--only' && onlyRaw !== undefined) ||
        (arg === '--expect' && expectRaw !== undefined) ||
        (arg === '--category' && categoryRaw !== undefined) ||
        (arg === '--limit' && limitRaw !== undefined);
      if (alreadySet) throw new Error(`${arg} is repeated`);
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--only') onlyRaw = next;
      else if (arg === '--expect') expectRaw = next;
      else if (arg === '--category') categoryRaw = next;
      else limitRaw = next;
      i++;
      continue;
    }
    throw new Error(
      `unknown argument ${JSON.stringify(arg)}: this job takes --only <model_key,...>, --apply, --expect <n> (or --crawled with --category, --limit, --reject-unknown-brand/--allow-unknown-brand)`
    );
  }

  if (!crawled) {
    if (categoryRaw !== undefined) throw new Error('--category requires --crawled');
    if (limitRaw !== undefined) throw new Error('--limit requires --crawled');
    if (seenRejectUnknownBrand) throw new Error('--reject-unknown-brand requires --crawled');
    if (seenAllowUnknownBrand) throw new Error('--allow-unknown-brand requires --crawled');
    if (onlyRaw === undefined) throw new Error('--only is required');
    const only = parseCommaList(onlyRaw, '--only needs at least one model_key');
    const expect = expectRaw !== undefined ? parseWholeNumber(expectRaw, '--expect') : undefined;
    if (apply && expect === undefined) throw new Error('--apply needs --expect');
    return { only, apply, ...(expect !== undefined ? { expect } : {}) };
  }

  if (seenRejectUnknownBrand && seenAllowUnknownBrand) {
    throw new Error('cannot combine --reject-unknown-brand and --allow-unknown-brand');
  }
  const categories =
    categoryRaw !== undefined
      ? validateWaveECategories(
          parseCommaList(categoryRaw, '--category needs at least one category slug')
        )
      : [...WAVE_E_ALL_CATEGORY_SLUGS];
  const only =
    onlyRaw !== undefined
      ? parseCommaList(onlyRaw, '--only needs at least one model_key')
      : undefined;
  let limit: number | undefined;
  if (limitRaw !== undefined) {
    limit = parseWholeNumber(limitRaw, '--limit');
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CRAWLED_LIMIT) {
      throw new Error(`--limit needs an integer between 1 and ${MAX_CRAWLED_LIMIT}`);
    }
  }
  const expect = expectRaw !== undefined ? parseWholeNumber(expectRaw, '--expect') : undefined;
  if (apply && expect === undefined) throw new Error('--apply needs --expect');

  return {
    crawled: true,
    categories,
    ...(only !== undefined ? { only } : {}),
    ...(limit !== undefined ? { limit } : {}),
    rejectUnknownBrand: !seenAllowUnknownBrand,
    apply,
    ...(expect !== undefined ? { expect } : {}),
  };
}

interface MasterRow {
  id: string;
  model_key: string;
  slug: string | null;
  status: string | null;
  category_id: string | null;
  images: unknown;
  thumbnail: unknown;
  specifications: ProductSpecifications | null;
}

/** Why a named master may not be published; empty when it may. */
export function publishBlockers(
  row: MasterRow,
  seed: FlagshipDeviceSeed,
  categoryId: string | null
): string[] {
  if (!isPlainRecord(row)) {
    return ['master row must be a plain object'];
  }
  if (!isPlainRecord(seed)) {
    return ['seed must be a plain object'];
  }
  const problems: string[] = [];
  const rowSlug = readOwnString(row, 'slug');
  const seedSlug = readOwnString(seed, 'slug') ?? '';
  if (!rowSlug) problems.push('no slug');
  else if (rowSlug !== seedSlug) {
    problems.push(`slug ${JSON.stringify(rowSlug)} is not the seed's ${JSON.stringify(seedSlug)}`);
  }
  const rowCategoryId = readOwnString(row, 'category_id');
  const seedCategorySlug = readOwnString(seed, 'categorySlug') ?? '';
  const safeCategoryId =
    typeof categoryId === 'string' && categoryId.length > 0 ? categoryId : null;
  if (!rowCategoryId) problems.push('no category');
  else if (!safeCategoryId) problems.push(`no category ${JSON.stringify(seedCategorySlug)} exists`);
  else if (rowCategoryId !== safeCategoryId) {
    problems.push(
      `category ${JSON.stringify(rowCategoryId)} is not ${JSON.stringify(seedCategorySlug)} (${safeCategoryId})`
    );
  }
  const rawSeedImages = readOwnPropStrict(seed, 'images');
  const seedImagesCheck =
    rawSeedImages === OWN_PROP_THREW
      ? ({ ok: false } as const)
      : readStrictBoundedArray(rawSeedImages, MAX_EMBED_ARRAY_ITEMS);
  const seedImages =
    seedImagesCheck.ok && seedImagesCheck.items.every(item => typeof item === 'string')
      ? (seedImagesCheck.items as string[])
      : [];
  if (seedImages.length === 0) {
    problems.push('the seed has no images');
  } else {
    const rawRowImages = readOwnPropStrict(row, 'images');
    const rowImagesCheck =
      rawRowImages === OWN_PROP_THREW
        ? ({ ok: false } as const)
        : readStrictBoundedArray(rawRowImages, MAX_EMBED_ARRAY_ITEMS);
    const images = rowImagesCheck.ok ? rowImagesCheck.items : [];
    if (
      !rowImagesCheck.ok ||
      images.length !== seedImages.length ||
      images.some((src, i) => src !== seedImages[i])
    ) {
      problems.push(
        `images ${JSON.stringify(images)} are not the seed's ${JSON.stringify(seedImages)} (run the scoped backfill-specs apply first)`
      );
    }
    const rowThumbnail = ownProp(row, 'thumbnail');
    if (rowThumbnail !== seedImages[0]) {
      problems.push(
        `thumbnail ${JSON.stringify(rowThumbnail)} is not ${JSON.stringify(seedImages[0])}`
      );
    }
  }
  const rawSpecs = readOwnPropStrict(row, 'specifications');
  const cleanSpecs =
    rawSpecs === OWN_PROP_THREW || !isPlainRecord(rawSpecs)
      ? undefined
      : copyOwnPlainTree(rawSpecs);
  if (!cleanSpecs || !ProductSpecificationsSchema.safeParse(cleanSpecs).success) {
    problems.push('specifications fail ProductSpecificationsSchema');
  }
  const specsRecord = isPlainRecord(cleanSpecs) ? cleanSpecs : null;
  for (const group of requiredSpecGroups(seedCategorySlug)) {
    if (!specsRecord || !ownProp(specsRecord, group)) {
      problems.push(`missing specification group "${group}"`);
    }
  }
  // A phone or tablet seed always lists its rear cameras: a draft whose camera group is
  // empty never got the seed's specs. Other categories are audited only when their camera
  // group states a rear camera (DOS/Rate#1787).
  const camera = specsRecord ? ownProp(specsRecord, 'camera') : undefined;
  const rearCameraExpected = seedCategorySlug === 'smartphones' || seedCategorySlug === 'tablets';
  if (rearCameraExpected || statesRearCamera(camera as Parameters<typeof statesRearCamera>[0])) {
    const mainCam = readOwnString(camera, 'main_camera');
    if (!mainCam || !mainCam.trim()) problems.push('missing camera.main_camera');
    const secondCam = readOwnString(camera, 'second_camera');
    if (
      !hasSingleRearCamera(camera as Parameters<typeof hasSingleRearCamera>[0]) &&
      (!secondCam || !secondCam.trim())
    ) {
      problems.push('missing camera.second_camera');
    }
  }
  return problems;
}

export interface PublishMastersResult {
  /** Drafts that pass every check, in seed order. */
  readonly planned: string[];
  /** Named masters that were already published (left alone). */
  readonly alreadyPublished: string[];
  readonly published: number;
}

export interface PublishMastersOptions {
  readonly only: readonly string[];
  readonly apply?: boolean;
  readonly expect?: number;
  /** The seed list; the flagship seeds unless a test passes its own. */
  readonly seeds?: readonly FlagshipDeviceSeed[];
}

/**
 * DOS/Rate#2530: publishing flips a master from draft to published, and `refresh_item_stats`
 * prices an Item only from its PUBLISHED variants. The Item is created, and its stats first
 * refreshed, while the variant is still a draft, so without this call a freshly published
 * Item keeps `min_price = 0` and `price_variant_count = 0` until some later ingest touches it.
 * A failed refresh is logged, never thrown: the publish already happened and the repair job
 * (`refresh-item-rollups.ts`) picks the Item up.
 */
export async function refreshItemRollupAfterPublish(
  supabase: RateSupabaseClient,
  itemId: unknown,
  modelKey: string
): Promise<boolean> {
  if (typeof itemId !== 'string' || !itemId.trim() || /\p{Cc}/u.test(itemId)) return false;
  const rpcFn = resolveObjectMethod<(fn: string, args: Record<string, unknown>) => unknown>(
    supabase,
    'rpc'
  );
  if (!rpcFn) return false;
  let rpcRes: unknown;
  try {
    const awaited = await awaitQueryResult(rpcFn('refresh_item_stats', { p_item_id: itemId }));
    rpcRes = awaited.raw;
  } catch (err: unknown) {
    const safeModelKey = typeof modelKey === 'string' ? cleanErrorText(modelKey) : '(unknown)';
    const msg = cleanErrorText(err instanceof Error ? err.message : String(err));
    logger.warn(
      'publish.item_stats_rpc_warn',
      `${safeModelKey}: published, but refresh_item_stats failed for Item ${itemId}: ${msg}`,
      { modelKey: safeModelKey, itemId }
    );
    return false;
  }
  const { errorCode, errorMessage } = readSupabaseResponse(rpcRes, { allowNoContent: true });
  if (errorMessage !== null) {
    const safeModelKey = typeof modelKey === 'string' ? cleanErrorText(modelKey) : '(unknown)';
    logger.warn(
      'publish.item_stats_rpc_warn',
      `${safeModelKey}: published, but refresh_item_stats failed for Item ${itemId}: ${errorMessage}`,
      { modelKey: safeModelKey, itemId, code: errorCode ?? undefined }
    );
    return false;
  }
  return true;
}

/**
 * Plans with reads only, checks `expect`, then writes. Any blocker or a plan of the wrong
 * size stops the run before its first write.
 */
export async function publishSeedMastersWith(
  supabase: RateSupabaseClient,
  options: PublishMastersOptions
): Promise<PublishMastersResult> {
  const safeOptions = isPlainRecord(options) ? options : {};
  const apply = requireOwnOption(safeOptions, 'apply') === true;
  const rawExpect = requireOwnOption(safeOptions, 'expect');
  const expect = rawExpect as number | undefined;
  if (
    expect !== undefined &&
    (typeof expect !== 'number' || !Number.isSafeInteger(expect) || expect < 0)
  ) {
    throw new Error(`expect must be a whole number of masters, got ${String(expect)}`);
  }
  if (apply && expect === undefined) throw new Error('apply needs expect');
  const rawOnly = requireOwnOption(safeOptions, 'only');
  const rawSeeds = requireOwnOption(safeOptions, 'seeds');
  const candidateSeeds =
    rawSeeds === undefined
      ? FLAGSHIP_DEVICES_TO_SEED
      : denseArrayElements<FlagshipDeviceSeed>(rawSeeds, MAX_CATALOG_ARRAY_ITEMS, true).filter(
          isPlainRecord
        );
  const seeds = selectOnlySeeds(rawOnly as readonly string[], candidateSeeds);

  // The seeds' categories, by slug, so a draft filed elsewhere is not published.
  const categoryIds = new Map<string, string | null>();
  const uniqueCategorySlugs = new Set(
    seeds.map(s => readOwnString(s, 'categorySlug')).filter((slug): slug is string => Boolean(slug))
  );
  for (const slug of uniqueCategorySlugs) {
    const catTable = callClientMethod(supabase, 'from', 'categories');
    const catSel = callClientMethod(catTable, 'select', 'id');
    const catEq = callClientMethod(catSel, 'eq', 'slug', slug);
    const catMaybe = callClientMethod(catEq, 'maybeSingle');
    const { raw: catRes } = await awaitQueryResult(catMaybe);
    const { data, errorMessage } = readSupabaseResponse(catRes);
    if (errorMessage !== null)
      throw new Error(`Failed to look up category ${slug}: ${errorMessage}`);
    if (data !== null && !isPlainEnvelope(data)) {
      throw new Error(`Failed to look up category ${slug}: malformed category response data`);
    }
    if (data !== null && readOwnPropStrict(data, 'id') === OWN_PROP_THREW) {
      throw new Error(`Failed to look up category ${slug}: malformed category response data`);
    }
    const id = data !== null ? readOwnNonEmptyId(data, 'id') : null;
    categoryIds.set(slug, id);
  }

  const planned: Array<{
    seed: FlagshipDeviceSeed;
    id: string;
    modelKey: string;
    slug: string;
    thumbnail: string;
  }> = [];
  const alreadyPublished: string[] = [];
  const failures: string[] = [];
  for (const seed of seeds) {
    const modelKey = readOwnNonEmptyId(seed, 'model_key') ?? '';
    const seedCategorySlug = readOwnString(seed, 'categorySlug') ?? '';
    const seedSlug = readOwnString(seed, 'slug') ?? '';
    const rawSeedImages = ownProp(seed, 'images');
    let seedThumbnail: unknown;
    if (safeIsArray(rawSeedImages)) {
      try {
        seedThumbnail = Object.hasOwn(rawSeedImages, '0') ? rawSeedImages[0] : undefined;
      } catch {
        seedThumbnail = undefined;
      }
    }

    const mpTable = callClientMethod(supabase, 'from', 'master_products');
    const mpSel = callClientMethod(
      mpTable,
      'select',
      'id, model_key, slug, status, category_id, images, thumbnail, specifications'
    );
    const mpEq = callClientMethod(mpSel, 'eq', 'model_key', modelKey);
    const mpMaybe = callClientMethod(mpEq, 'maybeSingle');
    const { raw: mpRes } = await awaitQueryResult(mpMaybe);
    const { data, errorMessage } = readSupabaseResponse(mpRes);
    if (errorMessage !== null) throw new Error(`Failed to look up ${modelKey}: ${errorMessage}`);
    if (data === null) {
      failures.push(`${modelKey}: no master row`);
      continue;
    }
    if (!isPlainEnvelope(data)) {
      throw new Error(
        `Failed to look up ${modelKey}: malformed master_products data (no master row)`
      );
    }
    const row = data as unknown as MasterRow;
    const rowStatus = ownProp(row, 'status');
    if (rowStatus === 'published') {
      alreadyPublished.push(modelKey);
      logger.info('publish.already_published', `${modelKey}: already published, left alone`, {
        modelKey,
      });
      continue;
    }
    if (rowStatus !== 'draft') {
      failures.push(`${modelKey}: status ${JSON.stringify(rowStatus)} is not draft`);
      continue;
    }
    const blockers = publishBlockers(row, seed, categoryIds.get(seedCategorySlug) ?? null);
    if (blockers.length > 0) {
      failures.push(`${modelKey}: ${blockers.join('; ')}`);
      continue;
    }
    const rowId = readOwnNonEmptyId(row, 'id');
    if (!rowId) {
      failures.push(`${modelKey}: missing master id`);
      continue;
    }
    const rowThumbnail = ownProp(row, 'thumbnail');
    planned.push({
      seed,
      id: rowId,
      modelKey,
      slug: seedSlug,
      thumbnail: typeof seedThumbnail === 'string' ? seedThumbnail : '',
    });
    logger.info(
      'publish.planned',
      `${modelKey} (${rowId}): ${apply ? 'will publish' : 'DRY-RUN would publish'} (status: draft -> published, thumbnail ${String(rowThumbnail)})`,
      { modelKey, id: rowId }
    );
  }
  if (failures.length > 0) {
    throw new Error(
      `Cannot publish (${failures.length}), nothing written:\n  - ${failures.join('\n  - ')}`
    );
  }

  const plannedKeys = planned.map(p => p.modelKey);
  const matches = expect === undefined ? undefined : planned.length === expect;
  logger.info(
    'publish.plan',
    `Plan [mode=${apply ? 'APPLY' : 'DRY-RUN'}]: ${planned.length} draft(s) to publish, ${alreadyPublished.length} already published${expect === undefined ? '' : `, expected ${expect}${matches ? '' : ' (MISMATCH)'}`}`,
    { planned: plannedKeys, alreadyPublished, expect }
  );
  const seedPin = onlyHint(plannedKeys);
  if (seedPin !== null) logger.info('publish.only', `To pin this plan: ${seedPin}`);
  if (!apply && expect === undefined)
    return { planned: plannedKeys, alreadyPublished, published: 0 };
  if (!matches) {
    throw new Error(
      `--expect ${String(expect)} does not match the plan (${planned.length} draft(s) to publish): nothing written`
    );
  }
  if (!apply) return { planned: plannedKeys, alreadyPublished, published: 0 };

  let published = 0;
  for (const { id, modelKey, slug, thumbnail } of planned) {
    const mpTable = callClientMethod(supabase, 'from', 'master_products');
    const mpUp = callClientMethod(mpTable, 'update', {
      status: 'published',
      updated_at: new Date().toISOString(),
    });
    const mpEqId = callClientMethod(mpUp, 'eq', 'id', id);
    const mpEqStatus = callClientMethod(mpEqId, 'eq', 'status', 'draft');
    const mpEqSlug = callClientMethod(mpEqStatus, 'eq', 'slug', slug);
    const mpEqThumb = callClientMethod(mpEqSlug, 'eq', 'thumbnail', thumbnail);
    const mpSel = callClientMethod(mpEqThumb, 'select', 'id, item_id');
    const { raw: upRes } = await awaitQueryResult(mpSel);
    const { data, errorMessage } = readSupabaseResponse(upRes);
    if (errorMessage !== null) throw new Error(`Failed to publish ${modelKey}: ${errorMessage}`);
    const updatedRow = verifyPublishedUpdateRow(data, id, modelKey, published);
    published++;
    logger.info('publish.published', `${modelKey} (${id}): published`, {
      modelKey,
      id,
    });
    await refreshItemRollupAfterPublish(supabase, ownProp(updatedRow, 'item_id'), modelKey);
  }
  return { planned: plannedKeys, alreadyPublished, published };
}

async function createRateSupabaseClientFromEnv(): Promise<RateSupabaseClient> {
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
  const { createClient } = await import('@supabase/supabase-js');
  return scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
}

/** The job against the database the environment names. */
export async function publishSeedMasters(
  options: PublishMastersOptions
): Promise<PublishMastersResult> {
  const safeOptions = isPlainRecord(options) ? options : {};
  const rawOnly = requireOwnOption(safeOptions, 'only');
  const rawSeeds = requireOwnOption(safeOptions, 'seeds');
  const candidateSeeds =
    rawSeeds === undefined
      ? FLAGSHIP_DEVICES_TO_SEED
      : denseArrayElements<FlagshipDeviceSeed>(rawSeeds, MAX_CATALOG_ARRAY_ITEMS, true).filter(
          isPlainRecord
        );
  // An unknown --only key fails before the client exists.
  selectOnlySeeds(rawOnly as readonly string[], candidateSeeds);
  const supabase = await createRateSupabaseClientFromEnv();
  return publishSeedMastersWith(supabase, options);
}

export interface CrawledMasterRow {
  readonly id?: string | null;
  readonly model_key: string | null;
  readonly slug: string | null;
  readonly name: string | null;
  readonly brand: string | null;
  readonly status: string | null;
  readonly category_id: string | null;
  readonly entity_type: string | null;
  readonly images: unknown;
  readonly thumbnail: unknown;
  readonly specifications: unknown;
}

export interface CrawledListingRow {
  readonly id?: string | null;
  readonly cluster_id?: string | null;
  readonly price_current: number | string | null;
  readonly currency?: string | null;
  readonly availability?: string | null;
  readonly origin?: string | null;
}

export interface CrawledPlaceDetailRow {
  readonly master_id?: string | null;
  readonly place_key: string | null;
  readonly branch_group_key: string | null;
  readonly province_code: string | null;
  readonly address?: string | null;
}

export interface CrawledPublishContext {
  readonly categorySlug: string | null;
  readonly activeListingCount?: number;
  readonly listings?: readonly CrawledListingRow[];
  readonly placeDetail?: CrawledPlaceDetailRow | null;
  readonly rejectUnknownBrand?: boolean;
}

export interface CrawledPublishOptions {
  readonly categories?: readonly string[];
  readonly only?: readonly string[];
  readonly limit?: number;
  readonly rejectUnknownBrand?: boolean;
  readonly apply?: boolean;
  readonly expect?: number;
}

export type CrawledWave =
  'wave_e1' | 'wave_e2' | 'wave_e3' | 'wave_e4' | 'wave_e5' | 'wave_e6' | 'real_estate' | 'wave_2';

export interface CrawledEligibleMaster {
  readonly id: string;
  readonly model_key: string;
  readonly slug: string;
  readonly categorySlug: string;
  readonly wave: CrawledWave;
  readonly thumbnail: string | null;
}

export interface CrawledBlockedMaster {
  readonly id: string | null;
  readonly model_key: string;
  readonly categorySlug: string | null;
  readonly reasons: readonly string[];
}

export interface CrawledSkippedMaster {
  readonly id: string | null;
  readonly model_key: string;
  readonly categorySlug: string | null;
  readonly reason: string;
}

export interface CrawledPublishResult {
  readonly mode: 'crawled';
  readonly dryRun: boolean;
  readonly apply: boolean;
  readonly categories: readonly string[];
  readonly rejectUnknownBrand: boolean;
  readonly limit?: number;
  readonly expect?: number;
  readonly scanned: number;
  readonly alreadyPublished: readonly string[];
  readonly archived: readonly string[];
  readonly eligible: readonly CrawledEligibleMaster[];
  readonly blocked: readonly CrawledBlockedMaster[];
  readonly skipped: readonly CrawledSkippedMaster[];
  readonly published: number;
}

function isNonEmptyCleanString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_TEXT_FIELD_LENGTH &&
    value.trim().length > 0 &&
    !/\p{Cc}/u.test(value) &&
    !hasLoneSurrogate(value)
  );
}

/**
 * A crawled listing (origin="crawl"): evidence that the product exists. Stock state, offer count
 * and price never gate publishing (JOY 2026-12-09, DOS/Rate#3487), so none is read here.
 */
function isCrawledListing(row: CrawledListingRow): boolean {
  if (!isPlainRecord(row)) return false;
  return ownProp(row, 'origin') === 'crawl';
}

function isValidHttpUrl(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_SAFE_URL_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    return false;
  }
  if (!HttpUrlSchema.safeParse(value).success) {
    return false;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || !parsed.hostname) return false;
    return true;
  } catch {
    return false;
  }
}

function collectCommonCrawledBlockers(
  row: CrawledMasterRow,
  context: CrawledPublishContext,
  categorySlug: string,
  problems: string[]
): void {
  const rowStatus = ownProp(row, 'status');
  if (rowStatus !== 'draft') {
    problems.push(`status ${JSON.stringify(rowStatus)} is not "draft"`);
  }

  const rawSlug = readOwnString(row, 'slug');
  if (
    rawSlug === null ||
    rawSlug.length === 0 ||
    rawSlug !== rawSlug.trim() ||
    rawSlug.length > MAX_SLUG_LENGTH ||
    !SLUG_PATTERN.test(rawSlug)
  ) {
    problems.push('missing or invalid slug');
  }

  const rawCategoryId = ownProp(row, 'category_id');
  if (!isNonEmptyCleanString(rawCategoryId)) {
    problems.push('missing category_id');
  } else if (!categorySlug) {
    problems.push(`unknown category_id ${JSON.stringify(rawCategoryId)}`);
  } else if (CORE_TECH_CATEGORY_SLUGS.has(categorySlug)) {
    problems.push(
      `category ${JSON.stringify(categorySlug)} is a core tech category and must use strict seed mode`
    );
  } else if (!WAVE_E_CATEGORY_SLUGS.has(categorySlug)) {
    problems.push(`category ${JSON.stringify(categorySlug)} is not a Wave E1-E6 category`);
  }

  const rawModelKey = readOwnString(row, 'model_key');
  const modelKey =
    rawModelKey !== null &&
    rawModelKey.length <= MAX_TEXT_FIELD_LENGTH &&
    !/\p{Cc}/u.test(rawModelKey) &&
    !hasLoneSurrogate(rawModelKey)
      ? rawModelKey.trim()
      : '';
  if (!modelKey) {
    problems.push('missing model_key');
  } else {
    const parts = modelKey.split(':');
    if (parts.length !== 3 || parts.some(p => p.trim().length === 0)) {
      problems.push('model_key must have 3 non-empty parts');
    } else if (splitModelKey(modelKey) === null) {
      problems.push('model_key format is invalid');
    } else {
      const [brandSeg, modelSeg, variantSeg] = parts as [string, string, string];
      if (
        brandSeg === UNKEYED_MODEL_SEGMENT ||
        modelSeg === UNKEYED_MODEL_SEGMENT ||
        variantSeg === UNKEYED_MODEL_SEGMENT
      ) {
        problems.push('model_key contains unkeyed placeholder');
      } else if (
        PLACEHOLDER_IDENTITY_SEGMENTS.has(brandSeg) ||
        PLACEHOLDER_IDENTITY_SEGMENTS.has(modelSeg) ||
        PLACEHOLDER_VARIANT_SEGMENTS.has(variantSeg)
      ) {
        problems.push('model_key contains placeholder segment');
      }
    }
  }

  const rawName = readOwnString(row, 'name');
  const name =
    rawName !== null && rawName.length <= MAX_TEXT_FIELD_LENGTH && !hasLoneSurrogate(rawName)
      ? rawName.replace(/\p{Cc}+/gu, ' ').trim()
      : '';
  if (!name) problems.push('missing name');

  const rawBrand = readOwnString(row, 'brand');
  const brand =
    rawBrand !== null && rawBrand.length <= MAX_TEXT_FIELD_LENGTH && !hasLoneSurrogate(rawBrand)
      ? rawBrand.replace(/\p{Cc}+/gu, ' ').trim()
      : '';
  if (!brand) problems.push('missing brand');

  const rawRejectUnknownBrand = ownProp(context, 'rejectUnknownBrand');
  const rejectUnknownBrand =
    typeof rawRejectUnknownBrand === 'boolean' ? rawRejectUnknownBrand : true;
  if (rejectUnknownBrand) {
    const brandLower = brand.normalize('NFC').toLowerCase();
    const unknownBrandName =
      brandLower === 'khác' || brandLower === 'khac' || brandLower === 'unknown';
    const unknownBrandKey =
      modelKey.toLowerCase().startsWith('khac:') || modelKey.toLowerCase().startsWith('unknown:');
    if (unknownBrandName || unknownBrandKey) {
      problems.push(
        `unknown brand (${JSON.stringify(brand || modelKey)}) rejected; pass --allow-unknown-brand to override`
      );
    }
  }
}

function collectSpecCrawledBlockers(
  row: CrawledMasterRow,
  categorySlug: string,
  problems: string[]
): void {
  const rawSpecs = readOwnPropStrict(row, 'specifications');
  const cleanSpecs =
    rawSpecs === OWN_PROP_THREW || !isPlainRecord(rawSpecs)
      ? undefined
      : copyOwnPlainTree(rawSpecs);
  const parsedSpecs =
    cleanSpecs !== undefined
      ? ProductSpecificationsSchema.safeParse(cleanSpecs)
      : ({ success: false } as const);
  if (!parsedSpecs.success) {
    problems.push('specifications fail ProductSpecificationsSchema');
    return;
  }
  const specs = isPlainRecord(parsedSpecs.data) ? parsedSpecs.data : {};
  const rawAvailability = ownProp(specs, 'availability');
  const availability = isPlainRecord(rawAvailability) ? rawAvailability : null;
  const hasAvailabilityValue =
    availability !== null &&
    ownSafeKeys(availability).some(key => {
      const val = ownProp(availability, key);
      return typeof val === 'string' && val.trim().length > 0;
    });
  if (!hasAvailabilityValue) {
    problems.push('specifications missing non-empty availability group');
  }
  if (WAVE_E_CATEGORY_SLUGS.has(categorySlug)) {
    for (const group of auditedSpecGroups(categorySlug)) {
      if (!ownProp(specs, group)) problems.push(`missing specification group "${group}"`);
    }
    const rawSpecCategorySlug = readOwnString(specs, 'category_slug');
    const specCategorySlug =
      rawSpecCategorySlug !== null && !/\p{Cc}/u.test(rawSpecCategorySlug)
        ? rawSpecCategorySlug.trim().toLowerCase()
        : '';
    if (!specCategorySlug) {
      problems.push('specifications missing category_slug');
    } else if (specCategorySlug !== categorySlug) {
      problems.push(
        `specifications.category_slug ${JSON.stringify(rawSpecCategorySlug)} does not match ${JSON.stringify(categorySlug)}`
      );
    }
  }
}

function listingMatchesExpectedCurrency(
  listing: CrawledListingRow,
  expectedCurrency: 'PCT' | 'VND'
): boolean {
  const currency = ownProp(listing, 'currency');
  if (expectedCurrency === 'VND') {
    return currency === undefined || currency === null || currency === 'VND';
  }
  return currency === expectedCurrency;
}

/** The product waves (E1, E3, E6 products): a master needs a category and a picture to publish. */
function isCrawledProductCategory(categorySlug: string): boolean {
  return (
    WAVE_E1_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug) ||
    WAVE_E3_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug) ||
    WAVE_E6_PRODUCT_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)
  );
}

function resolveWaveForCategory(categorySlug: string): CrawledWave | null {
  if (WAVE_E1_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)) return 'wave_e1';
  if (WAVE_E2_SERVICE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)) return 'wave_e2';
  if (WAVE_E3_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)) return 'wave_e3';
  if (WAVE_E4_PLACE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)) return 'wave_e4';
  if (
    WAVE_E5_PLACE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug) ||
    WAVE_E5_SERVICE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)
  )
    return 'wave_e5';
  if (
    WAVE_E6_PRODUCT_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug) ||
    WAVE_E6_SERVICE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)
  )
    return 'wave_e6';
  if (
    REAL_ESTATE_PLACE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug) ||
    ORGANIZATION_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)
  )
    return 'real_estate';
  if (BANK_BRANCH_PLACE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)) return 'wave_2';
  if (
    HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug) ||
    SCHOOL_PLACE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)
  )
    return 'wave_e4';
  return null;
}

function checkActiveCrawledListing(
  context: CrawledPublishContext,
  expectedCurrency: 'PCT' | 'VND',
  problems: string[],
  options: { readonly requireListingsArray?: boolean } = {}
): void {
  const rawListings = readOwnPropStrict(context, 'listings');
  if (rawListings === OWN_PROP_THREW) {
    problems.push(
      `requires at least 1 crawled (origin="crawl") rate.products listing (any stock state or price) with currency ${expectedCurrency}`
    );
    return;
  }
  const rawActiveCount = ownProp(context, 'activeListingCount');
  const activeCount =
    typeof rawActiveCount === 'number' && Number.isFinite(rawActiveCount)
      ? normalizeZero(Math.max(0, Math.floor(rawActiveCount)))
      : null;

  if (safeIsArray(rawListings)) {
    const listings = denseArrayElements<CrawledListingRow>(
      rawListings,
      MAX_CATALOG_ARRAY_ITEMS,
      true
    );
    const crawledListings = listings.filter(isCrawledListing);
    const matchingCurrency = crawledListings.filter(listing =>
      listingMatchesExpectedCurrency(listing, expectedCurrency)
    );
    const effectiveCount =
      activeCount !== null
        ? Math.min(matchingCurrency.length, activeCount)
        : matchingCurrency.length;
    if (effectiveCount >= 1) return;
    if (crawledListings.length > 0) {
      const found = [
        ...new Set(crawledListings.map(l => String(ownProp(l, 'currency') ?? 'null'))),
      ];
      problems.push(
        `requires a crawled (origin="crawl") rate.products listing with currency ${expectedCurrency} (found ${found.join(', ')})`
      );
      return;
    }
    problems.push(
      `requires at least 1 crawled (origin="crawl") rate.products listing (any stock state or price) with currency ${expectedCurrency}`
    );
    return;
  }
  if (ownProp(options, 'requireListingsArray') === true) {
    problems.push(
      `requires explicit rate.products listings array to verify currency ${expectedCurrency} and origin="crawl"`
    );
    return;
  }
  if ((activeCount ?? 0) < 1) {
    problems.push(
      `requires at least 1 crawled (origin="crawl") rate.products listing (any stock state or price) with currency ${expectedCurrency}`
    );
  }
}

function collectWaveCrawledBlockers(
  row: CrawledMasterRow,
  context: CrawledPublishContext,
  categorySlug: string,
  problems: string[]
): void {
  if (!WAVE_E_CATEGORY_SLUGS.has(categorySlug)) return;

  const entityType = ownProp(row, 'entity_type');

  if (
    WAVE_E1_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug) ||
    WAVE_E3_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug) ||
    WAVE_E6_PRODUCT_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)
  ) {
    if (entityType !== 'product') {
      problems.push(
        `entity_type ${JSON.stringify(entityType)} must be "product" for ${categorySlug}`
      );
    }
    checkActiveCrawledListing(context, 'VND', problems);
    if (!isValidHttpUrl(ownProp(row, 'thumbnail'))) {
      problems.push('missing or invalid HTTP/HTTPS thumbnail');
    }
    const rawImages = readOwnPropStrict(row, 'images');
    if (rawImages === OWN_PROP_THREW || !safeIsArray(rawImages)) {
      problems.push('missing images array');
    } else {
      const checkedImages = readStrictBoundedArray(rawImages, MAX_EMBED_ARRAY_ITEMS);
      if (!checkedImages.ok) {
        if (denseArrayElements(rawImages, MAX_EMBED_ARRAY_ITEMS).length === 0) {
          problems.push('missing images array');
        } else {
          problems.push('images must contain only valid HTTP/HTTPS URLs');
        }
      } else if (checkedImages.items.length === 0) {
        problems.push('missing images array');
      } else if (!checkedImages.items.every(img => isValidHttpUrl(img))) {
        problems.push('images must contain only valid HTTP/HTTPS URLs');
      }
    }
    return;
  }

  if (SERVICE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)) {
    if (entityType !== 'service') {
      problems.push(
        `entity_type ${JSON.stringify(entityType)} must be "service" for ${categorySlug}`
      );
    }
    checkActiveCrawledListing(context, SERVICE_EXPECTED_CURRENCY[categorySlug] ?? 'VND', problems, {
      requireListingsArray: true,
    });
    return;
  }

  if (PLACE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)) {
    if (entityType !== 'place') {
      problems.push(
        `entity_type ${JSON.stringify(entityType)} must be "place" for ${categorySlug}`
      );
    }
    const rawDetail = readOwnPropStrict(context, 'placeDetail');
    const detail = rawDetail !== OWN_PROP_THREW && isPlainRecord(rawDetail) ? rawDetail : null;
    if (!detail) {
      problems.push('missing linked rate.place_details row');
      return;
    }
    const placeKey = ownProp(detail, 'place_key');
    if (!isNonEmptyCleanString(placeKey)) {
      problems.push('place_details missing place_key');
    }
    const branchGroupKey = ownProp(detail, 'branch_group_key');
    if (!isNonEmptyCleanString(branchGroupKey)) {
      problems.push('place_details missing branch_group_key');
    }
    const provinceCode = ownProp(detail, 'province_code');
    if (!isNonEmptyCleanString(provinceCode)) {
      problems.push('place_details missing province_code');
    } else if (provinceCode.trim() === UNRESOLVED_PLACE_PROVINCE) {
      // DOS/Rate#2534: `vn` puts the wrong place word in the page title and a `-vn-` slug.
      const address = readOwnString(detail, 'address');
      const fromAddress = resolveProvinceCodeFromAddress(address);
      problems.push(
        fromAddress
          ? `place_details province_code is unresolved ("vn"); its address names ${JSON.stringify(fromAddress)}: fix the province first`
          : 'place_details province_code is unresolved ("vn"): resolve the province first'
      );
    }
    problems.push(
      ...placeScriptBlockers(readOwnString(row, 'name'), readOwnString(detail, 'address'))
    );
    // A place source can label a Vietnamese branch with another branch's name abroad
    // ("Anytime Fitness Sec-7 Dwarka Delhi" on a Thu Duc gym, DOS/Rate#2200): never publish
    // it. Only a sector-marker tail counts; a bare city word is a real venue ("Taj Mumbai").
    const rowBrand = readOwnString(row, 'brand');
    const foreignInBrand = foreignBranchLabelInBrand(rowBrand);
    if (foreignInBrand !== null) {
      problems.push(
        `brand ${JSON.stringify(rowBrand)} carries a foreign branch label (${JSON.stringify(foreignInBrand)})`
      );
    }
    const foreignInGroup = foreignBranchLabelInBrand(
      typeof branchGroupKey === 'string' ? branchGroupKey.replace(/-/g, ' ') : null
    );
    if (foreignInGroup !== null) {
      problems.push(
        `place_details branch_group_key ${JSON.stringify(branchGroupKey)} carries a foreign branch label (${JSON.stringify(foreignInGroup)})`
      );
    }
    return;
  }

  if (ORGANIZATION_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)) {
    if (entityType !== 'organization') {
      problems.push(
        `entity_type ${JSON.stringify(entityType)} must be "organization" for ${categorySlug}`
      );
    }
  }
}

/**
 * Pure wave-aware predicate returning publish blockers for a crawled Wave E1-E5 master;
 * returns an empty array when the draft master is eligible to publish.
 */
export function crawledPublishBlockers(
  row: CrawledMasterRow,
  context: CrawledPublishContext
): string[] {
  if (!isPlainRecord(row)) {
    return ['master row must be a plain object'];
  }
  if (!isPlainRecord(context)) {
    return ['publish context must be a plain object'];
  }
  const problems: string[] = [];
  const rawCategorySlug = readOwnString(context, 'categorySlug');
  const categorySlug =
    rawCategorySlug !== null &&
    rawCategorySlug.length <= MAX_SLUG_LENGTH &&
    !/\p{Cc}/u.test(rawCategorySlug) &&
    !hasLoneSurrogate(rawCategorySlug)
      ? rawCategorySlug.trim().toLowerCase()
      : '';
  collectCommonCrawledBlockers(row, context, categorySlug, problems);
  collectSpecCrawledBlockers(row, categorySlug, problems);
  collectWaveCrawledBlockers(row, context, categorySlug, problems);
  return problems;
}

function chunks<T>(items: readonly T[], size = IN_CHUNK_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

interface FetchPagedByKeyOptions {
  readonly applyFilter?: (query: unknown) => unknown;
  /**
   * Stops pagination when a page has fewer than `PAGE_ROWS` (1000) items.
   * Used ONLY for `categories` so unmodified legacy single-page category mocks
   * that ignore `.gt()` stay compatible while still paginating past Supabase's
   * default 1000-row PostgREST limit. Larger tables (`master_products`,
   * `products`, `place_details`) keep `stopOnShortPage: false` so lowered
   * PostgREST `max-rows` caps (e.g. 500) never silently truncate rows.
   */
  readonly stopOnShortPage?: boolean;
}

async function fetchPagedByKey<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  keyColumn: string,
  options: FetchPagedByKeyOptions = {}
): Promise<T[]> {
  const applyFilter = options.applyFilter;
  const stopOnShortPage = options.stopOnShortPage === true;
  const rows: T[] = [];
  const seenCursors = new Set<string>();
  let last: string | null = null;
  let nonEmptyPages = 0;

  for (;;) {
    const tableBuilder = callClientMethod(supabase, 'from', table);
    let query = callClientMethod(tableBuilder, 'select', columns);
    if (applyFilter) {
      query = applyFilter(query);
    }
    if (last !== null) {
      query = callClientMethod(query, 'gt', keyColumn, last);
    }
    query = callClientMethod(query, 'order', keyColumn);
    query = callClientMethod(query, 'limit', PAGE_ROWS);
    const { raw: pageRes } = await awaitQueryResult(query);
    const { data: rawData, errorMessage } = readSupabaseResponse(pageRes);
    if (errorMessage !== null) {
      throw new Error(`Failed to fetch ${table}: ${errorMessage}`);
    }
    const densePage = readPageArrayElements(rawData, table);
    if (densePage.length === 0) return rows;
    nonEmptyPages += 1;
    if (nonEmptyPages > MAX_FETCH_ALL_PAGES_CEILING) {
      throw new Error(
        `Failed to fetch ${table}: exceeded maxPages (${MAX_FETCH_ALL_PAGES_CEILING})`
      );
    }
    for (const item of densePage) {
      if (rows.length >= MAX_CATALOG_ARRAY_ITEMS) {
        throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
      }
      if (isPlainRecord(item)) {
        rows.push(item as unknown as T);
      }
    }
    if (stopOnShortPage && densePage.length < PAGE_ROWS) {
      return rows;
    }
    const tail = densePage[densePage.length - 1];
    const rawCursor = isPlainRecord(tail) ? readOwnPropStrict(tail, keyColumn) : undefined;
    const nextCursor =
      rawCursor === OWN_PROP_THREW
        ? ''
        : typeof rawCursor === 'string'
          ? rawCursor
          : typeof rawCursor === 'number' && Number.isFinite(rawCursor)
            ? String(Object.is(rawCursor, -0) ? 0 : rawCursor)
            : '';
    if (
      !nextCursor ||
      !nextCursor.trim() ||
      /\p{Cc}/u.test(nextCursor) ||
      hasLoneSurrogate(nextCursor)
    ) {
      throw new Error(`Failed to fetch ${table}: missing key "${keyColumn}" on page tail row`);
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(
        `Failed to fetch ${table}: keyset cursor "${keyColumn}" did not advance past "${nextCursor}"`
      );
    }
    seenCursors.add(nextCursor);
    last = nextCursor;
  }
}

async function selectInByKey<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  filterColumn: string,
  values: readonly string[],
  keyColumn = 'id'
): Promise<T[]> {
  const safeValues = denseArrayElements<string>(values, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    (v): v is string => typeof v === 'string' && v.length > 0
  );
  const uniqueValues = [...new Set(safeValues)];
  if (uniqueValues.length === 0) return [];
  const rows: T[] = [];
  for (const part of chunks(uniqueValues, IN_CHUNK_SIZE)) {
    const fetched = await fetchPagedByKey<T>(supabase, table, columns, keyColumn, {
      applyFilter: query => callClientMethod(query, 'in', filterColumn, part),
      stopOnShortPage: false,
    });
    for (const row of fetched) {
      if (rows.length >= MAX_CATALOG_ARRAY_ITEMS) {
        throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
      }
      rows.push(row);
    }
  }
  return rows;
}

function compareStringsDeterministic(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeCrawledOptions(options: CrawledPublishOptions): {
  readonly apply: boolean;
  readonly categories: string[];
  readonly only?: string[];
  readonly limit?: number;
  readonly rejectUnknownBrand: boolean;
  readonly expect?: number;
} {
  if (!isPlainRecord(options)) {
    throw new Error('CrawledPublishOptions must be a plain object');
  }
  const apply = requireOwnOption(options, 'apply') === true;
  const rawCategories = requireOwnOption(options, 'categories');
  const categories =
    rawCategories !== undefined
      ? validateWaveECategories(rawCategories as readonly string[])
      : [...WAVE_E_ALL_CATEGORY_SLUGS];
  const rawOnly = requireOwnOption(options, 'only');
  let only: string[] | undefined;
  if (rawOnly !== undefined) {
    if (!safeIsArray(rawOnly)) {
      throw new Error('--only must be an array of model_keys');
    }
    const safeOnly = denseArrayElements(rawOnly, MAX_CATALOG_ARRAY_ITEMS, true);
    only = [
      ...new Set(
        safeOnly
          .map(k =>
            typeof k === 'string' && !/\p{Cc}/u.test(k) && !hasLoneSurrogate(k) ? k.trim() : ''
          )
          .filter(Boolean)
      ),
    ];
    if (only.length === 0) throw new Error('--only needs at least one model_key');
  }
  const rawLimit = requireOwnOption(options, 'limit');
  const limit = rawLimit as number | undefined;
  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_CRAWLED_LIMIT)
  ) {
    throw new Error(
      `limit must be an integer between 1 and ${MAX_CRAWLED_LIMIT}, got ${String(limit)}`
    );
  }
  const rawExpect = requireOwnOption(options, 'expect');
  const expect = rawExpect as number | undefined;
  if (
    expect !== undefined &&
    (typeof expect !== 'number' || !Number.isSafeInteger(expect) || expect < 0)
  ) {
    throw new Error(`expect must be a whole number of masters, got ${String(expect)}`);
  }
  if (apply && expect === undefined) throw new Error('apply needs expect');
  const rawRejectUnknownBrand = requireOwnOption(options, 'rejectUnknownBrand');
  if (rawRejectUnknownBrand !== undefined && typeof rawRejectUnknownBrand !== 'boolean') {
    throw new Error('rejectUnknownBrand must be a boolean');
  }
  const out = Object.create(null) as {
    apply: boolean;
    categories: string[];
    only?: string[];
    limit?: number;
    rejectUnknownBrand: boolean;
    expect?: number;
  };
  setOwnProperty(out, 'apply', apply);
  setOwnProperty(out, 'categories', categories);
  if (only !== undefined) setOwnProperty(out, 'only', only);
  if (limit !== undefined) setOwnProperty(out, 'limit', normalizeZero(limit));
  setOwnProperty(out, 'rejectUnknownBrand', rawRejectUnknownBrand ?? true);
  if (expect !== undefined) setOwnProperty(out, 'expect', normalizeZero(expect));
  return out;
}

function logBatchMeta(event: string, prefix: string, items: readonly unknown[]): void {
  const BATCH = 50;
  if (items.length <= BATCH) return;
  const totalBatches = Math.ceil(items.length / BATCH);
  for (let i = 0; i < totalBatches; i++) {
    logger.info(event, `${prefix} (batch ${i + 1}/${totalBatches})`, {
      batch: i + 1,
      totalBatches,
      items: items.slice(i * BATCH, (i + 1) * BATCH),
    });
  }
}

const CRAWLED_MASTER_COLUMNS =
  'id, model_key, slug, name, brand, status, category_id, entity_type, images, thumbnail, specifications';

/**
 * Audits and optionally publishes Wave E1-E5 crawled draft masters in `rate.master_products`.
 * Dry-run by default; requires both `apply: true` and matching `expect` before any write.
 */
export async function runCrawledPublish(
  supabase: RateSupabaseClient,
  options: CrawledPublishOptions = {}
): Promise<CrawledPublishResult> {
  const cfg = normalizeCrawledOptions(options);
  const requestedCategorySet = new Set<string>(cfg.categories);

  const categories = await fetchPagedByKey<{ id?: unknown; slug?: unknown }>(
    supabase,
    'categories',
    'id, slug',
    'id',
    { stopOnShortPage: true }
  );
  const categoryIdBySlug = new Map<string, string>();
  const categorySlugById = new Map<string, string>();
  for (const cat of categories) {
    if (
      readOwnPropStrict(cat, 'slug') === OWN_PROP_THREW ||
      readOwnPropStrict(cat, 'id') === OWN_PROP_THREW
    ) {
      throw new Error('Failed to fetch categories: unreadable category row');
    }
    const rawSlug = readOwnString(cat, 'slug');
    const rawId = readOwnString(cat, 'id');
    const slug = rawSlug !== null && !/\p{Cc}/u.test(rawSlug) ? rawSlug.trim().toLowerCase() : '';
    const id =
      rawId !== null && !/\p{Cc}/u.test(rawId) && !isUnsafeObjectKey(rawId.trim())
        ? rawId.trim()
        : '';
    if (slug && id) {
      categoryIdBySlug.set(slug, id);
      categorySlugById.set(id, slug);
    }
  }

  const targetCategoryIds = cfg.categories
    .map(slug => categoryIdBySlug.get(slug))
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  const masterRows = cfg.only
    ? await selectInByKey<CrawledMasterRow>(
        supabase,
        'master_products',
        CRAWLED_MASTER_COLUMNS,
        'model_key',
        cfg.only
      )
    : await selectInByKey<CrawledMasterRow>(
        supabase,
        'master_products',
        CRAWLED_MASTER_COLUMNS,
        'category_id',
        targetCategoryIds
      );

  const sortedRows = [...masterRows].sort((a, b) => {
    const keyCmp = compareStringsDeterministic(
      readOwnString(a, 'model_key') ?? '',
      readOwnString(b, 'model_key') ?? ''
    );
    if (keyCmp !== 0) return keyCmp;
    return compareStringsDeterministic(readOwnString(a, 'id') ?? '', readOwnString(b, 'id') ?? '');
  });

  const foundModelKeys = new Set<string>();
  const alreadyPublished: string[] = [];
  const archived: string[] = [];
  const skipped: CrawledSkippedMaster[] = [];
  const blocked: CrawledBlockedMaster[] = [];
  const draftCandidates: Array<{
    row: CrawledMasterRow;
    id: string;
    modelKey: string;
    categorySlug: string | null;
  }> = [];

  for (const row of sortedRows) {
    const rawModelKey = readOwnString(row, 'model_key');
    const modelKey = rawModelKey !== null && !/\p{Cc}/u.test(rawModelKey) ? rawModelKey.trim() : '';
    if (modelKey) foundModelKeys.add(modelKey);
    const rawId = ownProp(row, 'id');
    const id =
      isNonEmptyCleanString(rawId) && !isUnsafeObjectKey(rawId.trim()) ? rawId.trim() : null;
    const rawCategoryId = ownProp(row, 'category_id');
    const categorySlug = isNonEmptyCleanString(rawCategoryId)
      ? (categorySlugById.get(rawCategoryId.trim()) ?? null)
      : null;

    if (
      cfg.only &&
      categorySlug !== null &&
      WAVE_E_CATEGORY_SLUGS.has(categorySlug) &&
      !requestedCategorySet.has(categorySlug)
    ) {
      skipped.push({
        id,
        model_key: modelKey || '(no-model-key)',
        categorySlug,
        reason: `category ${JSON.stringify(categorySlug)} is outside selected categories`,
      });
      continue;
    }

    const rowStatus = ownProp(row, 'status');
    if (
      rowStatus === 'published' &&
      categorySlug !== null &&
      WAVE_E_CATEGORY_SLUGS.has(categorySlug)
    ) {
      alreadyPublished.push(modelKey || id || '(unknown)');
      continue;
    }

    if (
      rowStatus === 'archived' &&
      categorySlug !== null &&
      WAVE_E_CATEGORY_SLUGS.has(categorySlug)
    ) {
      archived.push(modelKey || id || '(unknown)');
      continue;
    }

    if (!id) {
      blocked.push({
        id: null,
        model_key: modelKey || '(no-model-key)',
        categorySlug,
        reasons: ['missing master id'],
      });
      continue;
    }

    draftCandidates.push({ row, id, modelKey, categorySlug });
  }

  if (cfg.only) {
    const missingKeys = [...cfg.only]
      .filter(k => !foundModelKeys.has(k))
      .sort(compareStringsDeterministic);
    // A key that matches no master may be one a re-key renamed (DOS/Rate#3652).
    const renamed = await findRenamedKeys(supabase, missingKeys);
    for (const missingKey of missingKeys) {
      const live = renamed.get(missingKey);
      blocked.push({
        id: null,
        model_key: missingKey,
        categorySlug: null,
        reasons: [
          live && live.length > 0
            ? `no master row (renamed to ${live.join(', ')})`
            : 'no master row',
        ],
      });
    }
    // An apply never goes on without a key it was told to publish (DOS/Rate#3558); a dry run reports it.
    if (cfg.apply && missingKeys.length > 0) {
      throw new Error(
        `--only names no master: ${await listKeysWithRenames(supabase, missingKeys)}: nothing written`
      );
    }
  }

  const listingMasterIds = draftCandidates
    .filter(
      c =>
        ownProp(c.row, 'status') === 'draft' &&
        c.categorySlug !== null &&
        (WAVE_E1_CATEGORY_SLUGS.has(c.categorySlug as CanonicalCategorySlug) ||
          SERVICE_CATEGORY_SLUGS.has(c.categorySlug as CanonicalCategorySlug) ||
          WAVE_E3_CATEGORY_SLUGS.has(c.categorySlug as CanonicalCategorySlug) ||
          WAVE_E6_PRODUCT_CATEGORY_SLUGS.has(c.categorySlug as CanonicalCategorySlug))
    )
    .map(c => c.id);

  const placeMasterIds = draftCandidates
    .filter(
      c =>
        ownProp(c.row, 'status') === 'draft' &&
        c.categorySlug !== null &&
        PLACE_CATEGORY_SLUGS.has(c.categorySlug as CanonicalCategorySlug)
    )
    .map(c => c.id);

  const [listingRows, placeDetailRows] = await Promise.all([
    selectInByKey<CrawledListingRow>(
      supabase,
      'products',
      'id, cluster_id, price_current, currency, availability, origin',
      'cluster_id',
      listingMasterIds
    ),
    selectInByKey<CrawledPlaceDetailRow>(
      supabase,
      'place_details',
      'master_id, place_key, branch_group_key, province_code, address',
      'master_id',
      placeMasterIds,
      'master_id'
    ),
  ]);

  const listingsByMasterId = new Map<string, CrawledListingRow[]>();
  for (const listing of listingRows) {
    const clusterId = ownProp(listing, 'cluster_id');
    if (!isNonEmptyCleanString(clusterId)) continue;
    const masterId = clusterId.trim();
    const list = listingsByMasterId.get(masterId) ?? [];
    list.push(listing);
    listingsByMasterId.set(masterId, list);
  }

  const placeDetailByMasterId = new Map<string, CrawledPlaceDetailRow>();
  for (const detail of placeDetailRows) {
    const masterId = ownProp(detail, 'master_id');
    if (!isNonEmptyCleanString(masterId)) continue;
    placeDetailByMasterId.set(masterId.trim(), detail);
  }

  const passingDrafts: CrawledEligibleMaster[] = [];
  // The category each planned master had: the apply writes only while it is still the same.
  const plannedCategoryIdById = new Map<string, string>();
  for (const candidate of draftCandidates) {
    const reasons = crawledPublishBlockers(candidate.row, {
      categorySlug: candidate.categorySlug,
      listings: listingsByMasterId.get(candidate.id) ?? [],
      placeDetail: placeDetailByMasterId.get(candidate.id) ?? null,
      rejectUnknownBrand: cfg.rejectUnknownBrand,
    });
    if (reasons.length > 0) {
      blocked.push({
        id: candidate.id,
        model_key: candidate.modelKey || '(no-model-key)',
        categorySlug: candidate.categorySlug,
        reasons,
      });
      continue;
    }
    const slug = readOwnString(candidate.row, 'slug') ?? '';
    const categorySlug = candidate.categorySlug!;
    // An empty id (not reachable: the blockers passed) would match no row, so the write fails closed.
    plannedCategoryIdById.set(
      candidate.id,
      (readOwnString(candidate.row, 'category_id') ?? '').trim()
    );
    const wave = resolveWaveForCategory(categorySlug)!;
    const rawThumb = ownProp(candidate.row, 'thumbnail');
    const thumbnail = typeof rawThumb === 'string' ? rawThumb : null;
    passingDrafts.push({
      id: candidate.id,
      model_key: candidate.modelKey,
      slug,
      categorySlug,
      wave,
      thumbnail,
    });
  }

  const eligible = cfg.limit !== undefined ? passingDrafts.slice(0, cfg.limit) : passingDrafts;
  const limitSkipped = cfg.limit !== undefined ? passingDrafts.slice(cfg.limit) : [];
  for (const item of limitSkipped) {
    skipped.push({
      id: item.id,
      model_key: item.model_key,
      categorySlug: item.categorySlug,
      reason: `skipped by --limit ${cfg.limit}`,
    });
  }

  const expectMatches = cfg.expect === undefined ? undefined : eligible.length === cfg.expect;
  logger.info(
    'publish.crawled_plan',
    `Crawled Plan [mode=${cfg.apply ? 'APPLY' : 'DRY-RUN'}]: scanned=${sortedRows.length}, eligible=${eligible.length}, alreadyPublished=${alreadyPublished.length}, archived=${archived.length}, blocked=${blocked.length}, skipped=${skipped.length}${cfg.expect === undefined ? '' : `, expected=${cfg.expect}${expectMatches ? '' : ' (MISMATCH)'}`}`,
    {
      mode: 'crawled',
      dryRun: !cfg.apply,
      apply: cfg.apply,
      categories: cfg.categories,
      rejectUnknownBrand: cfg.rejectUnknownBrand,
      ...(cfg.limit !== undefined ? { limit: cfg.limit } : {}),
      ...(cfg.expect !== undefined ? { expect: cfg.expect } : {}),
      scanned: sortedRows.length,
      alreadyPublished,
      archived,
      eligible,
      blocked,
      skipped,
    }
  );
  const crawledPin = onlyHint(eligible.map(item => item.model_key).filter(Boolean));
  if (crawledPin !== null) logger.info('publish.crawled_only', `To pin this plan: ${crawledPin}`);
  logBatchMeta('publish.crawled_eligible_batch', 'Crawled eligible masters', eligible);
  logBatchMeta('publish.crawled_blocked_batch', 'Crawled blocked masters', blocked);
  logBatchMeta('publish.crawled_skipped_batch', 'Crawled skipped masters', skipped);

  if (cfg.expect !== undefined && !expectMatches) {
    throw new Error(
      `--expect ${String(cfg.expect)} does not match the crawled plan (${eligible.length} eligible draft(s) to publish): nothing written`
    );
  }

  if (!cfg.apply) {
    return {
      mode: 'crawled',
      dryRun: true,
      apply: false,
      categories: cfg.categories,
      rejectUnknownBrand: cfg.rejectUnknownBrand,
      ...(cfg.limit !== undefined ? { limit: cfg.limit } : {}),
      ...(cfg.expect !== undefined ? { expect: cfg.expect } : {}),
      scanned: sortedRows.length,
      alreadyPublished,
      archived,
      eligible,
      blocked,
      skipped,
      published: 0,
    };
  }

  let published = 0;
  for (const item of eligible) {
    const nowIso = new Date().toISOString();
    const mpTable = callClientMethod(supabase, 'from', 'master_products');
    const mpUp = callClientMethod(mpTable, 'update', {
      status: 'published',
      updated_at: nowIso,
    });
    const mpEqId = callClientMethod(mpUp, 'eq', 'id', item.id);
    const mpEqStatus = callClientMethod(mpEqId, 'eq', 'status', 'draft');
    let updateQuery = callClientMethod(mpEqStatus, 'eq', 'slug', item.slug);
    // A master that lost its category, or moved to another, since the plan is not published
    // (DOS/Rate#3640, as the #3578 predicate requires a category).
    const plannedCategoryId = plannedCategoryIdById.get(item.id);
    if (plannedCategoryId !== undefined) {
      updateQuery = callClientMethod(updateQuery, 'eq', 'category_id', plannedCategoryId);
    }
    // A product wave needs the picture the plan checked: one that changed or went since is not published.
    if (isCrawledProductCategory(item.categorySlug) && item.thumbnail !== null) {
      updateQuery = callClientMethod(updateQuery, 'eq', 'thumbnail', item.thumbnail);
    }
    const mpSel = callClientMethod(updateQuery, 'select', 'id, item_id');
    const { raw: updateRes } = await awaitQueryResult(mpSel);
    const { data, errorMessage } = readSupabaseResponse(updateRes);
    if (errorMessage !== null) {
      throw new Error(`Failed to publish ${item.model_key}: ${errorMessage}`);
    }
    const updatedRow = verifyPublishedUpdateRow(data, item.id, item.model_key, published);
    published++;
    logger.info('publish.crawled_published', `${item.model_key} (${item.id}): published`, {
      modelKey: item.model_key,
      id: item.id,
      categorySlug: item.categorySlug,
    });
    await refreshItemRollupAfterPublish(supabase, ownProp(updatedRow, 'item_id'), item.model_key);
  }

  return {
    mode: 'crawled',
    dryRun: false,
    apply: true,
    categories: cfg.categories,
    rejectUnknownBrand: cfg.rejectUnknownBrand,
    ...(cfg.limit !== undefined ? { limit: cfg.limit } : {}),
    ...(cfg.expect !== undefined ? { expect: cfg.expect } : {}),
    scanned: sortedRows.length,
    alreadyPublished,
    archived,
    eligible,
    blocked,
    skipped,
    published,
  };
}

/** Runs `--crawled` mode against the database the environment names. */
export async function publishCrawledMasters(
  options: CrawledPublishOptions = {}
): Promise<CrawledPublishResult> {
  // Validate options before loading the Supabase client.
  normalizeCrawledOptions(options);
  const supabase = await createRateSupabaseClientFromEnv();
  return runCrawledPublish(supabase, options);
}

export function isCrawledPublishArgs(
  args: PublishMastersArgs | CrawledPublishArgs
): args is CrawledPublishArgs {
  return isPlainRecord(args) && ownProp(args, 'crawled') === true;
}

export interface PublishMastersCliRunners {
  readonly parseArgs?: (argv: readonly string[]) => PublishMastersArgs | CrawledPublishArgs;
  readonly runCrawled?: (options: CrawledPublishOptions) => Promise<unknown>;
  readonly runSeed?: (options: PublishMastersOptions) => Promise<unknown>;
}

/** Parses CLI arguments and dispatches to crawled or seed publish mode. */
export async function runPublishMastersCli(
  argv: readonly string[],
  runners: PublishMastersCliRunners = {}
): Promise<unknown> {
  const safeRunners = isPlainRecord(runners) ? runners : {};
  const rawParseArgs = ownProp(safeRunners, 'parseArgs');
  const parseArgs =
    typeof rawParseArgs === 'function'
      ? (rawParseArgs as (argv: readonly string[]) => PublishMastersArgs | CrawledPublishArgs)
      : parsePublishMastersArgs;
  const rawArgs = parseArgs(argv);
  if (!isPlainRecord(rawArgs)) {
    throw new Error('Parsed CLI arguments must be a plain object.');
  }
  if (isCrawledPublishArgs(rawArgs)) {
    const rawRunCrawled = ownProp(safeRunners, 'runCrawled');
    const runCrawled =
      typeof rawRunCrawled === 'function'
        ? (rawRunCrawled as (options: CrawledPublishOptions) => Promise<unknown>)
        : publishCrawledMasters;
    const categories = ownProp(rawArgs, 'categories') as readonly string[] | undefined;
    const only = ownProp(rawArgs, 'only') as readonly string[] | undefined;
    const limit = ownProp(rawArgs, 'limit') as number | undefined;
    const rejectUnknownBrand = ownProp(rawArgs, 'rejectUnknownBrand') as boolean | undefined;
    const apply = ownProp(rawArgs, 'apply') === true;
    const expect = ownProp(rawArgs, 'expect') as number | undefined;
    return runCrawled({
      ...(categories !== undefined ? { categories } : {}),
      ...(only !== undefined ? { only } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(rejectUnknownBrand !== undefined ? { rejectUnknownBrand } : {}),
      apply,
      ...(expect !== undefined ? { expect } : {}),
    });
  }
  const rawRunSeed = ownProp(safeRunners, 'runSeed');
  const runSeed =
    typeof rawRunSeed === 'function'
      ? (rawRunSeed as (options: PublishMastersOptions) => Promise<unknown>)
      : publishSeedMasters;
  const only = ownProp(rawArgs, 'only') as readonly string[];
  const apply = ownProp(rawArgs, 'apply') === true;
  const expect = ownProp(rawArgs, 'expect') as number | undefined;
  return runSeed({
    only,
    apply,
    ...(expect !== undefined ? { expect } : {}),
  });
}

const isDirectExecution = (() => {
  if (typeof process === 'undefined' || !Array.isArray(process.argv)) return false;
  const entry = Object.prototype.hasOwnProperty.call(process.argv, 1) ? process.argv[1] : undefined;
  if (typeof entry !== 'string' || !entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
})();

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  runPublishMastersCli(process.argv.slice(2)).catch((err: unknown) => {
    logger.error(
      'publish.fatal',
      `Publish run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
