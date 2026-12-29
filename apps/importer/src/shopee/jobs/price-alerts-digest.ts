/**
 * Zero-DDL Proactive Price-Drop & 90-Day ATL Email Alert Digest Worker (DOS/Rate#1874)
 *
 * Usage:
 *   pnpm --filter @repo/crawlers alerts:digest                     (Read-only --dry-run, default)
 *   pnpm --filter @repo/crawlers alerts:digest -- --dry-run        (Explicit read-only dry-run)
 *   pnpm --filter @repo/crawlers alerts:digest -- --apply          (Send Resend emails + update last_triggered_at)
 *   pnpm --filter @repo/crawlers alerts:digest -- --limit=200      (Cap dispatched alerts per run, 1..500)
 *
 * Safety & Least-Privilege Invariants:
 * - Defaults to `--dry-run` (computes eligible alerts, logs structured JSON summary, sends 0 emails,
 *   writes 0 DB updates).
 * - Passing both `--dry-run` and `--apply` fails closed (`throw` / exit 1), matching `backfill-specs.ts` (#1854).
 * - Signs in via least-privilege `getWorkerRateClient()` (`rate_worker`: `SELECT` on `rate.price_alerts`
 *   and column-scoped `UPDATE (last_triggered_at, updated_at)`), never requiring `SUPABASE_SECRET_KEY`.
 * - Evaluates offers strictly through `plausibleOffers` (`@repo/shared-data/rules`) on published
 *   `master_products` (`in_stock` plausible offers only - never triggers on bait listings, out-of-stock
 *   listings, drafts, archived products, or `price <= 0`).
 * - Updates `last_triggered_at` + `updated_at` for an alert ONLY after Resend returns HTTP 2xx
 *   or HTTP 409 idempotent payload mismatch (proving the cycle's Idempotency-Key was already sent).
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  MAX_VALID_VND_PRICE,
  implausiblyLowOfferIds,
  isImplausiblyLowPrice,
  isNonNewListingTitle,
  isOfferImplausiblyLowAgainstInStock,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  assertValidAlertUnsubscribeSecret,
  normalizeAlertSubscriberEmail,
  signAlertUnsubscribeToken,
} from '../alert-unsubscribe-token.js';
import {
  DEFAULT_RATE_SITE_ORIGIN,
  fetchResendUnsubscribedEmails,
  isResendApiError,
  normalizeAlertLocale,
  sendPriceAlertEmail,
  stripHeaderCrLf,
  validateHttpsSiteOrigin,
  validateHttpsUrl,
  validateResendApiKey,
  validateResendAudienceId,
  validateSenderFromAddress,
  type AlertLocale,
  type SendPriceAlertEmailInput,
  type SendPriceAlertEmailResult,
} from '../alert-mailer.js';
import { createImporterLogger } from '../logger.js';
import {
  fetchByKey,
  resolveBackfillSupabaseTarget,
  STRICT_UUID_REGEX,
  type KeysetFilter,
} from '../paging.js';
import {
  CANONICAL_CATEGORY_SLUGS,
  detectCategorySlug,
  type CanonicalCategorySlug,
} from '../product-normalizer.js';
import {
  BROKER_SIGN_OUT_OPTIONS,
  signInWithRateWorkerBroker,
  takeRateWorkerBrokerConfig,
  type RateWorkerBrokerAuthClient,
} from '../rate-worker-broker.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('PriceAlertsDigestJob');

export const DEFAULT_ALERT_DIGEST_LIMIT = 100;
export const MAX_ALERT_DIGEST_LIMIT = 500;
export const ALERT_COOLDOWN_DAYS = 7;
export const ALERT_COOLDOWN_MS = ALERT_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
export const ALERT_ATL_WINDOW_DAYS = 90;
export const ALERT_ATL_WINDOW_MS = ALERT_ATL_WINDOW_DAYS * 24 * 60 * 60 * 1000;
export const MAX_PRICE_ALERT_IDEMPOTENCY_KEY_LENGTH = 128;
const PRINTABLE_ASCII_IDEMPOTENCY_KEY_RE = /^[\x21-\x7E]{1,128}$/;
const FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;
const IN_QUERY_CHUNK_SIZE = 150;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_PAGING_SINGLE_PAGE_ITEMS = 100_000;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');

const UPDATE_ALLOWED_HTTP_STATUSES: ReadonlySet<number> = new Set([200, 204]);
const READ_ALLOWED_HTTP_STATUSES: ReadonlySet<number> = new Set([200, 206]);
const AUTH_ALLOWED_HTTP_STATUSES: ReadonlySet<number> = new Set([200]);

const READ_QUERY_CHAIN_METHODS = [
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

const SAFE_PRODUCT_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const RESERVED_SLUG_RE = /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i;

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

const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d{0,9})$/;

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isWellFormedUtf16(value: string): boolean {
  const maybe = value as string & { isWellFormed?: () => boolean };
  if (typeof maybe.isWellFormed === 'function') {
    return maybe.isWellFormed();
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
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

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsDate(value: unknown): value is Date {
  try {
    return value instanceof Date;
  } catch {
    return false;
  }
}

function safeIsMap(value: unknown): value is Map<unknown, unknown> {
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
}

function safeIsSet(value: unknown): value is Set<unknown> {
  try {
    return value instanceof Set;
  } catch {
    return false;
  }
}

function safeIsPromise(value: unknown): value is Promise<unknown> {
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function safeErrorMessage(err: unknown): string {
  try {
    if (err instanceof Error) {
      return stripHeaderCrLf(err.message, 500) || 'unknown error';
    }
  } catch {
    return 'unknown error';
  }
  if (typeof err === 'string') {
    return stripHeaderCrLf(err, 500) || 'unknown error';
  }
  return readSupabaseErrorMessage(err);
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

function ownStringProp(obj: unknown, key: string): string {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : '';
}

function isProcessEnvOrPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  if (typeof process !== 'undefined' && value === process.env) {
    return true;
  }
  return isPlainRecord(value);
}

function denseArrayElements(
  value: unknown,
  maxItems = MAX_DENSE_ARRAY_ITEMS,
  failOnExceed = false
): unknown[] {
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
  if (
    safeMax === 0 ||
    typeof rawLength !== 'number' ||
    !Number.isInteger(rawLength) ||
    rawLength <= 0
  ) {
    return [];
  }
  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(value);
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (let i = 0; i < ownNames.length; i += 1) {
    const key = ownNames[i]!;
    if (!ARRAY_INDEX_KEY_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= rawLength) continue;
    if (out.length >= safeMax) {
      if (failOnExceed) {
        throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
      }
      break;
    }
    try {
      appendArrayElement(out, value[idx]);
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function sanitizeTableLabel(table: unknown): string {
  if (typeof table === 'string') {
    const cleaned = sliceWellFormedUtf16(table.replace(/\p{Cc}+/gu, ' ').trim(), 120);
    if (cleaned) return cleaned;
  }
  return 'table';
}

/**
 * Validates that a row array returned by keyset paging is a dense array of plain
 * records (no sparse holes, write-only/throwing indices, non-plain rows, or own
 * `__proto__`) within `MAX_CATALOG_ARRAY_ITEMS`.
 */
export function validateFetchedPlainRows<T>(rawRows: unknown, table: string): T[] {
  const safeTable = sanitizeTableLabel(table);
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

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  obj: Record<string, unknown>,
  key: string,
  label: string,
  bindToObj = true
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
  if (bindToObj) {
    return resolveObjectMethod<T>(obj, key) ?? undefined;
  }
  return desc.value as unknown as T;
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
  if (safeIsPromise(value)) {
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
  return await new Promise<{ readonly raw: unknown }>((resolve, reject) => {
    thenRes.fn(v => {
      if (safeIsPromise(v)) {
        v.then(
          inner =>
            resolve(wrapResolvedRaw(hasAccessorThenTrap(inner) ? MALFORMED_ENVELOPE : inner)),
          reject
        );
        return;
      }
      resolve(wrapResolvedRaw(hasAccessorThenTrap(v) ? MALFORMED_ENVELOPE : v));
    }, reject);
  });
}

function readSupabaseErrorMessageOrNull(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null) {
    return null;
  }
  if (rawError === OWN_PROP_THREW || rawError === OWN_PROP_WRITE_ONLY) {
    return 'unknown error';
  }
  if (typeof rawError === 'string') {
    const cleaned = sliceWellFormedUtf16(rawError.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    return cleaned || 'unknown error';
  }
  if (typeof rawError === 'boolean') {
    return `unexpected error value (${String(rawError)})`;
  }
  if (typeof rawError === 'number') {
    return `unexpected error value (${Object.is(rawError, -0) ? '-0' : String(rawError)})`;
  }
  if (typeof rawError === 'bigint') {
    return `unexpected error value (${String(rawError)})`;
  }
  if (typeof rawError === 'symbol') {
    return 'unexpected error value (symbol)';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  if (safeIsDate(rawError) || safeIsMap(rawError) || safeIsSet(rawError)) {
    return 'unknown error';
  }
  const rawMsg = readEnvelopePropStrict(rawError, 'message');
  if (typeof rawMsg === 'string') {
    const cleaned = sliceWellFormedUtf16(rawMsg.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    if (cleaned) return cleaned;
  }
  const rawDetails = readEnvelopePropStrict(rawError, 'details');
  if (typeof rawDetails === 'string') {
    const cleaned = sliceWellFormedUtf16(rawDetails.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    if (cleaned) return cleaned;
  }
  const rawCode = readEnvelopePropStrict(rawError, 'code');
  if (typeof rawCode === 'string') {
    const cleaned = sliceWellFormedUtf16(rawCode.replace(/\p{Cc}+/gu, ' ').trim(), 500);
    if (cleaned) return cleaned;
  }
  return 'unknown error';
}

function readSupabaseErrorMessage(rawError: unknown): string {
  return readSupabaseErrorMessageOrNull(rawError) ?? 'unknown error';
}

type PostgrestStatusValidation =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validatePostgrestStatus(
  envelope: Record<string, unknown>,
  allowedStatuses: ReadonlySet<number>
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
  if (!allowedStatuses.has(rawStatus)) {
    return { ok: false, problem: `PostgREST returned HTTP status ${rawStatus}` };
  }
  return { ok: true, status: rawStatus };
}

/**
 * Validates a PostgREST `UPDATE` response envelope for `price_alerts` cooldown writes.
 * Allows only HTTP status `undefined`, `200`, or `204` with explicit own `error: null`.
 * Rejects non-plain envelopes, own `__proto__`, empty envelopes missing own `error`,
 * falsy non-null errors (`""`, `0`, `-0`, `false`, `NaN`, `0n`), throwing getters,
 * write-only accessors, HTTP `204` with non-null payload, and non-array non-null `data`.
 */
export function validatePriceAlertUpdateResponse(raw: unknown): {
  readonly ok: boolean;
  readonly errorMessage: string | null;
} {
  if (!isPlainEnvelope(raw)) {
    return {
      ok: false,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return {
      ok: false,
      errorMessage: 'PostgREST returned an unreadable response envelope',
    };
  }
  const rawError = hasError ? readEnvelopePropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_THREW) {
    return {
      ok: false,
      errorMessage: 'PostgREST response error getter threw',
    };
  }
  if (rawError === OWN_PROP_WRITE_ONLY) {
    return {
      ok: false,
      errorMessage: 'PostgREST response error is a write-only accessor',
    };
  }
  const errorMessage = readSupabaseErrorMessageOrNull(rawError);
  if (errorMessage !== null) {
    return {
      ok: false,
      errorMessage,
    };
  }

  const statusResult = validatePostgrestStatus(raw, UPDATE_ALLOWED_HTTP_STATUSES);
  if (!statusResult.ok) {
    return {
      ok: false,
      errorMessage: statusResult.problem,
    };
  }

  if (!hasError) {
    return {
      ok: false,
      errorMessage:
        !hasData && statusResult.status === undefined
          ? 'PostgREST returned an empty response envelope'
          : 'PostgREST returned an incomplete response envelope missing error',
    };
  }
  if (rawError === undefined) {
    return {
      ok: false,
      errorMessage: 'PostgREST returned an incomplete response envelope with undefined error',
    };
  }

  if (hasData) {
    const rawData = readEnvelopePropStrict(raw, 'data');
    if (rawData === OWN_PROP_THREW) {
      return {
        ok: false,
        errorMessage: 'PostgREST response data getter threw',
      };
    }
    if (rawData === OWN_PROP_WRITE_ONLY) {
      return {
        ok: false,
        errorMessage: 'PostgREST response data is a write-only accessor',
      };
    }
    if (rawData === undefined) {
      return {
        ok: false,
        errorMessage: 'PostgREST returned an undefined write payload',
      };
    }
    if (statusResult.status === 204 && rawData !== null) {
      return {
        ok: false,
        errorMessage: 'PostgREST returned HTTP 204 with unexpected payload',
      };
    }
    if (rawData !== null && !safeIsArray(rawData)) {
      return {
        ok: false,
        errorMessage: `PostgREST returned invalid update payload (${typeof rawData})`,
      };
    }
  }

  return {
    ok: true,
    errorMessage: null,
  };
}

function validatePostgrestReadPageResponse(
  raw: unknown,
  safeTable: string
): { readonly data: unknown[]; readonly error: null } {
  if (!isPlainEnvelope(raw)) {
    throw new Error(`${safeTable}: PostgREST returned a malformed response envelope`);
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    throw new Error(`${safeTable}: PostgREST returned an unreadable response envelope`);
  }
  const rawError = hasError ? readEnvelopePropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_THREW) {
    throw new Error(`${safeTable}: PostgREST response error getter threw`);
  }
  if (rawError === OWN_PROP_WRITE_ONLY) {
    throw new Error(`${safeTable}: PostgREST response error is a write-only accessor`);
  }
  const errorMessage = readSupabaseErrorMessageOrNull(rawError);
  if (errorMessage !== null) {
    throw new Error(`${safeTable}: ${errorMessage}`);
  }
  if (hasError && rawError === undefined) {
    throw new Error(
      `${safeTable}: PostgREST returned an incomplete response envelope with undefined error`
    );
  }

  const statusResult = validatePostgrestStatus(raw, READ_ALLOWED_HTTP_STATUSES);
  if (!statusResult.ok) {
    throw new Error(`${safeTable}: ${statusResult.problem}`);
  }

  if (!hasData) {
    throw new Error(
      `${safeTable}: ${
        !hasError
          ? 'PostgREST returned an empty response envelope'
          : 'PostgREST returned missing data'
      }`
    );
  }
  const rawData = readEnvelopePropStrict(raw, 'data');
  if (rawData === OWN_PROP_THREW) {
    throw new Error(`${safeTable}: PostgREST response data getter threw`);
  }
  if (rawData === OWN_PROP_WRITE_ONLY) {
    throw new Error(`${safeTable}: PostgREST response data is a write-only accessor`);
  }
  if (!safeIsArray(rawData)) {
    const desc = rawData === null ? 'null' : typeof rawData;
    throw new Error(`${safeTable}: PostgREST returned non-array data (${desc})`);
  }
  let rawLength: unknown;
  try {
    rawLength = rawData.length;
  } catch {
    throw new Error(`${safeTable}: PostgREST returned unreadable data length`);
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    throw new Error(`${safeTable}: PostgREST returned invalid data length`);
  }
  if (rawLength > MAX_PAGING_SINGLE_PAGE_ITEMS) {
    throw new Error(
      `${safeTable}: PostgREST page array exceeds maximum single-page length ${MAX_PAGING_SINGLE_PAGE_ITEMS}`
    );
  }
  return { data: rawData, error: null };
}

function callReadQueryMethod(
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

function wrapReadQueryBuilder(safeTable: string, target: unknown): Record<string, unknown> {
  const wrapper = Object.create(null) as Record<string, unknown>;
  for (const methodName of READ_QUERY_CHAIN_METHODS) {
    wrapper[methodName] = (...args: unknown[]) =>
      wrapReadQueryBuilder(safeTable, callReadQueryMethod(safeTable, target, methodName, ...args));
  }
  wrapper.limit = async (...args: unknown[]) => {
    const limited = callReadQueryMethod(safeTable, target, 'limit', ...args);
    const { raw } = await awaitQueryResult(limited);
    return validatePostgrestReadPageResponse(raw, safeTable);
  };
  return wrapper;
}

function createGuardedReadClient(supabase: RateSupabaseClient): RateSupabaseClient {
  const fromFn = resolveObjectMethod<(tableName: string) => unknown>(supabase, 'from');
  if (!fromFn) {
    throw new Error('Supabase client method "from" is not available.');
  }
  const wrapper = Object.create(null) as Record<string, unknown>;
  wrapper.from = (tableName: string) => {
    const safeTable = sanitizeTableLabel(tableName);
    return wrapReadQueryBuilder(safeTable, fromFn(tableName));
  };
  return wrapper as unknown as RateSupabaseClient;
}

export interface VerifiedWorkerAuth {
  readonly session: Record<string, unknown>;
  readonly user: Record<string, unknown>;
  readonly role: string;
}

/**
 * Validates the `client.auth.signInWithPassword(...)` response envelope as a plain
 * record before reading `session.access_token` and `user.role === 'rate_worker'`.
 * Fails closed on malformed envelopes, non-200 HTTP status, falsy non-null errors,
 * throwing getters, write-only accessors, own `__proto__`, missing/invalid access_token,
 * or non-worker roles.
 */
export function validateWorkerAuthResponse(raw: unknown): VerifiedWorkerAuth {
  if (!isPlainEnvelope(raw)) {
    throw new Error('Sign-in as rate_worker failed: invalid auth response envelope.');
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: unreadable auth response envelope.');
  }
  const rawError = hasError ? readEnvelopePropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: auth response error getter threw.');
  }
  if (rawError === OWN_PROP_WRITE_ONLY) {
    throw new Error('Sign-in as rate_worker failed: auth response error is a write-only accessor.');
  }
  const errorMessage = readSupabaseErrorMessageOrNull(rawError);
  if (errorMessage !== null) {
    throw new Error(`Sign-in as rate_worker failed: ${errorMessage}`);
  }
  if (hasError && rawError === undefined) {
    throw new Error(
      'Sign-in as rate_worker failed: incomplete auth response envelope with undefined error.'
    );
  }

  const statusResult = validatePostgrestStatus(raw, AUTH_ALLOWED_HTTP_STATUSES);
  if (!statusResult.ok) {
    throw new Error(`Sign-in as rate_worker failed: ${statusResult.problem}`);
  }

  if (!hasData) {
    throw new Error('Sign-in as rate_worker failed: missing auth data.');
  }
  const authData = readEnvelopePropStrict(raw, 'data');
  if (authData === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: auth response data getter threw.');
  }
  if (authData === OWN_PROP_WRITE_ONLY) {
    throw new Error('Sign-in as rate_worker failed: auth response data is a write-only accessor.');
  }
  if (!isPlainEnvelope(authData)) {
    throw new Error('Sign-in as rate_worker failed: malformed auth data.');
  }

  const hasSession = hasOwnStrict(authData, 'session');
  if (hasSession === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: unreadable auth session.');
  }
  const rawSession = hasSession ? readEnvelopePropStrict(authData, 'session') : undefined;
  if (rawSession === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: auth session getter threw.');
  }
  if (rawSession === OWN_PROP_WRITE_ONLY) {
    throw new Error('Sign-in as rate_worker failed: auth session is a write-only accessor.');
  }
  if (!isPlainEnvelope(rawSession)) {
    throw new Error('Sign-in as rate_worker failed: no session returned.');
  }

  const hasAccessToken = hasOwnStrict(rawSession, 'access_token');
  if (hasAccessToken === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: unreadable session access_token.');
  }
  if (!hasAccessToken) {
    throw new Error('Sign-in as rate_worker failed: missing session access_token.');
  }
  const rawAccessToken = readEnvelopePropStrict(rawSession, 'access_token');
  if (rawAccessToken === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: session access_token getter threw.');
  }
  if (rawAccessToken === OWN_PROP_WRITE_ONLY) {
    throw new Error(
      'Sign-in as rate_worker failed: session access_token is a write-only accessor.'
    );
  }
  if (
    typeof rawAccessToken !== 'string' ||
    rawAccessToken.trim().length === 0 ||
    /[\s\p{Cc}]/u.test(rawAccessToken) ||
    !isWellFormedUtf16(rawAccessToken)
  ) {
    throw new Error('Sign-in as rate_worker failed: invalid session access_token.');
  }

  const hasUser = hasOwnStrict(authData, 'user');
  if (hasUser === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: unreadable auth user.');
  }
  const rawUser = hasUser ? readEnvelopePropStrict(authData, 'user') : undefined;
  if (rawUser === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: auth user getter threw.');
  }
  if (rawUser === OWN_PROP_WRITE_ONLY) {
    throw new Error('Sign-in as rate_worker failed: auth user is a write-only accessor.');
  }
  if (!isPlainEnvelope(rawUser)) {
    throw new Error('Sign-in as rate_worker failed: missing or malformed auth user.');
  }

  const hasRole = hasOwnStrict(rawUser, 'role');
  if (hasRole === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: unreadable user role.');
  }
  const rawRole = hasRole ? readEnvelopePropStrict(rawUser, 'role') : undefined;
  if (rawRole === OWN_PROP_THREW) {
    throw new Error('Sign-in as rate_worker failed: user role getter threw.');
  }
  if (rawRole === OWN_PROP_WRITE_ONLY) {
    throw new Error('Sign-in as rate_worker failed: user role is a write-only accessor.');
  }
  if (typeof rawRole !== 'string' || /\p{Cc}/u.test(rawRole) || !isWellFormedUtf16(rawRole)) {
    const displayRole =
      typeof rawRole === 'string'
        ? sliceWellFormedUtf16(rawRole.replace(/\p{Cc}+/gu, ' ').trim(), 64)
        : '';
    throw new Error(
      `Signed-in user has role '${displayRole || 'unknown'}', expected 'rate_worker'; refusing to run.`
    );
  }
  const role = rawRole.trim();
  if (role !== 'rate_worker') {
    throw new Error(
      `Signed-in user has role '${sliceWellFormedUtf16(role, 64) || 'unknown'}', expected 'rate_worker'; refusing to run.`
    );
  }

  return { session: rawSession, user: rawUser, role };
}

export interface PriceAlertsDigestArgs {
  readonly apply: boolean;
  readonly dryRun: boolean;
  readonly limit: number;
}

export interface PriceAlertRow {
  readonly id: string;
  readonly master_product_id: string;
  readonly subscriber_email: string | null;
  readonly target_price: number | string;
  readonly price_when_created?: number | string | null;
  readonly locale?: string | null;
  readonly is_active: boolean;
  readonly last_triggered_at: string | null;
  readonly created_at?: string | null;
  readonly updated_at?: string | null;
}

export interface AlertMasterProductRow {
  readonly id: string;
  readonly slug: string | null;
  readonly name: string | null;
  readonly model?: string | null;
  readonly status: string | null;
  readonly category_id?: string | null;
  readonly metadata?: unknown;
  readonly specifications?: unknown;
}

export interface AlertCategoryRow {
  readonly id: string;
  readonly slug: string;
}

export interface AlertProductOfferRow {
  readonly id: string;
  readonly cluster_id: string | null;
  readonly merchant_id: string | null;
  readonly platform?: string | null;
  readonly title?: string | null;
  readonly price_current: number | string;
  readonly availability: string | null;
  readonly stock?: number | string | null;
  readonly origin?: string | null;
}

export interface AlertMerchantRow {
  readonly id: string;
  readonly name: string | null;
  readonly platform?: string | null;
  readonly is_official?: boolean | null;
  readonly archived_at?: string | null;
}

export interface AlertPriceHistoryRow {
  readonly id: number | string;
  readonly product_id: string;
  readonly price: number | string;
  readonly recorded_at: string;
  readonly origin?: string | null;
}

export interface EligiblePriceAlertCandidate {
  readonly alertId: string;
  readonly masterProductId: string;
  readonly subscriberEmail: string;
  readonly locale: AlertLocale;
  readonly targetPrice: number;
  readonly bestPrice: number;
  readonly bestOfferId: string;
  readonly merchantName: string;
  readonly productName: string;
  readonly productUrl: string;
  readonly isAllTimeLow90d: boolean;
  readonly observed90dFloor: number | null;
  readonly lastTriggeredAtIso: string | null;
}

export interface BuildPriceAlertIdempotencyKeyInput {
  readonly alertId: string;
  readonly lastTriggeredAt?: string | Date | number | null;
}

export interface PriceAlertsDigestOptions {
  readonly apply?: boolean;
  readonly dryRun?: boolean;
  readonly limit?: number;
  readonly now?: Date;
  readonly siteOrigin?: string;
  readonly unsubscribeSecret?: string;
  readonly resendApiKey?: string;
  readonly fromEmail?: string;
  readonly audienceId?: string;
  readonly unsubscribedEmails?: ReadonlySet<string>;
  readonly fetchImpl?: typeof fetch;
  readonly sendEmail?: (input: SendPriceAlertEmailInput) => Promise<SendPriceAlertEmailResult>;
  readonly fetchUnsubscribed?: (opts: {
    readonly resendApiKey: string;
    readonly audienceId: string;
    readonly fetchImpl?: typeof fetch;
  }) => Promise<Set<string>>;
}

export interface PriceAlertsDigestSummary {
  readonly mode: 'dry-run' | 'apply';
  readonly apply: boolean;
  readonly limit: number;
  readonly scannedAlerts: number;
  readonly skippedInactiveOrInvalid: number;
  readonly skippedCooldown: number;
  readonly skippedUnpublishedOrNoOffer: number;
  readonly skippedAboveTarget: number;
  readonly skippedUnsubscribed: number;
  readonly eligibleAlerts: number;
  readonly plannedAlerts: number;
  readonly emailsSent: number;
  readonly emailsFailed: number;
  readonly dbUpdatesSucceeded: number;
  readonly dbUpdatesFailed: number;
  readonly idempotencyReconciled?: number;
  readonly skippedIdempotencyConflict?: number;
  readonly atl90dCount: number;
  readonly candidates: readonly EligiblePriceAlertCandidate[];
}

export type WorkerRateClient = RateSupabaseClient & {
  readonly host: string;
  readonly signOut: () => Promise<void>;
};

export interface WorkerClientDeps {
  readonly createSupabaseClient?: (
    url: string,
    key: string,
    options: {
      auth: {
        persistSession: boolean;
        autoRefreshToken: boolean;
        detectSessionInUrl: boolean;
      };
    }
  ) => SupabaseClient;
}

function validateStrictLimit(raw: unknown): number {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 1 || raw > MAX_ALERT_DIGEST_LIMIT) {
      throw new Error(
        `--limit must be an integer between 1 and ${MAX_ALERT_DIGEST_LIMIT} (got ${String(raw)}).`
      );
    }
    return raw;
  }
  if (typeof raw === 'string') {
    if (/\p{Cc}/u.test(raw) || !/^[1-9]\d{0,15}$/.test(raw)) {
      throw new Error(
        `--limit must be an integer between 1 and ${MAX_ALERT_DIGEST_LIMIT} (got ${JSON.stringify(raw)}).`
      );
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_ALERT_DIGEST_LIMIT) {
      throw new Error(
        `--limit must be an integer between 1 and ${MAX_ALERT_DIGEST_LIMIT} (got ${JSON.stringify(raw)}).`
      );
    }
    return parsed;
  }
  throw new Error(`--limit must be an integer between 1 and ${MAX_ALERT_DIGEST_LIMIT}.`);
}

/**
 * Strictly parses CLI arguments for `price-alerts-digest.ts`.
 * Rejects `--dry-run` + `--apply` in either order, repeated flags, unknown flags, and malformed `--limit`.
 */
export function parsePriceAlertsDigestArgs(argv: readonly string[]): PriceAlertsDigestArgs {
  if (!safeIsArray(argv)) {
    throw new Error('CLI argv must be an array.');
  }
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI argv length could not be read.');
  }
  if (!Number.isSafeInteger(rawLength) || rawLength < 0 || rawLength > MAX_DENSE_ARRAY_ITEMS) {
    throw new Error('CLI argv must be a valid bounded array.');
  }

  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(argv);
  } catch {
    throw new Error('CLI argv could not be inspected.');
  }
  let ownIndexCount = 0;
  for (let i = 0; i < ownNames.length; i += 1) {
    const key = ownNames[i]!;
    if (!ARRAY_INDEX_KEY_RE.test(key)) continue;
    const idx = Number(key);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < rawLength) {
      ownIndexCount += 1;
    }
  }
  if (ownIndexCount !== rawLength) {
    throw new Error('CLI argv must not contain sparse holes.');
  }

  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    let rawArg: unknown;
    try {
      rawArg = argv[i];
    } catch {
      throw new Error(`CLI argument at index ${i} could not be read.`);
    }
    if (typeof rawArg !== 'string') {
      throw new Error(`CLI argument at index ${i} must be a string.`);
    }
    if (/\p{Cc}/u.test(rawArg) || !isWellFormedUtf16(rawArg)) {
      throw new Error(`CLI argument at index ${i} contains control characters.`);
    }
    appendArrayElement(args, rawArg);
  }

  let applySeen = false;
  let dryRunSeen = false;
  let limitRaw: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (applySeen) throw new Error('--apply is repeated.');
      applySeen = true;
      continue;
    }
    if (arg === '--dry-run') {
      if (dryRunSeen) throw new Error('--dry-run is repeated.');
      dryRunSeen = true;
      continue;
    }
    if (arg === '--limit' || arg.startsWith('--limit=')) {
      if (limitRaw !== undefined) throw new Error('--limit is repeated.');
      let val: string | undefined;
      if (arg === '--limit') {
        i += 1;
        val = i < args.length ? args[i] : undefined;
      } else {
        val = arg.slice('--limit='.length);
      }
      if (val === undefined || val === '' || (arg === '--limit' && val.startsWith('--'))) {
        throw new Error(`--limit requires an integer between 1 and ${MAX_ALERT_DIGEST_LIMIT}.`);
      }
      limitRaw = val;
      continue;
    }
    throw new Error(
      `Unknown CLI argument ${JSON.stringify(arg)}: expected --dry-run, --apply, or --limit=<1..${MAX_ALERT_DIGEST_LIMIT}>.`
    );
  }

  if (applySeen && dryRunSeen) {
    throw new Error('--dry-run does not combine with --apply.');
  }

  const limit = limitRaw === undefined ? DEFAULT_ALERT_DIGEST_LIMIT : validateStrictLimit(limitRaw);

  return {
    apply: applySeen,
    dryRun: !applySeen,
    limit,
  };
}

/**
 * Authenticates as the least-privilege `rate_worker` Supabase Auth account using the
 * publishable/anon key (never requiring `SUPABASE_SECRET_KEY`), verifies role === 'rate_worker',
 * and returns a client scoped to schema `rate`.
 */
export async function getWorkerRateClient(
  env: NodeJS.ProcessEnv = process.env,
  deps: WorkerClientDeps = {}
): Promise<WorkerRateClient> {
  if (!isProcessEnvOrPlainRecord(env)) {
    throw new Error('Worker env must be a plain object.');
  }
  if (!isPlainRecord(deps)) {
    throw new Error('Worker client deps must be a plain object.');
  }

  const rawUrl =
    ownStringProp(env, 'SUPABASE_URL') || ownStringProp(env, 'NEXT_PUBLIC_SUPABASE_URL');
  const publishableKey = (
    ownStringProp(env, 'SUPABASE_PUBLISHABLE_KEY') ||
    ownStringProp(env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY') ||
    ownStringProp(env, 'SUPABASE_ANON_KEY')
  ).trim();
  const email = ownStringProp(env, 'RATE_WORKER_EMAIL').trim();
  const password = ownStringProp(env, 'RATE_WORKER_PASSWORD');
  const broker = takeRateWorkerBrokerConfig(env);

  if (!rawUrl.trim() || !publishableKey || (!broker && (!email || !password))) {
    throw new Error(
      broker
        ? 'Missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY in environment.'
        : 'Missing SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, RATE_WORKER_EMAIL, or RATE_WORKER_PASSWORD in environment.'
    );
  }

  const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
  const injectedFactory = readOptionalOwnFunction<
    NonNullable<WorkerClientDeps['createSupabaseClient']>
  >(deps, 'createSupabaseClient', 'deps.createSupabaseClient');
  const factory = injectedFactory ?? (await import('@supabase/supabase-js')).createClient;

  const client = factory(url, publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  if (typeof client !== 'object' || client === null || safeIsArray(client)) {
    throw new Error('Supabase client factory returned an invalid client.');
  }

  const authProp = readOwnOrProtoProp(client, 'auth');
  const authClient = authProp.found && !authProp.threw ? authProp.value : undefined;
  if (typeof authClient !== 'object' || authClient === null || safeIsArray(authClient)) {
    throw new Error('Supabase client auth module is missing.');
  }

  const signInFn = resolveObjectMethod<
    (credentials: { email: string; password: string }) => unknown
  >(authClient, 'signInWithPassword');
  if (!signInFn) {
    throw new Error('Supabase auth.signInWithPassword method is not available.');
  }
  const signOutFn = resolveObjectMethod<(options?: { scope: 'local' }) => unknown>(
    authClient,
    'signOut'
  );

  const signOut = async (): Promise<void> => {
    if (signOutFn) {
      try {
        await awaitQueryResult(signOutFn(broker ? BROKER_SIGN_OUT_OPTIONS : undefined));
      } catch {
        // Ignore best-effort signOut errors so the primary error is never masked.
      }
    }
  };

  const { raw: authResponse } = await awaitQueryResult(
    broker
      ? signInWithRateWorkerBroker(client as unknown as RateWorkerBrokerAuthClient, broker)
      : signInFn({
          email,
          password,
        })
  );

  try {
    validateWorkerAuthResponse(authResponse);

    const schemaFn = resolveObjectMethod<(schemaName: 'rate') => RateSupabaseClient>(
      client,
      'schema'
    );
    if (!schemaFn) {
      throw new Error(
        'scopeSupabaseToRate requires a valid SupabaseClient with a .schema() method'
      );
    }
    const scoped = scopeSupabaseToRate(client);
    if (typeof scoped !== 'object' || scoped === null || safeIsArray(scoped)) {
      throw new Error('scopeSupabaseToRate returned an invalid scoped client.');
    }
    Object.defineProperties(scoped, {
      host: { value: host, enumerable: false, configurable: true },
      signOut: { value: signOut, enumerable: false, configurable: true },
    });
    return scoped as WorkerRateClient;
  } catch (err) {
    await signOut();
    throw err;
  }
}

function parseSafeVndNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw > MAX_VALID_VND_PRICE) return NaN;
    const rounded = Math.round(raw);
    return rounded >= 1 && rounded <= MAX_VALID_VND_PRICE ? parsedToSafe(raw) : NaN;
  }
  if (typeof raw === 'string') {
    if (raw.length > 64 || /\p{Cc}/u.test(raw)) {
      return NaN;
    }
    const cleaned = raw.trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return NaN;
    }
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed) || parsed > MAX_VALID_VND_PRICE) return NaN;
    const rounded = Math.round(parsed);
    return rounded >= 1 && rounded <= MAX_VALID_VND_PRICE ? parsed : NaN;
  }
  return NaN;
}

function parsedToSafe(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function parseAlertLastTriggeredAtMs(lastTriggeredAt: unknown): number | null {
  if (lastTriggeredAt === null || lastTriggeredAt === undefined) return null;
  if (typeof lastTriggeredAt !== 'string' || lastTriggeredAt.length > 128) return NaN;
  if (/\p{Cc}/u.test(lastTriggeredAt)) return NaN;
  const trimmed = lastTriggeredAt.trim();
  if (!trimmed || isUnsafeObjectKey(trimmed)) return NaN;
  const triggeredMs = Date.parse(trimmed);
  return Number.isFinite(triggeredMs) ? triggeredMs : NaN;
}

/**
 * Enforces the 7-day alert cooldown (`last_triggered_at IS NULL OR last_triggered_at <= now - 7d`).
 * Malformed `now` or `last_triggered_at` timestamps fail closed (`false`).
 */
export function isAlertPastCooldown(
  lastTriggeredAt: string | null | undefined,
  now: Date
): boolean {
  if (!safeIsDate(now)) return false;
  let nowMs: number;
  try {
    nowMs = Date.prototype.getTime.call(now);
  } catch {
    return false;
  }
  if (!Number.isFinite(nowMs)) return false;
  const triggeredMs = parseAlertLastTriggeredAtMs(lastTriggeredAt);
  if (triggeredMs === null) return true;
  if (!Number.isFinite(triggeredMs)) return false;
  return triggeredMs <= nowMs - ALERT_COOLDOWN_MS;
}

/**
 * Builds a deterministic, strictly printable ASCII Resend `Idempotency-Key` (`<= 128` chars)
 * anchored to `(alertId, lastTriggeredAt)`. Retries after a failed DB `last_triggered_at`
 * update emit the exact same key; once DB update advances `last_triggered_at`, the next
 * cooldown cycle produces a distinct key.
 */
export function buildPriceAlertIdempotencyKey(input: BuildPriceAlertIdempotencyKeyInput): string {
  if (!isPlainRecord(input)) {
    throw new Error('Idempotency key input must be a plain object.');
  }
  const rawAlertId = ownProp(input, 'alertId');
  if (typeof rawAlertId !== 'string' || rawAlertId.length > 128 || /\p{Cc}/u.test(rawAlertId)) {
    throw new Error('alertId must be a valid UUID string.');
  }
  const trimmedAlertId = rawAlertId.trim();
  if (!STRICT_UUID_REGEX.test(trimmedAlertId)) {
    throw new Error('alertId must be a valid UUID string.');
  }
  const normalizedAlertId = trimmedAlertId.toLowerCase();

  const rawLastTriggeredAt = ownProp(input, 'lastTriggeredAt');
  let cycleAnchor = 'initial';
  if (rawLastTriggeredAt !== null && rawLastTriggeredAt !== undefined) {
    let anchorMs: number;
    if (typeof rawLastTriggeredAt === 'string') {
      anchorMs = parseAlertLastTriggeredAtMs(rawLastTriggeredAt) ?? NaN;
    } else if (safeIsDate(rawLastTriggeredAt)) {
      try {
        anchorMs = Date.prototype.getTime.call(rawLastTriggeredAt);
      } catch {
        anchorMs = NaN;
      }
    } else if (typeof rawLastTriggeredAt === 'number') {
      anchorMs = Number.isSafeInteger(rawLastTriggeredAt) ? rawLastTriggeredAt : NaN;
    } else {
      anchorMs = NaN;
    }
    if (!Number.isFinite(anchorMs)) {
      throw new Error('lastTriggeredAt must be null, undefined, or a valid timestamp.');
    }
    const normalizedMs = Math.trunc(anchorMs);
    cycleAnchor = String(Object.is(normalizedMs, -0) ? 0 : normalizedMs);
  }

  const key = `price-alert/${normalizedAlertId}/${cycleAnchor}`;
  if (!PRINTABLE_ASCII_IDEMPOTENCY_KEY_RE.test(key)) {
    throw new Error('Constructed idempotency key failed printable ASCII validation.');
  }
  return key;
}

function extractCategoryHint(value: unknown): CanonicalCategorySlug | null {
  if (!isPlainRecord(value)) return null;
  const raw = ownProp(value, 'category_slug');
  if (typeof raw !== 'string' || /\p{Cc}/u.test(raw)) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || isUnsafeObjectKey(cleaned)) return null;
  return CANONICAL_CATEGORY_SLUGS.has(cleaned as CanonicalCategorySlug)
    ? (cleaned as CanonicalCategorySlug)
    : null;
}

function resolveMasterCategorySlug(
  master: Record<string, unknown>,
  categorySlugById: ReadonlyMap<string, string>
): CanonicalCategorySlug {
  const rawCategoryId = ownProp(master, 'category_id');
  const fromCategoryTable =
    typeof rawCategoryId === 'string' &&
    rawCategoryId.length > 0 &&
    !/\p{Cc}/u.test(rawCategoryId) &&
    !isUnsafeObjectKey(rawCategoryId) &&
    safeIsMap(categorySlugById)
      ? Map.prototype.get.call(categorySlugById, rawCategoryId)
      : undefined;
  if (typeof fromCategoryTable === 'string' && !/\p{Cc}/u.test(fromCategoryTable)) {
    const normalizedCategory = fromCategoryTable.trim().toLowerCase();
    if (
      normalizedCategory &&
      !isUnsafeObjectKey(normalizedCategory) &&
      CANONICAL_CATEGORY_SLUGS.has(normalizedCategory as CanonicalCategorySlug)
    ) {
      return normalizedCategory as CanonicalCategorySlug;
    }
  }
  const fromMeta = extractCategoryHint(ownProp(master, 'metadata'));
  if (fromMeta) return fromMeta;
  const fromSpecs = extractCategoryHint(ownProp(master, 'specifications'));
  if (fromSpecs) return fromSpecs;
  const masterName = ownStringProp(master, 'name').replace(/\p{Cc}+/gu, '');
  const masterModel = ownStringProp(master, 'model').replace(/\p{Cc}+/gu, '');
  const masterSlug = ownStringProp(master, 'slug').replace(/\p{Cc}+/gu, '');
  return detectCategorySlug(`${masterName} ${masterModel} ${masterSlug}`);
}

function stripLeadingAndTrailingSlashesLinear(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * Builds the canonical `https://<siteOrigin>/<category>/<slug>` product URL,
 * returning `null` if the product slug is missing, overlong (> 256 chars), or unsafe.
 */
export function buildCanonicalAlertProductUrl(
  master: AlertMasterProductRow,
  categorySlugById: ReadonlyMap<string, string>,
  siteOrigin = DEFAULT_RATE_SITE_ORIGIN
): string | null {
  const validatedOrigin = validateHttpsSiteOrigin(siteOrigin);
  if (!isPlainRecord(master)) {
    return null;
  }
  const rawSlugProp = ownProp(master, 'slug');
  if (typeof rawSlugProp !== 'string' || rawSlugProp.length > 300 || /\p{Cc}/u.test(rawSlugProp)) {
    return null;
  }
  const rawSlug = stripLeadingAndTrailingSlashesLinear(rawSlugProp.trim());
  if (
    !rawSlug ||
    rawSlug.length > 256 ||
    !SAFE_PRODUCT_SLUG_RE.test(rawSlug) ||
    rawSlug.endsWith('.') ||
    rawSlug.includes('..') ||
    RESERVED_SLUG_RE.test(rawSlug) ||
    isUnsafeObjectKey(rawSlug)
  ) {
    return null;
  }
  const categorySlug = resolveMasterCategorySlug(master, categorySlugById);
  return validateHttpsUrl(
    `${validatedOrigin}/${categorySlug}/${encodeURIComponent(rawSlug)}`,
    'productUrl'
  );
}

function chunkArray<T>(items: readonly T[], size = IN_QUERY_CHUNK_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    appendArrayElement(chunks, items.slice(i, i + size));
  }
  return chunks;
}

async function selectInByKey<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string,
  filterColumn: string,
  values: readonly string[],
  keyColumn = 'id',
  extraFilter: KeysetFilter = q => q
): Promise<T[]> {
  const uniqueSet = new Set<string>();
  const denseValues = denseArrayElements(values, MAX_CATALOG_ARRAY_ITEMS, true);
  for (let i = 0; i < denseValues.length; i += 1) {
    const val = denseValues[i];
    if (typeof val === 'string' && val.length > 0) {
      uniqueSet.add(val);
    }
  }
  const unique = [...uniqueSet];
  if (unique.length === 0) return [];
  const out: T[] = [];
  for (const part of chunkArray(unique)) {
    const pageRows = await fetchByKey<T>(supabase, table, columns, keyColumn, query =>
      extraFilter(query.in(filterColumn, part))
    );
    const validatedPage = validateFetchedPlainRows<T>(pageRows, table);
    if (out.length + validatedPage.length > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (let i = 0; i < validatedPage.length; i += 1) {
      appendArrayElement(out, validatedPage[i]!);
    }
  }
  return out;
}

function isInStockOfferRow(offer: Record<string, unknown>): boolean {
  if (ownProp(offer, 'availability') !== 'in_stock') return false;
  const origin = ownProp(offer, 'origin');
  if ((origin ?? 'crawl') !== 'crawl') return false;
  const stock = ownProp(offer, 'stock');
  if (stock !== null && stock !== undefined) {
    const stockNum =
      typeof stock === 'number'
        ? stock
        : typeof stock === 'string' && !/\p{Cc}/u.test(stock) && stock.trim() !== ''
          ? Number(stock.trim())
          : NaN;
    if (!Number.isFinite(stockNum) || stockNum <= 0) return false;
  }
  return true;
}

interface MasterBestOfferEvaluation {
  readonly bestPrice: number;
  readonly bestOfferId: string;
  readonly merchantName: string;
  readonly isAllTimeLow90d: boolean;
  readonly observed90dFloor: number | null;
  readonly productName: string;
  readonly productUrl: string;
}

function formatPlatformFallbackName(platform: unknown): string {
  const clean = stripHeaderCrLf(platform, 64);
  return clean ? `${clean} Store` : 'Verified Store';
}

function evaluatePublishedMasterOffers(input: {
  readonly master: Record<string, unknown>;
  readonly offers: readonly Record<string, unknown>[];
  readonly merchantById: ReadonlyMap<string, Record<string, unknown>>;
  readonly historyByProductId: ReadonlyMap<string, readonly Record<string, unknown>[]>;
  readonly categorySlugById: ReadonlyMap<string, string>;
  readonly siteOrigin: string;
  readonly nowMs: number;
}): MasterBestOfferEvaluation | null {
  const { master } = input;
  if (!isPlainRecord(master) || ownProp(master, 'status') !== 'published') return null;

  const productUrl = buildCanonicalAlertProductUrl(
    master as unknown as AlertMasterProductRow,
    input.categorySlugById,
    input.siteOrigin
  );
  if (!productUrl) return null;

  const productName = stripHeaderCrLf(ownProp(master, 'name'), 180);
  if (!productName) return null;

  interface PricedOfferCandidate {
    readonly id: string;
    readonly price_current: number;
    readonly merchantName: string;
    readonly isOfficial: boolean;
  }

  const allClusterOffers: Array<{
    readonly id: string;
    readonly price_current: number;
    readonly availability: string | null;
  }> = [];
  const inStockCandidates: PricedOfferCandidate[] = [];

  for (const row of denseArrayElements(input.offers, MAX_CATALOG_ARRAY_ITEMS, true)) {
    if (!isPlainRecord(row)) continue;
    const rowId = ownProp(row, 'id');
    if (
      typeof rowId !== 'string' ||
      !rowId.trim() ||
      /\p{Cc}/u.test(rowId) ||
      isUnsafeObjectKey(rowId)
    ) {
      continue;
    }
    const rowOrigin = ownProp(row, 'origin');
    if ((rowOrigin ?? 'crawl') !== 'crawl') continue;
    const price = parseSafeVndNumber(ownProp(row, 'price_current'));
    if (!Number.isFinite(price)) continue;
    // Exclude already-activated / non-new listing titles so price alerts match
    // Rate Web watchlist and Deal Radar floor semantics (DOS/Rate#4818).
    if (isNonNewListingTitle(ownProp(row, 'title'))) continue;

    const rawMerchantId = ownProp(row, 'merchant_id');
    const merchant =
      typeof rawMerchantId === 'string' &&
      rawMerchantId.length > 0 &&
      !isUnsafeObjectKey(rawMerchantId)
        ? input.merchantById.get(rawMerchantId)
        : undefined;
    if (merchant) {
      const archivedAt = ownProp(merchant, 'archived_at');
      if (archivedAt !== null && archivedAt !== undefined) {
        continue;
      }
    }

    const rawAvailability = ownProp(row, 'availability');
    allClusterOffers.push({
      id: rowId,
      price_current: price,
      availability: typeof rawAvailability === 'string' ? rawAvailability : null,
    });

    if (!isInStockOfferRow(row)) continue;

    const merchantName =
      stripHeaderCrLf(merchant ? ownProp(merchant, 'name') : undefined, 140) ||
      formatPlatformFallbackName(
        (merchant ? ownProp(merchant, 'platform') : undefined) ?? ownProp(row, 'platform')
      );
    inStockCandidates.push({
      id: rowId,
      price_current: price,
      merchantName,
      isOfficial: merchant ? ownProp(merchant, 'is_official') === true : false,
    });
  }

  if (inStockCandidates.length === 0) return null;

  const plausibleInStock = plausibleOffers(inStockCandidates);
  if (plausibleInStock.length === 0) return null;

  const sortedBest = [...plausibleInStock].sort((a, b) => {
    if (a.price_current !== b.price_current) return a.price_current - b.price_current;
    if (a.isOfficial !== b.isOfficial) return a.isOfficial ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const best = sortedBest[0]!;

  // Compute 90-day observed floor across crawled, non-bait listings of this master product.
  const inStockBaitIds = implausiblyLowOfferIds(inStockCandidates);
  const nonBaitListingIds = new Set<string>();
  for (const listing of allClusterOffers) {
    if (!isOfferImplausiblyLowAgainstInStock(listing, inStockCandidates, inStockBaitIds)) {
      nonBaitListingIds.add(listing.id);
    }
  }

  const windowStartMs = input.nowMs - ALERT_ATL_WINDOW_MS;
  const windowEndMs = input.nowMs + FUTURE_CLOCK_SKEW_MS;
  let observed90dFloor: number | null = null;

  for (const productId of nonBaitListingIds) {
    const historyRows = input.historyByProductId.get(productId);
    if (!historyRows) continue;
    for (const obs of denseArrayElements(historyRows, MAX_CATALOG_ARRAY_ITEMS, true)) {
      if (!isPlainRecord(obs)) continue;
      const obsOrigin = ownProp(obs, 'origin');
      if ((obsOrigin ?? 'crawl') !== 'crawl') continue;
      const obsPrice = parseSafeVndNumber(ownProp(obs, 'price'));
      if (!Number.isFinite(obsPrice)) continue;
      const rawRecordedAt = ownProp(obs, 'recorded_at');
      const recordedMs =
        typeof rawRecordedAt === 'string' && !/\p{Cc}/u.test(rawRecordedAt)
          ? Date.parse(rawRecordedAt)
          : NaN;
      if (!Number.isFinite(recordedMs) || recordedMs < windowStartMs || recordedMs > windowEndMs) {
        continue;
      }
      if (isImplausiblyLowPrice(obsPrice, plausibleInStock)) {
        continue;
      }
      if (observed90dFloor === null || obsPrice < observed90dFloor) {
        observed90dFloor = obsPrice;
      }
    }
  }

  const roundedBestPrice = Math.round(best.price_current);
  const roundedFloor = observed90dFloor !== null ? Math.round(observed90dFloor) : null;
  const isAllTimeLow90d = roundedFloor !== null && roundedBestPrice <= roundedFloor;

  return {
    bestPrice: roundedBestPrice,
    bestOfferId: best.id,
    merchantName: best.merchantName,
    isAllTimeLow90d,
    observed90dFloor: roundedFloor,
    productName,
    productUrl,
  };
}

function collectUnsubscribedEmails(
  rawSource: unknown,
  target: Set<string>,
  errorMessage: string
): void {
  if (safeIsSet(rawSource)) {
    for (const addr of Set.prototype.values.call(rawSource)) {
      const normalized = normalizeAlertSubscriberEmail(addr);
      if (normalized) target.add(normalized);
    }
    return;
  }
  if (safeIsArray(rawSource)) {
    const dense = denseArrayElements(rawSource, MAX_CATALOG_ARRAY_ITEMS, false);
    for (let i = 0; i < dense.length; i += 1) {
      const normalized = normalizeAlertSubscriberEmail(dense[i]);
      if (normalized) target.add(normalized);
    }
    return;
  }
  throw new Error(errorMessage);
}

/**
 * Evaluates active price alerts past the 7-day cooldown and dispatches localized emails
 * when `apply === true` (`--apply`), or logs a read-only structured summary in `--dry-run` mode.
 */
export async function runPriceAlertsDigest(
  supabase: RateSupabaseClient,
  options: PriceAlertsDigestOptions = {}
): Promise<PriceAlertsDigestSummary> {
  if (typeof supabase !== 'object' || supabase === null || safeIsArray(supabase)) {
    throw new Error('Supabase client must be an object.');
  }
  if (!resolveObjectMethod(supabase, 'from')) {
    throw new Error('Supabase client method "from" is not available.');
  }
  if (!isPlainRecord(options)) {
    throw new Error('Digest options must be a plain object.');
  }

  const rawApply = ownProp(options, 'apply');
  const rawDryRun = ownProp(options, 'dryRun');
  if (rawApply !== undefined && typeof rawApply !== 'boolean') {
    throw new Error('options.apply must be a boolean.');
  }
  if (rawDryRun !== undefined && typeof rawDryRun !== 'boolean') {
    throw new Error('options.dryRun must be a boolean.');
  }
  if (rawApply === true && rawDryRun === true) {
    throw new Error('--dry-run does not combine with --apply.');
  }

  const apply = rawApply === true;
  const mode: 'dry-run' | 'apply' = apply ? 'apply' : 'dry-run';
  const rawLimit = ownProp(options, 'limit');
  const limit = rawLimit === undefined ? DEFAULT_ALERT_DIGEST_LIMIT : validateStrictLimit(rawLimit);

  const rawNow = ownProp(options, 'now');
  const now = rawNow === undefined ? new Date() : rawNow;
  let nowMs = NaN;
  if (safeIsDate(now)) {
    try {
      nowMs = Date.prototype.getTime.call(now);
    } catch {
      nowMs = NaN;
    }
  }
  if (!safeIsDate(now) || !Number.isFinite(nowMs)) {
    throw new Error('options.now must be a valid Date.');
  }
  const rawSiteOrigin = ownProp(options, 'siteOrigin');
  const siteOrigin = validateHttpsSiteOrigin(
    rawSiteOrigin === undefined ? DEFAULT_RATE_SITE_ORIGIN : rawSiteOrigin
  );

  let unsubscribeSecret = '';
  let resendApiKey = '';
  let fromEmail = '';
  const rawAudienceIdProp = ownProp(options, 'audienceId');
  if (rawAudienceIdProp !== undefined && typeof rawAudienceIdProp !== 'string') {
    validateResendAudienceId(rawAudienceIdProp);
  }
  const rawAudienceId = typeof rawAudienceIdProp === 'string' ? rawAudienceIdProp.trim() : '';
  const audienceId = rawAudienceId ? validateResendAudienceId(rawAudienceIdProp) : '';

  const rawUnsubscribeSecret = ownProp(options, 'unsubscribeSecret');
  const rawResendApiKey = ownProp(options, 'resendApiKey');
  const rawFromEmail = ownProp(options, 'fromEmail');

  if (apply) {
    assertValidAlertUnsubscribeSecret(rawUnsubscribeSecret);
    unsubscribeSecret = rawUnsubscribeSecret as string;
    resendApiKey = validateResendApiKey(rawResendApiKey);
    fromEmail = validateSenderFromAddress(rawFromEmail);
  }

  const fetchImplOpt = readOptionalOwnFunction<typeof fetch>(
    options,
    'fetchImpl',
    'options.fetchImpl',
    false
  );
  const sendEmailOpt = readOptionalOwnFunction<NonNullable<PriceAlertsDigestOptions['sendEmail']>>(
    options,
    'sendEmail',
    'options.sendEmail'
  );
  const fetchUnsubOpt = readOptionalOwnFunction<
    NonNullable<PriceAlertsDigestOptions['fetchUnsubscribed']>
  >(options, 'fetchUnsubscribed', 'options.fetchUnsubscribed');

  // Build lowercase suppression Set<string> before sending any email.
  const unsubscribedSet = new Set<string>();
  const rawUnsubscribedEmails = ownProp(options, 'unsubscribedEmails');
  if (rawUnsubscribedEmails !== undefined) {
    collectUnsubscribedEmails(
      rawUnsubscribedEmails,
      unsubscribedSet,
      'options.unsubscribedEmails must be a Set or array of strings.'
    );
  }
  if (audienceId) {
    const fetchUnsubFn = fetchUnsubOpt ?? fetchResendUnsubscribedEmails;
    if (apply) {
      const remoteUnsub = await fetchUnsubFn({
        resendApiKey,
        audienceId,
        fetchImpl: fetchImplOpt,
      });
      collectUnsubscribedEmails(
        remoteUnsub,
        unsubscribedSet,
        'fetchUnsubscribed must return a Set or array of strings.'
      );
    } else if (typeof rawResendApiKey === 'string' && rawResendApiKey.trim()) {
      try {
        const remoteUnsub = await fetchUnsubFn({
          resendApiKey: validateResendApiKey(rawResendApiKey),
          audienceId,
          fetchImpl: fetchImplOpt,
        });
        collectUnsubscribedEmails(
          remoteUnsub,
          unsubscribedSet,
          'fetchUnsubscribed must return a Set or array of strings.'
        );
      } catch (err) {
        logger.warn(
          'alerts_digest.suppression_dry_run_warn',
          `Dry-run could not fetch Resend suppression list: ${safeErrorMessage(err)}`
        );
      }
    }
  }

  const guardedReadSupabase = createGuardedReadClient(supabase);
  const cooldownCutoffIso = new Date(nowMs - ALERT_COOLDOWN_MS).toISOString();
  const rawAlerts = await fetchByKey<PriceAlertRow>(
    guardedReadSupabase,
    'price_alerts',
    'id, master_product_id, subscriber_email, target_price, price_when_created, locale, is_active, last_triggered_at, created_at, updated_at',
    'id',
    query =>
      query
        .eq('is_active', true)
        .not('subscriber_email', 'is', null)
        .or(`last_triggered_at.is.null,last_triggered_at.lte.${cooldownCutoffIso}`)
  );
  const alertRows = validateFetchedPlainRows<Record<string, unknown>>(rawAlerts, 'price_alerts');

  let skippedInactiveOrInvalid = 0;
  let skippedCooldown = 0;

  interface ValidAlertRow {
    readonly id: string;
    readonly masterProductId: string;
    readonly email: string;
    readonly locale: AlertLocale;
    readonly targetPrice: number;
    readonly createdAtMs: number;
    readonly lastTriggeredAtIso: string | null;
  }

  const readyAlerts: ValidAlertRow[] = [];
  for (const row of alertRows) {
    if (!isPlainRecord(row)) {
      skippedInactiveOrInvalid += 1;
      continue;
    }
    if (ownProp(row, 'is_active') !== true) {
      skippedInactiveOrInvalid += 1;
      continue;
    }
    const rowId = ownProp(row, 'id');
    const rowMasterId = ownProp(row, 'master_product_id');
    if (
      typeof rowId !== 'string' ||
      !STRICT_UUID_REGEX.test(rowId) ||
      typeof rowMasterId !== 'string' ||
      !STRICT_UUID_REGEX.test(rowMasterId)
    ) {
      skippedInactiveOrInvalid += 1;
      continue;
    }
    const email = normalizeAlertSubscriberEmail(ownProp(row, 'subscriber_email'));
    const targetPrice = parseSafeVndNumber(ownProp(row, 'target_price'));
    if (!email || !Number.isFinite(targetPrice)) {
      skippedInactiveOrInvalid += 1;
      continue;
    }
    const rawLastTriggeredAt = ownProp(row, 'last_triggered_at');
    if (!isAlertPastCooldown(rawLastTriggeredAt as string | null | undefined, now)) {
      skippedCooldown += 1;
      continue;
    }
    const lastTriggeredAtMs = parseAlertLastTriggeredAtMs(rawLastTriggeredAt);
    const lastTriggeredAtIso =
      lastTriggeredAtMs === null || !Number.isFinite(lastTriggeredAtMs)
        ? null
        : new Date(lastTriggeredAtMs).toISOString();
    const rawCreatedAt = ownProp(row, 'created_at');
    const parsedCreatedAt =
      typeof rawCreatedAt === 'string' && !/\p{Cc}/u.test(rawCreatedAt) && rawCreatedAt.trim()
        ? Date.parse(rawCreatedAt.trim())
        : NaN;
    readyAlerts.push({
      id: rowId.toLowerCase(),
      masterProductId: rowMasterId.toLowerCase(),
      email,
      locale: normalizeAlertLocale(ownProp(row, 'locale')),
      targetPrice: Math.round(targetPrice),
      createdAtMs: Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : Number.POSITIVE_INFINITY,
      lastTriggeredAtIso,
    });
  }

  // Deterministic epoch-ms FIFO order so mixed ISO formats (+00:00 vs Z vs .sssZ) never misorder.
  readyAlerts.sort((a, b) => {
    if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs < b.createdAtMs ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const candidateMasterIds = [...new Set(readyAlerts.map(a => a.masterProductId))];

  const [masterRows, categoryRows, offerRows] =
    candidateMasterIds.length > 0
      ? await Promise.all([
          selectInByKey<Record<string, unknown>>(
            guardedReadSupabase,
            'master_products',
            'id, slug, name, model, status, category_id, metadata, specifications',
            'id',
            candidateMasterIds,
            'id',
            query => query.eq('status', 'published')
          ),
          fetchByKey<AlertCategoryRow>(guardedReadSupabase, 'categories', 'id, slug', 'id').then(
            rows => validateFetchedPlainRows<Record<string, unknown>>(rows, 'categories')
          ),
          selectInByKey<Record<string, unknown>>(
            guardedReadSupabase,
            'products',
            'id, cluster_id, merchant_id, platform, title, price_current, availability, stock, origin',
            'cluster_id',
            candidateMasterIds,
            'id',
            query => query.eq('origin', 'crawl')
          ),
        ])
      : [[], [], []];

  const publishedMasterIds = new Set<string>();
  for (const m of masterRows) {
    const mId = ownProp(m, 'id');
    if (
      typeof mId === 'string' &&
      mId.length > 0 &&
      !/\p{Cc}/u.test(mId) &&
      !isUnsafeObjectKey(mId) &&
      ownProp(m, 'status') === 'published'
    ) {
      publishedMasterIds.add(mId.toLowerCase());
    }
  }

  const relevantOffers: Record<string, unknown>[] = [];
  const merchantIdSet = new Set<string>();
  const offerProductIdSet = new Set<string>();
  for (const o of offerRows) {
    const clusterId = ownProp(o, 'cluster_id');
    if (
      typeof clusterId !== 'string' ||
      /\p{Cc}/u.test(clusterId) ||
      isUnsafeObjectKey(clusterId) ||
      !publishedMasterIds.has(clusterId.toLowerCase())
    ) {
      continue;
    }
    relevantOffers.push(o);
    const merchantId = ownProp(o, 'merchant_id');
    if (
      typeof merchantId === 'string' &&
      merchantId.length > 0 &&
      !/\p{Cc}/u.test(merchantId) &&
      !isUnsafeObjectKey(merchantId)
    ) {
      merchantIdSet.add(merchantId);
    }
    const offerId = ownProp(o, 'id');
    if (
      typeof offerId === 'string' &&
      offerId.length > 0 &&
      !/\p{Cc}/u.test(offerId) &&
      !isUnsafeObjectKey(offerId)
    ) {
      offerProductIdSet.add(offerId);
    }
  }

  const merchantIds = [...merchantIdSet];
  const offerProductIds = [...offerProductIdSet];

  const ninetyDaysAgoIso = new Date(nowMs - ALERT_ATL_WINDOW_MS).toISOString();
  const [merchantRows, historyRows] = await Promise.all([
    merchantIds.length > 0
      ? selectInByKey<Record<string, unknown>>(
          guardedReadSupabase,
          'merchants',
          'id, name, platform, is_official, archived_at',
          'id',
          merchantIds
        )
      : Promise.resolve([] as Record<string, unknown>[]),
    offerProductIds.length > 0
      ? selectInByKey<Record<string, unknown>>(
          guardedReadSupabase,
          'price_history',
          'id, product_id, price, recorded_at, origin',
          'product_id',
          offerProductIds,
          'id',
          query =>
            query
              .eq('origin', 'crawl')
              .gte('recorded_at', ninetyDaysAgoIso)
              .gt('price', 0)
              .lte('price', MAX_VALID_VND_PRICE)
        )
      : Promise.resolve([] as Record<string, unknown>[]),
  ]);

  const categorySlugById = new Map<string, string>();
  for (const cat of categoryRows) {
    const catId = ownProp(cat, 'id');
    const catSlug = ownProp(cat, 'slug');
    if (
      typeof catId === 'string' &&
      catId.length > 0 &&
      !/\p{Cc}/u.test(catId) &&
      !isUnsafeObjectKey(catId) &&
      typeof catSlug === 'string' &&
      !/\p{Cc}/u.test(catSlug)
    ) {
      categorySlugById.set(catId, catSlug);
    }
  }

  const merchantById = new Map<string, Record<string, unknown>>();
  for (const m of merchantRows) {
    const mId = ownProp(m, 'id');
    if (
      typeof mId === 'string' &&
      mId.length > 0 &&
      !/\p{Cc}/u.test(mId) &&
      !isUnsafeObjectKey(mId)
    ) {
      merchantById.set(mId, m);
    }
  }

  const offersByMasterId = new Map<string, Record<string, unknown>[]>();
  for (const offer of relevantOffers) {
    const clusterId = ownProp(offer, 'cluster_id');
    if (typeof clusterId !== 'string') continue;
    const key = clusterId.toLowerCase();
    const list = offersByMasterId.get(key) ?? [];
    list.push(offer);
    offersByMasterId.set(key, list);
  }

  const historyByProductId = new Map<string, Record<string, unknown>[]>();
  for (const obs of historyRows) {
    const productId = ownProp(obs, 'product_id');
    if (
      typeof productId !== 'string' ||
      productId.length === 0 ||
      /\p{Cc}/u.test(productId) ||
      isUnsafeObjectKey(productId)
    ) {
      continue;
    }
    const list = historyByProductId.get(productId) ?? [];
    list.push(obs);
    historyByProductId.set(productId, list);
  }

  const evaluationByMasterId = new Map<string, MasterBestOfferEvaluation | null>();
  for (const master of masterRows) {
    const masterId = ownProp(master, 'id');
    if (
      typeof masterId !== 'string' ||
      masterId.length === 0 ||
      /\p{Cc}/u.test(masterId) ||
      isUnsafeObjectKey(masterId)
    ) {
      continue;
    }
    const masterKey = masterId.toLowerCase();
    evaluationByMasterId.set(
      masterKey,
      evaluatePublishedMasterOffers({
        master,
        offers: offersByMasterId.get(masterKey) ?? [],
        merchantById,
        historyByProductId,
        categorySlugById,
        siteOrigin,
        nowMs,
      })
    );
  }

  let skippedUnpublishedOrNoOffer = 0;
  let skippedAboveTarget = 0;
  let skippedUnsubscribed = 0;
  const triggerableSubscribed: EligiblePriceAlertCandidate[] = [];

  for (const alert of readyAlerts) {
    const evalResult = evaluationByMasterId.get(alert.masterProductId) ?? null;
    if (!evalResult) {
      skippedUnpublishedOrNoOffer += 1;
      continue;
    }
    if (evalResult.bestPrice > alert.targetPrice) {
      skippedAboveTarget += 1;
      continue;
    }
    if (unsubscribedSet.has(alert.email)) {
      skippedUnsubscribed += 1;
      continue;
    }
    triggerableSubscribed.push({
      alertId: alert.id,
      masterProductId: alert.masterProductId,
      subscriberEmail: alert.email,
      locale: alert.locale,
      targetPrice: alert.targetPrice,
      bestPrice: evalResult.bestPrice,
      bestOfferId: evalResult.bestOfferId,
      merchantName: evalResult.merchantName,
      productName: evalResult.productName,
      productUrl: evalResult.productUrl,
      isAllTimeLow90d: evalResult.isAllTimeLow90d,
      observed90dFloor: evalResult.observed90dFloor,
      lastTriggeredAtIso: alert.lastTriggeredAtIso,
    });
  }

  const planned = triggerableSubscribed.slice(0, limit);
  const atl90dCount = planned.filter(c => c.isAllTimeLow90d).length;

  let emailsSent = 0;
  let emailsFailed = 0;
  let dbUpdatesSucceeded = 0;
  let dbUpdatesFailed = 0;
  let idempotencyReconciled = 0;
  let skippedIdempotencyConflict = 0;

  if (apply) {
    const sendFn = sendEmailOpt ?? sendPriceAlertEmail;
    const issuedAtUnixSec = Math.floor(nowMs / 1000);
    const triggeredIso = now.toISOString();
    const fromFn = resolveObjectMethod<(tableName: string) => unknown>(supabase, 'from');
    if (!fromFn) {
      throw new Error('Supabase client method "from" is not available.');
    }

    for (const candidate of planned) {
      const token = signAlertUnsubscribeToken(
        {
          alertId: candidate.alertId,
          email: candidate.subscriberEmail,
          masterProductId: candidate.masterProductId,
          issuedAtUnixSec,
        },
        unsubscribeSecret
      );
      const idempotencyKey = buildPriceAlertIdempotencyKey({
        alertId: candidate.alertId,
        lastTriggeredAt: candidate.lastTriggeredAtIso,
      });

      let shouldUpdateDb = false;
      let reconciledPayloadMismatch = false;
      try {
        await sendFn({
          toEmail: candidate.subscriberEmail,
          fromEmail,
          resendApiKey,
          locale: candidate.locale,
          productName: candidate.productName,
          targetPrice: candidate.targetPrice,
          bestPrice: candidate.bestPrice,
          merchantName: candidate.merchantName,
          productUrl: candidate.productUrl,
          unsubscribeToken: token,
          siteOrigin,
          isAllTimeLow90d: candidate.isAllTimeLow90d,
          idempotencyKey,
          fetchImpl: fetchImplOpt,
        });
        shouldUpdateDb = true;
        emailsSent += 1;
      } catch (err) {
        if (isResendApiError(err) && err.isIdempotentPayloadMismatch) {
          idempotencyReconciled += 1;
          shouldUpdateDb = true;
          reconciledPayloadMismatch = true;
          logger.warn(
            'alerts_digest.idempotency_payload_mismatch',
            `Resend returned HTTP 409 (${err.errorName ?? 'idempotent_request_mismatch'}) for alert ${candidate.alertId}; skipping duplicate send and reconciling last_triggered_at.`,
            {
              alertId: candidate.alertId,
              masterProductId: candidate.masterProductId,
              status: err.status,
              errorName: err.errorName,
              idempotencyKey,
            }
          );
        } else if (isResendApiError(err) && err.isConcurrentIdempotentRequest) {
          skippedIdempotencyConflict += 1;
          logger.warn(
            'alerts_digest.idempotency_concurrent_conflict',
            `Resend returned HTTP 409 (${err.errorName ?? 'concurrent_idempotent_requests'}) for alert ${candidate.alertId}; skipping DB update while peer request is in flight.`,
            {
              alertId: candidate.alertId,
              masterProductId: candidate.masterProductId,
              status: err.status,
              errorName: err.errorName,
              idempotencyKey,
            }
          );
        } else {
          emailsFailed += 1;
          logger.error(
            'alerts_digest.send_failed',
            `Failed to send price-alert email for alert ${candidate.alertId}: ${safeErrorMessage(err)}`,
            {
              alertId: candidate.alertId,
              masterProductId: candidate.masterProductId,
            }
          );
        }
      }

      // Update last_triggered_at + updated_at ONLY after Resend confirms 2xx delivery
      // or returns 409 payload mismatch proving this cycle's key was already sent.
      if (!shouldUpdateDb) continue;

      let updateErrorMessage: string | null = null;
      try {
        const tableBuilder = fromFn('price_alerts');
        const updateFn = resolveObjectMethod<(payload: Record<string, unknown>) => unknown>(
          tableBuilder,
          'update'
        );
        if (!updateFn) {
          throw new Error('Supabase query builder method "update" is not available.');
        }
        const updateBuilder = updateFn({
          last_triggered_at: triggeredIso,
          updated_at: triggeredIso,
        });
        const eqFn = resolveObjectMethod<(column: string, value: string) => unknown>(
          updateBuilder,
          'eq'
        );
        if (!eqFn) {
          throw new Error('Supabase query builder method "eq" is not available.');
        }
        const { raw: updateRes } = await awaitQueryResult(eqFn('id', candidate.alertId));
        const validation = validatePriceAlertUpdateResponse(updateRes);
        if (!validation.ok) {
          updateErrorMessage = validation.errorMessage ?? 'unknown error';
        }
      } catch (err) {
        updateErrorMessage = safeErrorMessage(err);
      }

      if (updateErrorMessage !== null) {
        dbUpdatesFailed += 1;
        logger.error(
          'alerts_digest.db_update_failed',
          reconciledPayloadMismatch
            ? `Resend reported 409 idempotent payload mismatch for alert ${candidate.alertId}, but reconciling last_triggered_at failed: ${updateErrorMessage}`
            : `Resend accepted email for alert ${candidate.alertId}, but updating last_triggered_at failed: ${updateErrorMessage}`,
          {
            alertId: candidate.alertId,
            masterProductId: candidate.masterProductId,
            reconciledPayloadMismatch,
          }
        );
      } else {
        dbUpdatesSucceeded += 1;
      }
    }
  }

  const summary: PriceAlertsDigestSummary = {
    mode,
    apply,
    limit,
    scannedAlerts: alertRows.length,
    skippedInactiveOrInvalid,
    skippedCooldown,
    skippedUnpublishedOrNoOffer,
    skippedAboveTarget,
    skippedUnsubscribed,
    eligibleAlerts: triggerableSubscribed.length,
    plannedAlerts: planned.length,
    emailsSent,
    emailsFailed,
    dbUpdatesSucceeded,
    dbUpdatesFailed,
    idempotencyReconciled,
    skippedIdempotencyConflict,
    atl90dCount,
    candidates: planned,
  };

  logger.info(
    'alerts_digest.summary',
    `Price alerts digest [${mode.toUpperCase()}]: ${planned.length} planned (${triggerableSubscribed.length} eligible, ${atl90dCount} at 90d ATL), ${emailsSent} sent, ${dbUpdatesSucceeded} DB updates.`,
    {
      mode,
      apply,
      limit,
      scannedAlerts: summary.scannedAlerts,
      skippedInactiveOrInvalid,
      skippedCooldown,
      skippedUnpublishedOrNoOffer,
      skippedAboveTarget,
      skippedUnsubscribed,
      eligibleAlerts: summary.eligibleAlerts,
      plannedAlerts: summary.plannedAlerts,
      emailsSent,
      emailsFailed,
      dbUpdatesSucceeded,
      dbUpdatesFailed,
      idempotencyReconciled,
      skippedIdempotencyConflict,
      atl90dCount,
    }
  );

  return summary;
}

export interface PriceAlertsDigestCliRunners {
  readonly env?: NodeJS.ProcessEnv;
  readonly getClient?: (env: NodeJS.ProcessEnv) => Promise<WorkerRateClient>;
  readonly runDigest?: (
    supabase: RateSupabaseClient,
    options: PriceAlertsDigestOptions
  ) => Promise<PriceAlertsDigestSummary>;
}

/**
 * CLI entrypoint runner. Validates flags and `--apply` secrets BEFORE opening a `rate_worker`
 * Auth session, signs out in `finally`, and throws if any delivery or DB update failed.
 */
export async function runPriceAlertsDigestCli(
  argv: readonly string[],
  runners: PriceAlertsDigestCliRunners = {}
): Promise<PriceAlertsDigestSummary> {
  const args = parsePriceAlertsDigestArgs(argv);
  if (!isPlainRecord(runners)) {
    throw new Error('CLI runners must be a plain object.');
  }

  let hasOwnEnv = false;
  try {
    hasOwnEnv = Object.prototype.hasOwnProperty.call(runners, 'env');
  } catch {
    throw new Error('CLI runners.env could not be inspected.');
  }
  let env: NodeJS.ProcessEnv = process.env;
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
      if (!isProcessEnvOrPlainRecord(envDesc.value)) {
        throw new Error('CLI runners.env must be a plain object.');
      }
      env = envDesc.value as NodeJS.ProcessEnv;
    }
  }
  if (!isProcessEnvOrPlainRecord(env)) {
    throw new Error('CLI env must be a plain object.');
  }

  const rawSiteOrigin =
    ownStringProp(env, 'RATE_SITE_ORIGIN') ||
    ownStringProp(env, 'APP_PUBLIC_URL') ||
    ownStringProp(env, 'NEXT_PUBLIC_SITE_URL') ||
    DEFAULT_RATE_SITE_ORIGIN;
  const siteOrigin = validateHttpsSiteOrigin(rawSiteOrigin);

  // Pass raw RATE_ALERT_UNSUBSCRIBE_SECRET without trimming so padded/newline-terminated
  // values fail closed identically to apps/web (#1875).
  const rawSecret = ownStringProp(env, 'RATE_ALERT_UNSUBSCRIBE_SECRET');
  const rawResendKey = ownStringProp(env, 'RESEND_API_KEY').trim();
  const rawFrom = ownStringProp(env, 'ALERT_EMAIL_FROM').trim();
  const rawAudienceIdProp = ownProp(env, 'RESEND_AUDIENCE_ID');
  if (rawAudienceIdProp !== undefined && typeof rawAudienceIdProp !== 'string') {
    validateResendAudienceId(rawAudienceIdProp);
  }
  const rawAudienceId = typeof rawAudienceIdProp === 'string' ? rawAudienceIdProp.trim() : '';
  const audienceId = rawAudienceId ? validateResendAudienceId(rawAudienceIdProp) : '';

  if (args.apply) {
    assertValidAlertUnsubscribeSecret(rawSecret);
    validateResendApiKey(rawResendKey);
    validateSenderFromAddress(rawFrom);
  }

  const getClient =
    readOptionalOwnFunction<NonNullable<PriceAlertsDigestCliRunners['getClient']>>(
      runners,
      'getClient',
      'runners.getClient'
    ) ?? getWorkerRateClient;
  const runDigest =
    readOptionalOwnFunction<NonNullable<PriceAlertsDigestCliRunners['runDigest']>>(
      runners,
      'runDigest',
      'runners.runDigest'
    ) ?? runPriceAlertsDigest;

  const workerClient = await getClient(env);
  if (typeof workerClient !== 'object' || workerClient === null || safeIsArray(workerClient)) {
    throw new Error('getClient returned an invalid worker client.');
  }
  const signOutFn = resolveObjectMethod<() => Promise<void>>(workerClient, 'signOut');
  const rawHost = ownProp(workerClient, 'host');
  const safeHost = typeof rawHost === 'string' && !/\p{Cc}/u.test(rawHost) ? rawHost : 'unknown';

  try {
    logger.info(
      'alerts_digest.target',
      `Target: ${safeHost} [mode=${args.apply ? 'APPLY' : 'DRY-RUN'}, limit=${args.limit}]`,
      {
        host: safeHost,
        apply: args.apply,
        limit: args.limit,
        suppressionConfigured: Boolean(audienceId),
      }
    );
    const summary = await runDigest(workerClient, {
      apply: args.apply,
      limit: args.limit,
      siteOrigin,
      ...(args.apply
        ? {
            unsubscribeSecret: rawSecret,
            resendApiKey: rawResendKey,
            fromEmail: rawFrom,
          }
        : rawResendKey
          ? { resendApiKey: rawResendKey }
          : {}),
      ...(audienceId ? { audienceId } : {}),
    });

    if (!isPlainRecord(summary)) {
      throw new Error('runDigest returned an invalid summary.');
    }
    const emailsFailed = ownProp(summary, 'emailsFailed');
    const dbUpdatesFailed = ownProp(summary, 'dbUpdatesFailed');
    if (
      typeof emailsFailed !== 'number' ||
      !Number.isFinite(emailsFailed) ||
      typeof dbUpdatesFailed !== 'number' ||
      !Number.isFinite(dbUpdatesFailed)
    ) {
      throw new Error('runDigest returned an invalid summary.');
    }

    if (emailsFailed > 0 || dbUpdatesFailed > 0) {
      throw new Error(
        `Price alerts digest finished with ${emailsFailed} failed email(s) and ${dbUpdatesFailed} failed DB update(s).`
      );
    }
    return summary as unknown as PriceAlertsDigestSummary;
  } finally {
    if (signOutFn) {
      await signOutFn();
    }
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  runPriceAlertsDigestCli(process.argv.slice(2)).catch((err: unknown) => {
    logger.error('alerts_digest.fatal', `Price alerts digest failed: ${safeErrorMessage(err)}`);
    process.exit(1);
  });
}
