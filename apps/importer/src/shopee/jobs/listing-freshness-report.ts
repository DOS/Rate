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
export const MAX_PAGES = 10_000;
const MAX_THENABLE_DEPTH = 8;
const MAX_CLI_ARG_LENGTH = 1024;
const MAX_PLATFORM_LENGTH = 256;
const MAX_TIMESTAMP_LENGTH = 128;
const MAX_SUPABASE_KEY_LENGTH = 4096;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MISSING_ENV_ERROR = 'Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment.';
const MALFORMED_URL_ENV_ERROR = 'Missing or malformed SUPABASE_URL in environment.';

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

function sanitizeText(value: unknown, maxUnits = 500): string {
  if (typeof value !== 'string') return '';
  return sliceWellFormedUtf16(value.replace(/\p{Cc}+/gu, ' ').trim(), maxUnits).trimEnd();
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeInstanceOfPromise(value: unknown): value is Promise<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function safeToError(err: unknown, fallbackMessage: string): Error {
  try {
    if (err instanceof Error) {
      return err;
    }
  } catch {
    // Fall through to fallback Error.
  }
  return new Error(fallbackMessage);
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
  if (typeof process !== 'undefined' && value === process.env) {
    try {
      Reflect.ownKeys(value);
      return true;
    } catch {
      return false;
    }
  }
  return isPlainEnvelope(value);
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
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
    const hasGet = Object.prototype.hasOwnProperty.call(desc, 'get');
    const hasSet = Object.prototype.hasOwnProperty.call(desc, 'set');
    if ((hasGet || hasSet) && typeof desc.get !== 'function') {
      return OWN_PROP_WRITE_ONLY;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY ? undefined : value;
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnRowId(obj: unknown, key: string): string | null {
  const value = readOwnPropStrict(obj, key);
  if (value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY) return null;
  if (typeof value === 'string') {
    if (!value.trim() || /\p{Cc}/u.test(value) || isUnsafeObjectKey(value)) {
      return null;
    }
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Object.is(value, -0) ? 0 : value);
  }
  return null;
}

function redactSecrets(raw: unknown, extraSecrets?: readonly (string | undefined)[]): string {
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else {
    let isErr = false;
    try {
      isErr = raw instanceof Error;
    } catch {
      isErr = false;
    }
    if (isErr) {
      try {
        const msg = (raw as Error).message;
        text = typeof msg === 'string' ? msg : 'unknown error';
      } catch {
        text = 'unknown error';
      }
    } else if (typeof raw === 'object' && raw !== null) {
      const ownMsg = ownProp(raw, 'message');
      if (typeof ownMsg === 'string') {
        text = ownMsg;
      } else {
        try {
          text = String(raw);
        } catch {
          text = 'unknown error';
        }
      }
    } else {
      try {
        text = String(raw);
      } catch {
        text = 'unknown error';
      }
    }
  }

  let out = toWellFormedUtf16(text)
    .replace(/\p{Cc}+/gu, ' ')
    .trim();

  if (safeIsArray(extraSecrets)) {
    for (let i = 0; i < extraSecrets.length; i += 1) {
      let secret: unknown;
      try {
        secret = Object.prototype.hasOwnProperty.call(extraSecrets, i)
          ? extraSecrets[i]
          : undefined;
      } catch {
        secret = undefined;
      }
      if (typeof secret === 'string') {
        const trimmed = secret.trim();
        if (trimmed.length >= 6) {
          out = out.split(trimmed).join('[REDACTED]');
        }
      }
    }
  }

  out = out
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/Bearer\s+[^\s"'`,;)}]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]')
    .replace(
      /\b(?:sb_secret|sb_publishable|sbp|dos_sk|sk_live|sk_test)_[A-Za-z0-9_-]+/gi,
      '[REDACTED]'
    )
    .replace(
      /([?&](?:apikey|api_key|access_token|token|secret|key|password)=)[^&\s"'`,;)}]+/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\b(?:apikey|api_key|x-api-key|supabase_anon_key|next_public_supabase_anon_key|supabase_secret_key|supabase_service_role_key|supabase_key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\bauthorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    );

  return sliceWellFormedUtf16(out, 1000).trimEnd() || 'unknown error';
}

export function formatFatalErrorMessage(err: unknown, env?: unknown): string {
  const extraSecrets: Array<string | undefined> = [];
  if (isEnvRecord(env)) {
    for (const key of [
      'SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'SUPABASE_SERVICE_ROLE_KEY',
      'SUPABASE_SECRET_KEY',
      'SUPABASE_KEY',
    ]) {
      const value = ownProp(env, key);
      if (typeof value === 'string') {
        extraSecrets.push(value);
      }
    }
  }
  return redactSecrets(err, extraSecrets);
}

function readEnvVarStrict(
  env: Record<string, string | undefined>,
  key: string,
  invalidErrorMessage: string
): string {
  const value = readOwnPropStrict(env, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable "${key}" could not be read.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`Environment variable "${key}" is a write-only accessor.`);
  }
  if (value === undefined) {
    return '';
  }
  if (typeof value !== 'string') {
    throw new Error(invalidErrorMessage);
  }
  if (/\p{Cc}/u.test(value) || !isWellFormedUtf16(value)) {
    throw new Error(invalidErrorMessage);
  }
  return value.trim();
}

function safeWriteStderr(writeStderr: (chunk: string) => void, line: string): void {
  const sanitized = `${sanitizeText(line, 1024)}\n`;
  try {
    writeStderr(sanitized);
  } catch {
    // Ignore diagnostic stderr write failures so stdout JSON output remains intact.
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
        if (
          desc &&
          Object.prototype.hasOwnProperty.call(desc, 'value') &&
          typeof desc.value === 'function'
        ) {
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
  if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) {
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

interface ResolvedQueryBox {
  readonly raw: unknown;
}

function wrapResolvedRaw(raw: unknown): ResolvedQueryBox {
  const box = Object.create(null) as { raw: unknown };
  box.raw = raw;
  return box;
}

type ThenHandlerResult =
  | {
      readonly kind: 'fn';
      readonly fn: (
        onFulfilled: (v: unknown) => void,
        onRejected: (err: unknown) => void
      ) => unknown;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'throwing'; readonly error: unknown };

function resolveThenHandler(value: unknown): ThenHandlerResult {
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
          return {
            kind: 'throwing',
            error: new Error('products: query thenable descriptor could not be read'),
          };
        }
        const hasGet = Object.prototype.hasOwnProperty.call(desc, 'get');
        const hasSet = Object.prototype.hasOwnProperty.call(desc, 'set');
        if (hasGet || hasSet) {
          if (typeof desc.get !== 'function') {
            return {
              kind: 'throwing',
              error: new Error('products: query thenable "then" is a write-only accessor'),
            };
          }
          const candidate = desc.get.call(value);
          if (typeof candidate === 'function') {
            return {
              kind: 'fn',
              fn: (candidate as (...args: unknown[]) => unknown).bind(value) as (
                onFulfilled: (v: unknown) => void,
                onRejected: (err: unknown) => void
              ) => unknown,
            };
          }
          return { kind: 'none' };
        }
        if (
          Object.prototype.hasOwnProperty.call(desc, 'value') &&
          typeof desc.value === 'function'
        ) {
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
  } catch (error) {
    return { kind: 'throwing', error };
  }
}

async function awaitQueryResult(value: unknown, depth = 0): Promise<ResolvedQueryBox> {
  if (depth > MAX_THENABLE_DEPTH) {
    throw new Error('products: query thenable nesting exceeded maximum depth');
  }
  if (safeInstanceOfPromise(value)) {
    const resolved = await value;
    return wrapResolvedRaw(resolved);
  }
  const thenRes = resolveThenHandler(value);
  if (thenRes.kind === 'throwing') {
    throw safeToError(thenRes.error, 'products: query thenable threw while reading "then"');
  }
  if (thenRes.kind === 'none') {
    return wrapResolvedRaw(value);
  }
  return await new Promise<ResolvedQueryBox>((resolve, reject) => {
    let settled = false;
    const onFulfilled = (v: unknown) => {
      if (settled) return;
      settled = true;
      if (safeInstanceOfPromise(v)) {
        v.then(
          inner => resolve(wrapResolvedRaw(inner)),
          err => reject(err)
        );
        return;
      }
      const nested = resolveThenHandler(v);
      if (nested.kind === 'throwing') {
        reject(
          safeToError(nested.error, 'products: nested query thenable threw while reading "then"')
        );
        return;
      }
      if (nested.kind === 'fn') {
        void awaitQueryResult(v, depth + 1).then(resolve, reject);
        return;
      }
      resolve(wrapResolvedRaw(v));
    };
    const onRejected = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      thenRes.fn(onFulfilled, onRejected);
    } catch (err) {
      onRejected(err);
    }
  });
}

function readOptionalErrorField(rawError: object, key: string): string {
  const value = readOwnPropStrict(rawError, key);
  if (value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY) {
    return '';
  }
  if (typeof value === 'string') {
    const normalized = toWellFormedUtf16(value)
      .replace(/\p{Cc}+/gu, ' ')
      .trim();
    return normalized ? sliceWellFormedUtf16(redactSecrets(normalized), 500).trimEnd() : '';
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Object.is(value, -0) ? 0 : value);
  }
  return '';
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW || rawError === OWN_PROP_WRITE_ONLY) return 'unknown error';
  if (typeof rawError === 'string') {
    const normalized = toWellFormedUtf16(rawError)
      .replace(/\p{Cc}+/gu, ' ')
      .trim();
    return normalized
      ? sliceWellFormedUtf16(redactSecrets(normalized), 500).trimEnd()
      : 'unknown error';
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
  const message = readOptionalErrorField(rawError, 'message');
  const code = readOptionalErrorField(rawError, 'code');
  const details = readOptionalErrorField(rawError, 'details');
  if (!message && !code && !details) {
    return 'unknown error';
  }
  const extras: string[] = [];
  if (code) extras.push(`code: ${code}`);
  if (details && details !== message) extras.push(`details: ${details}`);
  const combined =
    message && extras.length > 0
      ? `${message} (${extras.join('; ')})`
      : message || extras.join('; ');
  return sliceWellFormedUtf16(redactSecrets(combined), 500).trimEnd() || 'unknown error';
}

function validateSupabaseStatus(raw: Record<string, unknown>): string | null {
  const rawStatus = readOwnPropStrict(raw, 'status');
  if (rawStatus === undefined) {
    return null;
  }
  if (rawStatus === OWN_PROP_THREW) {
    return 'PostgREST response status getter threw';
  }
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    return 'PostgREST response status is a write-only accessor';
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isFinite(rawStatus) ||
    !Number.isInteger(rawStatus) ||
    Object.is(rawStatus, -0)
  ) {
    const statusDesc = Object.is(rawStatus, -0)
      ? '-0'
      : typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return `PostgREST returned invalid HTTP status (${statusDesc})`;
  }
  if (rawStatus < 200 || rawStatus >= 300 || rawStatus === 204 || rawStatus === 205) {
    return `PostgREST returned HTTP status ${rawStatus}`;
  }
  return null;
}

function readSupabaseResponse(raw: unknown): {
  data: unknown[] | null;
  errorMessage: string | null;
} {
  if (!isPlainEnvelope(raw)) {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return { data: null, errorMessage };
  }
  const statusError = validateSupabaseStatus(raw);
  if (statusError !== null) {
    return { data: null, errorMessage: statusError };
  }
  const rawData = readOwnPropStrict(raw, 'data');
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }
  if (rawData === OWN_PROP_WRITE_ONLY) {
    return {
      data: null,
      errorMessage: 'PostgREST response data is a write-only accessor',
    };
  }
  if (!safeIsArray(rawData)) {
    const dataDesc = rawData === null ? 'null' : typeof rawData;
    return {
      data: null,
      errorMessage: `PostgREST returned non-array data (${dataDesc})`,
    };
  }
  let dataLength: unknown;
  try {
    dataLength = rawData.length;
  } catch {
    return {
      data: null,
      errorMessage: 'PostgREST response data length could not be read',
    };
  }
  if (
    typeof dataLength !== 'number' ||
    !Number.isInteger(dataLength) ||
    dataLength < 0 ||
    Object.is(dataLength, -0)
  ) {
    return {
      data: null,
      errorMessage: 'PostgREST response data has invalid length',
    };
  }
  return {
    data: rawData,
    errorMessage: null,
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
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item) || !isWellFormedUtf16(item)) {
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
  let nonEmptyPages = 0;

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
    const { raw: rawRes } = await awaitQueryResult(limited);
    const { data, errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null || data === null) {
      throw new Error(`products: ${errorMessage ?? 'unknown error'}`);
    }
    const page = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
    if (page.length === 0) {
      if (data.length > 0) {
        throw new Error('products: page contained no readable rows');
      }
      return out;
    }
    nonEmptyPages += 1;
    if (nonEmptyPages > MAX_PAGES) {
      throw new Error(`products: exceeded maximum page count (${MAX_PAGES})`);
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
  if (!isPlainEnvelope(runners)) {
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
    if (!envDesc || !Object.prototype.hasOwnProperty.call(envDesc, 'value')) {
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
    readEnvVarStrict(env, 'SUPABASE_URL', MALFORMED_URL_ENV_ERROR) ||
    readEnvVarStrict(env, 'NEXT_PUBLIC_SUPABASE_URL', MALFORMED_URL_ENV_ERROR);
  // The anon key on purpose: the report must see what any visitor sees, and nothing more.
  const key =
    readEnvVarStrict(env, 'SUPABASE_ANON_KEY', MISSING_ENV_ERROR) ||
    readEnvVarStrict(env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY', MISSING_ENV_ERROR);
  if (!rawUrl || !key || key.length > MAX_SUPABASE_KEY_LENGTH || /\s/.test(key)) {
    throw new Error(MISSING_ENV_ERROR);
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
  const safeHost = sanitizeText(host, 256) || 'unknown';
  safeWriteStderr(writeStderr, `Target: ${safeHost} (read-only)`);
  const listings = await loadListings(supabase);
  if (!safeIsArray(listings)) {
    throw new Error('loadListings must return an array of listings.');
  }
  let listingsLength: unknown;
  try {
    listingsLength = listings.length;
  } catch {
    throw new Error('loadListings returned an array with an unreadable length.');
  }
  if (
    typeof listingsLength !== 'number' ||
    !Number.isInteger(listingsLength) ||
    listingsLength < 0 ||
    Object.is(listingsLength, -0)
  ) {
    throw new Error('loadListings returned an array with an invalid length.');
  }
  const now = nowFn();
  const report = buildFreshnessReport(listings, now);
  const oldest = oldestInStockAgeDays(listings, now);
  const safeOldest =
    oldest === null || !Number.isFinite(oldest) ? null : Object.is(oldest, -0) ? 0 : oldest;
  safeWriteStderr(
    writeStderr,
    `Oldest in-stock crawl: ${safeOldest === null ? 'unknown' : `${safeOldest} days`}`
  );
  writeStdout(`${JSON.stringify(report, null, 2)}\n`);
  return report;
}

const isDirectExecution = (() => {
  if (typeof process === 'undefined' || !safeIsArray(process.argv)) return false;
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
  void (async () => {
    dotenv.config({ quiet: true });
    dotenv.config({ path: '../../.env', quiet: true });
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    await runListingFreshnessReportCli(rawArgv.slice(2));
  })().catch((err: unknown) => {
    try {
      const env = typeof process !== 'undefined' ? process.env : undefined;
      logger.error(
        'freshness.fatal',
        `Listing freshness report failed: ${formatFatalErrorMessage(err, env)}`
      );
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exit(1);
  });
}
