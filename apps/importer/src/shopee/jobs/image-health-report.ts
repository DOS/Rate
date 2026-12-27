/**
 * Read-only image health report per source host (DOS/Rate#3165, follow-up of DOS/Rate#3163).
 *
 * cdn2.cellphones.com.vn changed its image paths and nobody noticed until 12 published masters had no
 * picture. This job samples the image URLs stored in `master_products` (published products), `items`
 * and `products` (listings), probes each sampled URL with `probeImageUrlDetailed` (a ranged GET of one
 * byte: HTTP 200 and an image content type is `ok`; 404, 410 or a non-image answer is `dead`; anything
 * else, such as 403, 429, 5xx or a timeout, is `other`) and prints, per source host: sampled, ok, dead,
 * other failures and the failure rate. It also probes the pictures of a sample of published masters and
 * prints the share left with no working picture. It writes nothing.
 *
 * Each host also lists how many failing probes gave each reason (`statuses`, e.g. `http 403 x18,
 * timeout x2`, on its own `image.health.statuses` line and in `report.hosts[].statuses` of the summary),
 * so a host whose every probe is refused (a geo block) reads differently from one that is merely flaky.
 * The `image.health.host` line and the host alert keep their exact shape: Rate Services parses both
 * with regexes anchored at the end of the line (DOS/Rate#3599).
 *
 * - Sampling is deterministic: the distinct URLs of a host are sorted and `--per-host` of them taken at
 *   even steps, so two runs over the same data probe the same URLs and a change is a change in the CDN.
 * - Polite load, a hard bound per host: `--per-host` sampled URLs (default 20) plus at most
 *   `--master-per-host` extra URLs for the master check (default 20), so a host sees at most 40 requests
 *   a run by default; `--per-host-concurrency` requests in flight per host (default 2, enforced by a lane
 *   per host in both phases); `--host-concurrency` hosts at once (default 4). The master check reuses
 *   every verdict already known and picks at most 6 pictures per master.
 * - A master counts as blank only when every picture probed is proven dead (404, 410, not an image) or it
 *   has no https picture. A master whose pictures could not be proven either way (403, 429, 5xx, timeout,
 *   a host in `--ignore-hosts`, or a spent host budget) is reported as `unknown` and is left out of the
 *   share.
 * - Exit code: 0 healthy; 2 when a host's failure rate (dead plus other) is above `--max-failure-pct`
 *   (default 5) or the share of checked masters with no working picture is above `--max-blank-master-pct`
 *   (default 5); 1 for an error, including a run that read no pictures at all (a wrong key or RLS would
 *   otherwise look healthy). A host with fewer than `--min-sample` sampled URLs (default 3) is shown
 *   but cannot trip the exit code, and `--ignore-hosts` names hosts that are shown and never trip it (a
 *   host that blocks probes by policy).
 * - The last log line, event `image.health.summary`, carries the whole result as JSON for a scheduler.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/image-health-report.ts [--per-host 20] [--max-failure-pct 5]
 *     [--max-blank-master-pct 5] [--master-sample 100] [--master-per-host 20] [--min-sample 3] [--ignore-hosts h1,h2]
 *     [--per-host-concurrency 2] [--host-concurrency 4]
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { probeImageUrlDetailed, type ImageProbe, type ImageProbeDetail } from '../image-probe.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('ImageHealthReportJob');
const MAX_CLI_ARG_LENGTH = 4096;
const MAX_ARRAY_ITEMS = 200;
export const MAX_ROWS = 200_000;
const MAX_URL_LENGTH = 2000;
const MAX_SUPABASE_URL_LENGTH = 2048;
const MAX_SUPABASE_KEY_LENGTH = 4096;
export const PAGE_SIZE = 500;
export const MAX_PAGES = Math.ceil(MAX_ROWS / PAGE_SIZE) + 1;
const MASTER_PICTURES_PROBED = 6;
const EXAMPLES_PER_HOST = 3;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const PRINTABLE_ASCII_RE = /^[\x21-\x7E]+$/;
const READ_ALLOWED_HTTP_STATUSES: ReadonlySet<number> = new Set([200, 206]);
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

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_UNHEALTHY = 2;

/* -------------------------------------------------------------------------- */
/* Guards                                                                      */
/* -------------------------------------------------------------------------- */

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

function safeIsPromise(value: unknown): value is Promise<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return value instanceof Promise;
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

function isPlainArray(value: unknown): value is unknown[] {
  if (!safeIsArray(value)) {
    return false;
  }
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return false;
    }
    Reflect.ownKeys(value);
    return !Object.prototype.hasOwnProperty.call(value, '__proto__');
  } catch {
    return false;
  }
}

function isProcessEnvOrPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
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
    if (('get' in desc || 'set' in desc) && typeof desc.get !== 'function') {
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
  return typeof value === 'string' && !/\p{Cc}/u.test(value) && isWellFormedUtf16(value)
    ? value
    : null;
}

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  obj: Record<string, unknown>,
  key: string,
  label: string
): T | undefined {
  const hasOwn = hasOwnStrict(obj, key);
  if (hasOwn === OWN_PROP_THREW) {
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

function denseArrayElements(
  value: unknown,
  maxItems = MAX_ARRAY_ITEMS,
  options?: { readonly strict?: boolean; readonly label?: string }
): unknown[] {
  const strict = options?.strict === true;
  const label = options?.label ?? 'array';
  let isArr: boolean;
  try {
    isArr = Array.isArray(value);
  } catch {
    throw new Error(`${label} is unreadable`);
  }
  if (!isArr) {
    if (strict) {
      const desc = value === null ? 'null' : typeof value;
      throw new Error(`${label} returned non-array data (${desc})`);
    }
    return [];
  }
  if (!isPlainArray(value)) {
    throw new Error(`${label} must be a plain Array.prototype array`);
  }
  let rawLength: unknown;
  try {
    rawLength = value.length;
  } catch {
    throw new Error(`${label} length could not be read`);
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    throw new Error(`${label} length is invalid`);
  }
  if (strict && rawLength > maxItems) {
    throw new Error(`${label} returned oversized page (${rawLength} > ${maxItems})`);
  }
  const limit = Math.min(rawLength, maxItems);
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    const present = hasOwnStrict(value, String(i));
    if (present === OWN_PROP_THREW) {
      throw new Error(`${label} element at index ${i} could not be inspected`);
    }
    if (!present) {
      throw new Error(`${label} contains a sparse array hole at index ${i}`);
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, i);
    } catch {
      throw new Error(`${label} element at index ${i} could not be read`);
    }
    if (!desc || (('get' in desc || 'set' in desc) && typeof desc.get !== 'function')) {
      throw new Error(`${label} contains a write-only element at index ${i}`);
    }
    let item: unknown;
    try {
      item = (value as Record<number, unknown>)[i];
    } catch {
      throw new Error(`${label} element getter threw at index ${i}`);
    }
    appendArrayElement(out, item);
  }
  return out;
}

function resolveMethod(obj: unknown, name: string): ((...a: unknown[]) => unknown) | null {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(name)) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, name)) {
        const desc = Object.getOwnPropertyDescriptor(cur, name);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...a: unknown[]) => unknown).bind(obj);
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
  const fn = resolveMethod(target, methodName);
  if (!fn) throw new Error(`Supabase client method "${methodName}" is not available`);
  return fn(...args);
}

function wrapResolvedRaw(raw: unknown): { readonly raw: unknown } {
  const box = Object.create(null) as { raw: unknown };
  box.raw = raw;
  return box;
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

function sanitizeResolvedValue(v: unknown): unknown {
  if ((typeof v === 'object' || typeof v === 'function') && v !== null) {
    try {
      Object.getPrototypeOf(v);
    } catch {
      return MALFORMED_ENVELOPE;
    }
    if (hasAccessorThenTrap(v)) {
      return MALFORMED_ENVELOPE;
    }
  }
  return v;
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
  | { readonly kind: 'malformed' };

function resolveThenHandler(value: unknown): ThenHandlerResult {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return { kind: 'none' };
  }
  try {
    let cur: object | null = value;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, 'then')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'then');
        if (!desc) return { kind: 'malformed' };
        if ('get' in desc || 'set' in desc) {
          if (typeof desc.get !== 'function') return { kind: 'malformed' };
          const candidate = desc.get.call(value);
          if (typeof candidate !== 'function') return { kind: 'malformed' };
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

async function awaitQueryResult(value: unknown): Promise<{ readonly raw: unknown }> {
  if (safeIsPromise(value)) {
    const resolved = await value;
    return wrapResolvedRaw(sanitizeResolvedValue(resolved));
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
    return wrapResolvedRaw(sanitizeResolvedValue(value));
  }
  return await new Promise<{ readonly raw: unknown }>((resolve, reject) => {
    let settled = false;
    const finish = (v: unknown) => {
      if (settled) return;
      settled = true;
      resolve(wrapResolvedRaw(sanitizeResolvedValue(v)));
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      thenRes.fn(v => {
        if (safeIsPromise(v)) {
          v.then(finish, fail);
          return;
        }
        finish(v);
      }, fail);
    } catch (err) {
      fail(err);
    }
  });
}

type HttpStatusClassification =
  | { readonly kind: 'omitted'; readonly status: undefined }
  | { readonly kind: 'ok_read'; readonly status: number }
  | { readonly kind: 'http_error'; readonly status: number; readonly described: string }
  | { readonly kind: 'invalid'; readonly status: undefined; readonly described: string };

function describeInvalidStatus(raw: unknown): string {
  if (Object.is(raw, -0)) return '-0';
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'string') {
    const cleaned = sanitizeText(raw, 64);
    return cleaned ? `string ${JSON.stringify(cleaned)}` : 'empty string';
  }
  if (raw === null) return 'null';
  return typeof raw;
}

function classifyHttpStatus(rawStatus: unknown): HttpStatusClassification {
  if (rawStatus === undefined) {
    return { kind: 'omitted', status: undefined };
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isInteger(rawStatus) ||
    Object.is(rawStatus, -0) ||
    rawStatus < 0 ||
    rawStatus > 599
  ) {
    return { kind: 'invalid', status: undefined, described: describeInvalidStatus(rawStatus) };
  }
  if (rawStatus === 0) {
    return { kind: 'http_error', status: 0, described: '0' };
  }
  if (rawStatus < 100) {
    return { kind: 'invalid', status: undefined, described: String(rawStatus) };
  }
  if (READ_ALLOWED_HTTP_STATUSES.has(rawStatus)) {
    return { kind: 'ok_read', status: rawStatus };
  }
  return { kind: 'http_error', status: rawStatus, described: String(rawStatus) };
}

function readNonPlainErrorMessage(rawError: unknown): string {
  if (typeof rawError === 'string') {
    return sanitizeText(rawError) || 'unknown error';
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
  if (
    typeof rawError !== 'object' ||
    rawError === null ||
    safeIsArray(rawError) ||
    safeIsDate(rawError) ||
    safeIsMap(rawError) ||
    safeIsSet(rawError)
  ) {
    return 'malformed non-plain error';
  }
  try {
    if (rawError instanceof Error) {
      return sanitizeText(rawError.message) || 'malformed non-plain error';
    }
  } catch {
    return 'malformed non-plain error';
  }
  return 'malformed non-plain error';
}

/**
 * Strictly validates a PostgREST read response envelope and returns its dense row array.
 * Fails closed (throws) on non-plain/revoked/own-`__proto__` envelopes, write-only or throwing
 * `status`/`error`/`data` accessors, invalid or non-read HTTP statuses, nested `error.status` or
 * non-null errors (including `error: false`, primitive errors, and contradictory `2xx + error`),
 * and missing, non-array, oversized, sparse, or unreadable `data`.
 * Keeps omitted `status` (`undefined`) valid on clean `{ data: rows, error: null }` responses.
 */
export function readSupabaseResponse(
  raw: unknown,
  table = 'query',
  maxPageSize = PAGE_SIZE
): unknown[] {
  const safeTable = sanitizeText(table, 128) || 'query';
  if (
    typeof maxPageSize !== 'number' ||
    !Number.isInteger(maxPageSize) ||
    Object.is(maxPageSize, -0) ||
    maxPageSize < 1 ||
    maxPageSize > PAGE_SIZE
  ) {
    throw new Error(`Failed to read ${safeTable}: invalid maxPageSize`);
  }
  if (!isPlainEnvelope(raw)) {
    throw new Error(
      `Failed to read ${safeTable}: PostgREST returned a malformed response envelope`
    );
  }

  const hasStatus = hasOwnStrict(raw, 'status');
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasStatus === OWN_PROP_THREW || hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    throw new Error(
      `Failed to read ${safeTable}: PostgREST returned an unreadable response envelope`
    );
  }

  const rawStatus = hasStatus ? readOwnPropStrict(raw, 'status') : undefined;
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    throw new Error(
      `Failed to read ${safeTable}: PostgREST response status is a write-only accessor`
    );
  }
  if (rawStatus === OWN_PROP_THREW) {
    throw new Error(`Failed to read ${safeTable}: PostgREST response status getter threw`);
  }

  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_WRITE_ONLY) {
    throw new Error(
      `Failed to read ${safeTable}: PostgREST response error is a write-only accessor`
    );
  }
  if (rawError === OWN_PROP_THREW) {
    throw new Error(`Failed to read ${safeTable}: PostgREST response error getter threw`);
  }

  const rawData = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (rawData === OWN_PROP_WRITE_ONLY) {
    throw new Error(
      `Failed to read ${safeTable}: PostgREST response data is a write-only accessor`
    );
  }
  if (rawData === OWN_PROP_THREW) {
    throw new Error(`Failed to read ${safeTable}: PostgREST response data getter threw`);
  }

  const topStatus = classifyHttpStatus(rawStatus);

  if (hasError && rawError !== null && rawError !== undefined) {
    if (!isPlainEnvelope(rawError)) {
      const msg = readNonPlainErrorMessage(rawError);
      if (topStatus.kind === 'ok_read') {
        throw new Error(
          `Failed to read ${safeTable}: PostgREST returned contradictory HTTP ${topStatus.status} with error: ${msg}`
        );
      }
      if (topStatus.kind === 'http_error' || topStatus.kind === 'invalid') {
        throw new Error(
          `Failed to read ${safeTable}: PostgREST returned HTTP status ${topStatus.described}: ${msg}`
        );
      }
      throw new Error(`Failed to read ${safeTable}: ${msg}`);
    }

    const errHasStatus = hasOwnStrict(rawError, 'status');
    const errHasStatusCode = hasOwnStrict(rawError, 'statusCode');
    const errHasCode = hasOwnStrict(rawError, 'code');
    const errHasMessage = hasOwnStrict(rawError, 'message');
    const errHasDetails = hasOwnStrict(rawError, 'details');
    if (
      errHasStatus === OWN_PROP_THREW ||
      errHasStatusCode === OWN_PROP_THREW ||
      errHasCode === OWN_PROP_THREW ||
      errHasMessage === OWN_PROP_THREW ||
      errHasDetails === OWN_PROP_THREW
    ) {
      throw new Error(`Failed to read ${safeTable}: PostgREST response error object is unreadable`);
    }

    const rawNestedStatus = errHasStatus ? readOwnPropStrict(rawError, 'status') : undefined;
    if (rawNestedStatus === OWN_PROP_WRITE_ONLY) {
      throw new Error(
        `Failed to read ${safeTable}: PostgREST error.status is a write-only accessor`
      );
    }
    if (rawNestedStatus === OWN_PROP_THREW) {
      throw new Error(`Failed to read ${safeTable}: PostgREST error.status getter threw`);
    }

    const rawNestedStatusCode = errHasStatusCode
      ? readOwnPropStrict(rawError, 'statusCode')
      : undefined;
    if (rawNestedStatusCode === OWN_PROP_WRITE_ONLY) {
      throw new Error(
        `Failed to read ${safeTable}: PostgREST error.statusCode is a write-only accessor`
      );
    }
    if (rawNestedStatusCode === OWN_PROP_THREW) {
      throw new Error(`Failed to read ${safeTable}: PostgREST error.statusCode getter threw`);
    }

    const rawCode = errHasCode ? readOwnPropStrict(rawError, 'code') : undefined;
    if (rawCode === OWN_PROP_WRITE_ONLY || rawCode === OWN_PROP_THREW) {
      throw new Error(`Failed to read ${safeTable}: PostgREST error.code accessor failed`);
    }

    const rawMessage = errHasMessage ? readOwnPropStrict(rawError, 'message') : undefined;
    if (rawMessage === OWN_PROP_WRITE_ONLY || rawMessage === OWN_PROP_THREW) {
      throw new Error(`Failed to read ${safeTable}: PostgREST error.message accessor failed`);
    }

    const rawDetails = errHasDetails ? readOwnPropStrict(rawError, 'details') : undefined;
    if (rawDetails === OWN_PROP_WRITE_ONLY || rawDetails === OWN_PROP_THREW) {
      throw new Error(`Failed to read ${safeTable}: PostgREST error.details accessor failed`);
    }

    const nestedStatus = classifyHttpStatus(rawNestedStatus);
    const nestedStatusCode = classifyHttpStatus(rawNestedStatusCode);
    const cleanMessage = sanitizeText(rawMessage);
    const cleanDetails = sanitizeText(rawDetails);
    const cleanCode = typeof rawCode === 'string' ? sanitizeText(rawCode, 64) : '';
    const baseMessage = cleanMessage || cleanDetails || cleanCode || 'unknown error';
    const nestedDesc =
      nestedStatus.kind !== 'omitted'
        ? nestedStatus.kind === 'ok_read'
          ? String(nestedStatus.status)
          : nestedStatus.described
        : nestedStatusCode.kind !== 'omitted'
          ? nestedStatusCode.kind === 'ok_read'
            ? String(nestedStatusCode.status)
            : nestedStatusCode.described
          : '';

    if (topStatus.kind === 'ok_read') {
      const nestedSuffix = nestedDesc ? ` (error.status ${nestedDesc})` : '';
      throw new Error(
        `Failed to read ${safeTable}: PostgREST returned contradictory HTTP ${topStatus.status}${nestedSuffix} with error: ${baseMessage}`
      );
    }
    if (topStatus.kind === 'http_error' || topStatus.kind === 'invalid') {
      throw new Error(
        `Failed to read ${safeTable}: PostgREST returned HTTP status ${topStatus.described}: ${baseMessage}`
      );
    }
    if (nestedDesc) {
      throw new Error(
        `Failed to read ${safeTable}: PostgREST error (HTTP ${nestedDesc}): ${baseMessage}`
      );
    }
    throw new Error(`Failed to read ${safeTable}: ${baseMessage}`);
  }

  if (hasError && rawError === undefined) {
    throw new Error(
      `Failed to read ${safeTable}: PostgREST returned an incomplete response envelope with undefined error`
    );
  }

  if (topStatus.kind === 'invalid') {
    throw new Error(
      `Failed to read ${safeTable}: PostgREST returned invalid HTTP status (${topStatus.described})`
    );
  }

  if (topStatus.kind === 'http_error') {
    throw new Error(
      `Failed to read ${safeTable}: PostgREST returned HTTP status ${topStatus.described}`
    );
  }

  if (!hasData && !hasError) {
    throw new Error(`Failed to read ${safeTable}: PostgREST returned an empty response envelope`);
  }

  if (!hasError) {
    throw new Error(
      `Failed to read ${safeTable}: PostgREST returned an incomplete response envelope missing error`
    );
  }

  if (!hasData) {
    throw new Error(`Failed to read ${safeTable}: PostgREST returned missing data`);
  }

  return denseArrayElements(rawData, maxPageSize, {
    strict: true,
    label: `Failed to read ${safeTable}: PostgREST`,
  });
}

/* -------------------------------------------------------------------------- */
/* Arguments                                                                   */
/* -------------------------------------------------------------------------- */

export interface HealthArgs {
  readonly perHost: number;
  readonly maxFailurePct: number;
  readonly maxBlankMasterPct: number;
  readonly masterSample: number;
  readonly masterPerHost: number;
  readonly minSample: number;
  readonly ignoreHosts: readonly string[];
  readonly perHostConcurrency: number;
  readonly hostConcurrency: number;
}

export const DEFAULT_ARGS: HealthArgs = Object.freeze({
  perHost: 20,
  maxFailurePct: 5,
  maxBlankMasterPct: 5,
  masterSample: 100,
  masterPerHost: 20,
  minSample: 3,
  ignoreHosts: Object.freeze([] as string[]),
  perHostConcurrency: 2,
  hostConcurrency: 4,
});

function parseIntegerFlag(flag: string, raw: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw))
    throw new Error(`${flag} must be a whole number, got ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flag} must be between ${min} and ${max}, got ${raw}`);
  }
  return n;
}

function parsePercentFlag(flag: string, raw: string): number {
  if (!/^\d+(\.\d+)?$/.test(raw))
    throw new Error(`${flag} must be a number, got ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100)
    throw new Error(`${flag} must be between 0 and 100, got ${raw}`);
  return n;
}

export function parseHealthArgs(argv: readonly string[]): HealthArgs {
  if (!Array.isArray(argv)) throw new Error('CLI arguments must be an array.');
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > 40) {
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
    if (typeof item !== 'string') throw new Error('CLI argument must be a string.');
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    args.push(item);
  }
  const seen = new Set<string>();
  const out: {
    -readonly [K in keyof HealthArgs]: HealthArgs[K];
  } = { ...DEFAULT_ARGS, ignoreHosts: [] };
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i]!;
    if (!flag.startsWith('--') || flag.includes('=')) {
      throw new Error(`Unknown argument ${JSON.stringify(flag)}`);
    }
    if (seen.has(flag)) throw new Error(`${flag} is repeated`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    switch (flag) {
      case '--per-host':
        out.perHost = parseIntegerFlag(flag, value, 1, 200);
        break;
      case '--max-failure-pct':
        out.maxFailurePct = parsePercentFlag(flag, value);
        break;
      case '--max-blank-master-pct':
        out.maxBlankMasterPct = parsePercentFlag(flag, value);
        break;
      case '--master-sample':
        out.masterSample = parseIntegerFlag(flag, value, 0, 500);
        break;
      case '--master-per-host':
        out.masterPerHost = parseIntegerFlag(flag, value, 0, 200);
        break;
      case '--min-sample':
        out.minSample = parseIntegerFlag(flag, value, 1, 200);
        break;
      case '--per-host-concurrency':
        out.perHostConcurrency = parseIntegerFlag(flag, value, 1, 8);
        break;
      case '--host-concurrency':
        out.hostConcurrency = parseIntegerFlag(flag, value, 1, 16);
        break;
      case '--ignore-hosts': {
        const hosts = value.split(',').map(h => h.trim().toLowerCase());
        if (hosts.length > 50 || hosts.some(h => !HOST_PATTERN.test(h) || h.length > 253)) {
          throw new Error('--ignore-hosts takes up to 50 host names');
        }
        out.ignoreHosts = [...new Set(hosts)];
        break;
      }
      default:
        throw new Error(`Unknown argument ${JSON.stringify(flag)}`);
    }
    seen.add(flag);
    i += 1;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Sampling                                                                    */
/* -------------------------------------------------------------------------- */

/** The lower-case host of an https URL, or null for anything else (relative paths, http, odd URLs). */
export function hostOf(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) return null;
  if (/[\p{Cc}\s]/u.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname === '') return null;
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** `n` items of a list at even steps (the first and the last included when n >= 2); all of it when n >= length. */
export function takeEvenly<T>(items: readonly T[], n: number): T[] {
  if (!Number.isInteger(n) || n <= 0) return [];
  if (items.length <= n) return [...items];
  if (n === 1) return [items[0]!];
  const out: T[] = [];
  for (let i = 0; i < n; i += 1) out.push(items[Math.round((i * (items.length - 1)) / (n - 1))]!);
  return out;
}

export interface UrlPool {
  /** Distinct https URLs per host. */
  readonly byHost: Map<string, Set<string>>;
  /** URLs that are not https (relative paths, http): shown, never probed. */
  readonly skipped: number;
}

export function buildPool(urls: Iterable<string>): UrlPool {
  const byHost = new Map<string, Set<string>>();
  let skipped = 0;
  for (const url of urls) {
    const host = hostOf(url);
    if (host === null) {
      skipped += 1;
      continue;
    }
    const set = byHost.get(host) ?? new Set<string>();
    set.add(url);
    byHost.set(host, set);
  }
  return { byHost, skipped };
}

/** The sample of every host: sorted distinct URLs, `perHost` of them at even steps. */
export function sampleHosts(pool: UrlPool, perHost: number): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const host of [...pool.byHost.keys()].sort()) {
    out.set(host, takeEvenly([...pool.byHost.get(host)!].sort(), perHost));
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Probing                                                                     */
/* -------------------------------------------------------------------------- */

export type Kind = 'ok' | 'dead' | 'other';

export interface Verdict {
  readonly kind: Kind;
  readonly reason: string;
}

const toKind = (d: ImageProbeDetail): Kind =>
  d.verdict === 'ok' ? 'ok' : d.verdict === 'dead' ? 'dead' : 'other';

/** Runs `fn` over `items` with at most `limit` in flight. */
async function pool<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

/** Most distinct failure reasons one host lists; a hostile content type cannot grow the report. */
export const MAX_STATUS_KEYS = 12;
const MAX_STATUS_KEY_LENGTH = 80;

/** Failure counts per reason, most frequent first, bounded in keys and key length. */
export function countStatuses(reasons: readonly string[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const reason of reasons) {
    const key =
      reason.length > MAX_STATUS_KEY_LENGTH ? reason.slice(0, MAX_STATUS_KEY_LENGTH) : reason;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const kept = new Map(sorted.slice(0, MAX_STATUS_KEYS));
  const rest = sorted.slice(MAX_STATUS_KEYS).reduce((sum, [, n]) => sum + n, 0);
  // A reason literally named "more" adds to the overflow count instead of being overwritten.
  if (rest > 0) kept.set('more', (kept.get('more') ?? 0) + rest);
  // fromEntries defines own properties, so a key such as "__proto__" stays plain data.
  return Object.fromEntries(kept);
}

/** ` http 403 x18, timeout x2`, or an empty string when nothing failed. */
export function formatStatuses(statuses: Readonly<Record<string, number>>): string {
  const parts = Object.entries(statuses).map(([reason, n]) => `${reason} x${n}`);
  return parts.length === 0 ? '' : ` ${parts.join(', ')}`;
}

export interface HostReport {
  readonly host: string;
  /** Distinct URLs stored for the host. */
  readonly stored: number;
  readonly sampled: number;
  readonly ok: number;
  readonly dead: number;
  readonly other: number;
  /**
   * How many failing probes gave each reason (`http 403`, `timeout`, `request failed (ECONNRESET)`),
   * most frequent first; reasons beyond `MAX_STATUS_KEYS` are counted under `more` (DOS/Rate#3599).
   */
  readonly statuses: Readonly<Record<string, number>>;
  /** (dead + other) / sampled, in percent. */
  readonly failurePct: number;
  /** A few failing URLs with the reason, for the alert. */
  readonly examples: readonly string[];
}

export interface MasterReport {
  /** Published masters picked for the check. */
  readonly sampled: number;
  /** Of those, the ones proven one way or the other (working or blank). */
  readonly checked: number;
  /** Every picture proven dead, or no https picture at all. */
  readonly blank: number;
  /** Not proven either way (403, 429, 5xx, timeout, ignored host, host budget spent). */
  readonly unknown: number;
  /** blank / checked, in percent. */
  readonly blankPct: number;
  readonly examples: readonly string[];
}

export interface HealthReport {
  readonly hosts: HostReport[];
  readonly masters: MasterReport;
  readonly skippedUrls: number;
  readonly probed: number;
}

/** At most `limit` jobs at once; a finished job hands its slot straight to the next waiter. */
class Lane {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active += 1;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

/** Probes each URL once (in-flight probes are shared), counts requests per host, one lane per host. */
class VerdictCache {
  private readonly map = new Map<string, Promise<Verdict>>();
  private readonly requests = new Map<string, number>();
  private readonly lanes = new Map<string, Lane>();
  probed = 0;
  constructor(
    private readonly probe: ImageProbe,
    private readonly perHostConcurrency: number
  ) {}

  private async run(url: string): Promise<Verdict> {
    try {
      const answer = await this.probe(url);
      const d: ImageProbeDetail = typeof answer === 'string' ? { verdict: answer } : answer;
      return { kind: toKind(d), reason: d.reason ?? d.verdict };
    } catch {
      return { kind: 'other', reason: 'probe threw' };
    }
  }

  /** The verdict of a URL, or null when its host has already had `budget` requests and this is a new URL. */
  async getWithin(url: string, budget: number): Promise<Verdict | null> {
    const known = this.map.get(url);
    if (known) return known;
    const host = hostOf(url) ?? '';
    const spent = this.requests.get(host) ?? 0;
    if (spent >= budget) return null;
    this.requests.set(host, spent + 1);
    this.probed += 1;
    let lane = this.lanes.get(host);
    if (!lane) {
      lane = new Lane(this.perHostConcurrency);
      this.lanes.set(host, lane);
    }
    const pending = lane.run(() => this.run(url));
    this.map.set(url, pending);
    return pending;
  }

  async get(url: string): Promise<Verdict> {
    return (await this.getWithin(url, Infinity))!;
  }
}

export interface PictureSource {
  /** Every stored image URL (published masters, Items, listings). */
  readonly urls: readonly string[];
  /** The published product masters: slug and their pictures, thumbnail first. */
  readonly masters: ReadonlyArray<{ readonly slug: string; readonly pictures: readonly string[] }>;
}

const pct = (part: number, whole: number): number =>
  whole === 0 ? 0 : Math.round((part / whole) * 10_000) / 100;

export async function buildReport(
  source: PictureSource,
  args: HealthArgs,
  probe: ImageProbe
): Promise<HealthReport> {
  const cache = new VerdictCache(probe, args.perHostConcurrency);
  const urlPool = buildPool(source.urls);
  const samples = sampleHosts(urlPool, args.perHost);
  const hosts: HostReport[] = [];
  await pool([...samples.keys()], args.hostConcurrency, async host => {
    const urls = samples.get(host)!;
    let ok = 0;
    let dead = 0;
    let other = 0;
    const failing: { url: string; reason: string }[] = [];
    await pool(urls, args.perHostConcurrency, async url => {
      const v = await cache.get(url);
      if (v.kind === 'ok') ok += 1;
      else {
        if (v.kind === 'dead') dead += 1;
        else other += 1;
        failing.push({ url, reason: v.reason });
      }
    });
    failing.sort((a, b) => a.url.localeCompare(b.url));
    hosts.push({
      host,
      stored: urlPool.byHost.get(host)!.size,
      sampled: urls.length,
      ok,
      dead,
      other,
      statuses: countStatuses(failing.map(f => f.reason)),
      failurePct: pct(dead + other, urls.length),
      examples: failing
        .slice(0, EXAMPLES_PER_HOST)
        .map(e => `${e.url.slice(0, 300)} (${e.reason})`),
    });
  });
  hosts.sort((a, b) => a.host.localeCompare(b.host));

  const sampledMasters = takeEvenly(
    [...source.masters].sort((a, b) => a.slug.localeCompare(b.slug)),
    args.masterSample
  );
  let blank = 0;
  let unknown = 0;
  let checked = 0;
  const blankSlugs: string[] = [];
  const ignored = new Set(args.ignoreHosts);
  const masterBudget = args.perHost + args.masterPerHost;
  await pool(sampledMasters, args.hostConcurrency, async m => {
    const pictures = [...new Set(m.pictures.filter(u => hostOf(u) !== null))].slice(
      0,
      MASTER_PICTURES_PROBED
    );
    let working = false;
    let proven = true;
    for (const url of pictures) {
      const v = await cache.getWithin(url, masterBudget);
      if (v?.kind === 'ok') {
        working = true;
        break;
      }
      // Only a dead answer from a host that is not ignored proves a picture broken.
      if (v?.kind !== 'dead' || ignored.has(hostOf(url) ?? '')) proven = false;
    }
    if (working) checked += 1;
    else if (proven) {
      checked += 1;
      blank += 1;
      blankSlugs.push(m.slug);
    } else unknown += 1;
  });
  blankSlugs.sort();
  return {
    hosts,
    masters: {
      sampled: sampledMasters.length,
      checked,
      blank,
      unknown,
      blankPct: pct(blank, checked),
      examples: blankSlugs.slice(0, 10),
    },
    skippedUrls: urlPool.skipped,
    probed: cache.probed,
  };
}

/** The exit code of a report: 2 when a host that counts, or the master share, is above its threshold. */
export function evaluate(
  report: HealthReport,
  args: HealthArgs
): { code: number; reasons: string[] } {
  const reasons: string[] = [];
  if (report.hosts.length === 0 && report.masters.sampled === 0) {
    return {
      code: EXIT_ERROR,
      reasons: [
        'no stored image URLs were read (wrong key, empty scope or RLS?), nothing was checked',
      ],
    };
  }
  const ignored = new Set(args.ignoreHosts);
  for (const h of report.hosts) {
    if (ignored.has(h.host) || h.sampled < args.minSample) continue;
    if (h.failurePct > args.maxFailurePct) {
      reasons.push(
        `${h.host}: ${h.failurePct}% of ${h.sampled} sampled URLs fail (${h.dead} dead, ${h.other} other), limit ${args.maxFailurePct}%`
      );
    }
  }
  if (report.masters.checked > 0 && report.masters.blankPct > args.maxBlankMasterPct) {
    reasons.push(
      `${report.masters.blankPct}% of ${report.masters.checked} checked published masters have no working picture, limit ${args.maxBlankMasterPct}%`
    );
  }
  return { code: reasons.length > 0 ? EXIT_UNHEALTHY : EXIT_OK, reasons };
}

/* -------------------------------------------------------------------------- */
/* Reading                                                                     */
/* -------------------------------------------------------------------------- */

export interface ReadAllOptions {
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly maxRows?: number;
}

function resolveReadAllOptions(options: ReadAllOptions | undefined): {
  readonly pageSize: number;
  readonly maxPages: number;
  readonly maxRows: number;
} {
  if (options === undefined) {
    return { pageSize: PAGE_SIZE, maxPages: MAX_PAGES, maxRows: MAX_ROWS };
  }
  if (!isPlainEnvelope(options)) {
    throw new Error('readAll options must be a plain object');
  }
  const parseBound = (key: string, fallback: number, ceiling: number): number => {
    const raw = readOwnPropStrict(options, key);
    if (raw === OWN_PROP_THREW || raw === OWN_PROP_WRITE_ONLY) {
      throw new Error(`Invalid readAll option: ${key}`);
    }
    if (raw === undefined) return fallback;
    if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      Object.is(raw, -0) ||
      raw < 1 ||
      raw > ceiling
    ) {
      throw new Error(`Invalid readAll option: ${key}`);
    }
    return raw;
  };
  return {
    pageSize: parseBound('pageSize', PAGE_SIZE, PAGE_SIZE),
    maxPages: parseBound('maxPages', MAX_PAGES, MAX_PAGES),
    maxRows: parseBound('maxRows', MAX_ROWS, MAX_ROWS),
  };
}

function validateAndMaterializeRow(
  rawRow: unknown,
  table: string,
  index: number
): Record<string, unknown> {
  if (!isPlainEnvelope(rawRow)) {
    throw new Error(`Failed to read ${table}: PostgREST returned non-plain row at index ${index}`);
  }
  let ownKeys: Array<string | symbol>;
  try {
    ownKeys = Reflect.ownKeys(rawRow);
  } catch {
    throw new Error(`Failed to read ${table}: PostgREST returned unreadable row at index ${index}`);
  }
  const materialized: Record<string, unknown> = {};
  for (let k = 0; k < ownKeys.length; k += 1) {
    const key = ownKeys[k]!;
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(rawRow, key);
    } catch {
      throw new Error(
        `Failed to read ${table}: PostgREST returned unreadable row property at index ${index}`
      );
    }
    if (!desc) {
      throw new Error(
        `Failed to read ${table}: PostgREST returned unreadable row property at index ${index}`
      );
    }
    let value: unknown;
    if ('get' in desc || 'set' in desc) {
      if (typeof desc.get !== 'function') {
        throw new Error(
          `Failed to read ${table}: PostgREST returned write-only row property "${String(key)}" at index ${index}`
        );
      }
      try {
        value = desc.get.call(rawRow);
      } catch {
        throw new Error(
          `Failed to read ${table}: PostgREST returned throwing row getter "${String(key)}" at index ${index}`
        );
      }
    } else {
      value = desc.value;
    }
    if (typeof key === 'string' && !isUnsafeObjectKey(key)) {
      if (key === 'images' && value !== null && value !== undefined) {
        let isImagesArray: boolean;
        try {
          isImagesArray = Array.isArray(value);
        } catch {
          throw new Error(
            `Failed to read ${table}: PostgREST returned unreadable images array at index ${index}`
          );
        }
        if (isImagesArray) {
          value = denseArrayElements(value, MAX_ARRAY_ITEMS, {
            strict: false,
            label: `Failed to read ${table}: row images at index ${index}`,
          });
        }
      }
      defineOwnDataProp(materialized, key, value, Boolean(desc.enumerable));
    }
  }
  const id = readOwnPropStrict(materialized, 'id');
  if (
    typeof id !== 'string' ||
    id.trim().length === 0 ||
    /\p{Cc}/u.test(id) ||
    !isWellFormedUtf16(id)
  ) {
    throw new Error(`Failed to read ${table}: row at index ${index} has missing or invalid id`);
  }
  return materialized;
}

export async function readAll(
  supabase: unknown,
  table: 'master_products' | 'items' | 'products',
  columns: string,
  filters: ReadonlyArray<readonly [string, string]>,
  options?: ReadAllOptions
): Promise<Record<string, unknown>[]> {
  const { pageSize, maxPages, maxRows } = resolveReadAllOptions(options);
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < maxPages; page += 1) {
    const from = page * pageSize;
    let q: unknown = callClientMethod(callClientMethod(supabase, 'from', table), 'select', columns);
    for (const [c, v] of filters) q = callClientMethod(q, 'eq', c, v);
    q = callClientMethod(q, 'order', 'id');
    q = callClientMethod(q, 'range', from, from + pageSize - 1);
    const { raw } = await awaitQueryResult(q);
    const rows = readSupabaseResponse(raw, table, pageSize);
    let newlySeenOnPage = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const row = validateAndMaterializeRow(rows[i], table, i);
      const id = row['id'] as string;
      if (seen.has(id)) continue;
      seen.add(id);
      newlySeenOnPage += 1;
      appendArrayElement(out, row);
      if (out.length > maxRows) {
        throw new Error(`${table} has more than ${maxRows} rows`);
      }
    }
    if (rows.length === pageSize && newlySeenOnPage === 0) {
      throw new Error(
        `Failed to read ${table}: pagination stalled at offset ${from} (full page yielded 0 new unique ids)`
      );
    }
    if (rows.length < pageSize) return out;
  }
  throw new Error(`Failed to read ${table}: exceeded maximum page limit (${maxPages})`);
}

function picturesOf(row: unknown, withThumbnail: boolean): string[] {
  const urls: string[] = [];
  if (withThumbnail) {
    const thumb = readOwnPropStrict(row, 'thumbnail');
    if (thumb === OWN_PROP_WRITE_ONLY) {
      throw new Error('Row thumbnail property is a write-only accessor');
    }
    if (thumb === OWN_PROP_THREW) {
      throw new Error('Row thumbnail getter threw');
    }
    if (typeof thumb === 'string' && thumb.length > 0) urls.push(thumb);
  }
  const rawImages = readOwnPropStrict(row, 'images');
  if (rawImages === OWN_PROP_WRITE_ONLY) {
    throw new Error('Row images property is a write-only accessor');
  }
  if (rawImages === OWN_PROP_THREW) {
    throw new Error('Row images getter threw');
  }
  if (rawImages !== undefined && rawImages !== null) {
    for (const u of denseArrayElements(rawImages, MAX_ARRAY_ITEMS, {
      strict: false,
      label: 'Row images',
    })) {
      if (typeof u === 'string' && u.length > 0) urls.push(u);
    }
  }
  return urls;
}

/** Reads the stored pictures. Selects only. */
export async function readPictureSource(supabase: RateSupabaseClient): Promise<PictureSource> {
  const masterRows = await readAll(supabase, 'master_products', 'id, slug, thumbnail, images', [
    ['status', 'published'],
    ['entity_type', 'product'],
  ]);
  const itemRows = await readAll(supabase, 'items', 'id, thumbnail, images', []);
  const listingRows = await readAll(supabase, 'products', 'id, images', []);
  const urls: string[] = [];
  const masters: Array<{ slug: string; pictures: string[] }> = [];
  for (const m of masterRows) {
    const pictures = picturesOf(m, true);
    urls.push(...pictures);
    masters.push({ slug: readOwnString(m, 'slug') ?? readOwnString(m, 'id') ?? '?', pictures });
  }
  for (const i of itemRows) urls.push(...picturesOf(i, true));
  for (const p of listingRows) urls.push(...picturesOf(p, false));
  return { urls, masters };
}

/* -------------------------------------------------------------------------- */
/* Run                                                                         */
/* -------------------------------------------------------------------------- */

export interface HealthResult {
  readonly report: HealthReport;
  readonly code: number;
  readonly reasons: string[];
}

export async function imageHealthReportWith(
  supabase: RateSupabaseClient,
  args: HealthArgs = DEFAULT_ARGS,
  probe: ImageProbe = url => probeImageUrlDetailed(url)
): Promise<HealthResult> {
  if (typeof probe !== 'function')
    throw new Error('imageHealthReportWith requires a probe function');
  const source = await readPictureSource(supabase);
  const report = await buildReport(source, args, probe);
  const { code, reasons } = evaluate(report, args);
  for (const h of report.hosts) {
    const line = `${h.host}: sampled ${h.sampled} of ${h.stored}, ok ${h.ok}, dead ${h.dead}, other ${h.other}, failing ${h.failurePct}%`;
    const failing = h.failurePct > args.maxFailurePct && h.sampled >= args.minSample;
    if (failing && !args.ignoreHosts.includes(h.host)) logger.warn('image.health.host', line);
    else logger.info('image.health.host', line);
    // A line of its own: the host line and the alert keep their exact shape for the parsers in
    // Rate Services, which anchor on the end of those lines (DOS/Rate#3599).
    const counts = formatStatuses(h.statuses);
    if (counts !== '') logger.info('image.health.statuses', `${h.host}:${counts}`);
    for (const e of h.examples) {
      logger.info('image.health.example', `${h.host}: ${e}`);
    }
  }
  logger.info(
    'image.health.masters',
    `${report.masters.blank} of ${report.masters.checked} checked published masters have no working picture (${report.masters.blankPct}%), ${report.masters.unknown} unknown, ${report.masters.sampled} sampled${report.masters.examples.length > 0 ? `: ${report.masters.examples.join(', ')}` : ''}`
  );
  for (const r of reasons) logger.warn('image.health.alert', r);
  logger.info(
    'image.health.summary',
    `${code === EXIT_OK ? 'healthy' : code === EXIT_ERROR ? 'NOTHING CHECKED' : 'UNHEALTHY'}: ${report.hosts.length} host(s), ${report.probed} URL(s) probed, ${reasons.length} alert(s)`,
    {
      code,
      reasons,
      thresholds: { maxFailurePct: args.maxFailurePct, maxBlankMasterPct: args.maxBlankMasterPct },
      report,
    }
  );
  return { report, code, reasons };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

export interface ImageHealthSupabaseEnvConfig {
  readonly url: string;
  readonly host: string;
  readonly key: string;
}

export interface CreateRateSupabaseClientDeps {
  readonly createSupabaseClient?: (
    url: string,
    key: string,
    options: {
      auth: {
        persistSession: false;
        autoRefreshToken: false;
        detectSessionInUrl: false;
      };
    }
  ) => unknown;
}

function readStrictEnvVar(env: Record<string, unknown>, key: string): string | undefined {
  const present = hasOwnStrict(env, key);
  if (present === OWN_PROP_THREW) {
    throw new Error(`Environment variable ${key} could not be inspected.`);
  }
  if (!present) {
    return undefined;
  }
  const value = readOwnPropStrict(env, key);
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`Environment variable ${key} is a write-only accessor.`);
  }
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable ${key} getter threw.`);
  }
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`Environment variable ${key} must be a string.`);
  }
  return value;
}

function validateRawSupabaseUrl(
  rawUrl: string | undefined,
  envName: string
): { url: string; host: string } {
  if (rawUrl === undefined || rawUrl === '') {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  if (rawUrl.length > MAX_SUPABASE_URL_LENGTH) {
    throw new Error(`${envName} exceeds maximum length (${MAX_SUPABASE_URL_LENGTH}).`);
  }
  if (/\p{Cc}/u.test(rawUrl)) {
    throw new Error(`${envName} contains control characters.`);
  }
  if (!isWellFormedUtf16(rawUrl)) {
    throw new Error(`${envName} contains a lone surrogate.`);
  }
  if (/\s/.test(rawUrl)) {
    throw new Error(`${envName} must not contain whitespace.`);
  }
  return resolveBackfillSupabaseTarget(rawUrl);
}

function validateSupabaseKey(rawKey: string | undefined, envName: string): string {
  if (rawKey === undefined || rawKey === '') {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  if (rawKey.length > MAX_SUPABASE_KEY_LENGTH) {
    throw new Error(`${envName} exceeds maximum length (${MAX_SUPABASE_KEY_LENGTH}).`);
  }
  if (/\p{Cc}/u.test(rawKey)) {
    throw new Error(`${envName} contains control characters.`);
  }
  if (!isWellFormedUtf16(rawKey)) {
    throw new Error(`${envName} contains a lone surrogate.`);
  }
  if (/\s/.test(rawKey)) {
    throw new Error(`${envName} must not contain whitespace.`);
  }
  if (!PRINTABLE_ASCII_RE.test(rawKey)) {
    throw new Error(`${envName} must contain only printable ASCII characters.`);
  }
  return rawKey;
}

/**
 * Validates and resolves the Supabase target URL and API key from an injectable env record.
 * Preserves URL fallback (`SUPABASE_URL || NEXT_PUBLIC_SUPABASE_URL`) and key fallback
 * (`SUPABASE_SECRET_KEY || SUPABASE_KEY || SUPABASE_PUBLISHABLE_KEY`), delegates URL validation
 * to `resolveBackfillSupabaseTarget`, and rejects non-plain/revoked/own-`__proto__` env objects,
 * write-only/throwing accessors, whitespace, control characters, lone surrogates, and oversized values.
 */
export function resolveImageHealthSupabaseEnv(
  env: Record<string, string | undefined> = process.env
): ImageHealthSupabaseEnvConfig {
  if (!isProcessEnvOrPlainRecord(env)) {
    throw new Error('Environment record must be a plain object.');
  }
  const primaryUrl = readStrictEnvVar(env, 'SUPABASE_URL');
  const urlEnvName =
    primaryUrl !== undefined && primaryUrl !== '' ? 'SUPABASE_URL' : 'NEXT_PUBLIC_SUPABASE_URL';
  const rawUrl =
    primaryUrl !== undefined && primaryUrl !== ''
      ? primaryUrl
      : readStrictEnvVar(env, 'NEXT_PUBLIC_SUPABASE_URL');

  const primaryKey = readStrictEnvVar(env, 'SUPABASE_SECRET_KEY');
  let keyEnvName = 'SUPABASE_SECRET_KEY';
  let rawKey: string | undefined = primaryKey;
  if (rawKey === undefined || rawKey === '') {
    keyEnvName = 'SUPABASE_KEY';
    rawKey = readStrictEnvVar(env, 'SUPABASE_KEY');
  }
  if (rawKey === undefined || rawKey === '') {
    keyEnvName = 'SUPABASE_PUBLISHABLE_KEY';
    rawKey = readStrictEnvVar(env, 'SUPABASE_PUBLISHABLE_KEY');
  }

  const { url, host } = validateRawSupabaseUrl(rawUrl, urlEnvName);
  const key = validateSupabaseKey(rawKey, keyEnvName);
  return { url, host, key };
}

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  deps?: CreateRateSupabaseClientDeps
): Promise<RateSupabaseClient> {
  const { url, host, key } = resolveImageHealthSupabaseEnv(env);
  let factory: CreateRateSupabaseClientDeps['createSupabaseClient'];
  if (deps !== undefined) {
    if (!isPlainEnvelope(deps)) {
      throw new Error('Client deps must be a plain object.');
    }
    factory = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientDeps['createSupabaseClient']>
    >(deps as Record<string, unknown>, 'createSupabaseClient', 'deps.createSupabaseClient');
  }
  logger.info('image.health.target', `Database host: ${host}`);
  const createClient = factory ?? (await import('@supabase/supabase-js')).createClient;
  const client = createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  if (typeof client !== 'object' || client === null || safeIsArray(client)) {
    throw new Error('Supabase client factory returned an invalid client.');
  }
  const schemaFn = resolveMethod(client, 'schema');
  if (!schemaFn) {
    throw new Error('scopeSupabaseToRate requires a valid SupabaseClient with a .schema() method');
  }
  return scopeSupabaseToRate(client as Parameters<typeof scopeSupabaseToRate>[0]);
}

const entryArg =
  typeof process !== 'undefined' &&
  safeIsArray(process.argv) &&
  hasOwnStrict(process.argv, '1') === true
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
    const args = parseHealthArgs(rawArgv.slice(2));
    const { code } = await imageHealthReportWith(
      await createRateSupabaseClientFromEnv(process.env),
      args
    );
    process.exit(code);
  })().catch((err: unknown) => {
    logger.error(
      'image.health.fatal',
      `Image health report failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(EXIT_ERROR);
  });
}
