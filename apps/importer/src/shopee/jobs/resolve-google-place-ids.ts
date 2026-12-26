/**
 * Resolve each published place's Google place id, once (DOS/Rate#3575).
 *
 * The place page shows a temporary Google Places photo for a place with no photo of its own, live and
 * never stored. The only Google data Rate may keep is the place id, in
 * `rate.place_details.google_place_id` (the column is added by a DOS-Me migration; this job stops with a
 * clear message until it exists). The id comes from a Text Search (New) by the place's name and address,
 * biased to the place's coordinates, and is accepted only when the result is within `MAX_DISTANCE_M`
 * (250 m) of the place AND its name matches. An ambiguous result or one with no match is listed, never
 * guessed. Only the id is written: no name, address, location, photo or rating from Google.
 *
 * Cost: the field mask asks for `places.id,places.displayName,places.location`, which is the Text Search
 * Pro tier, not the IDs Only SKU (the name and the location are what make the 250 m and name check
 * possible; JOY and the PO kept Pro on 2026-12-11). One call per place: 1,679 places on Production on
 * 2026-12-11 (published, with coordinates, no id yet), inside Google's free 5,000 calls a month for that
 * tier and in any case under the Maps startup credit of the `rate-places` project.
 *
 * Credentials: Google's key in GOOGLE_PLACES_SERVER_KEY. The database is reached either with
 * SUPABASE_SECRET_KEY (a local run) or, as in DOS/Rate-Services Actions, with SUPABASE_PUBLISHABLE_KEY plus
 * the rate_worker sign-in (RATE_WORKER_EMAIL and RATE_WORKER_PASSWORD): that role reads the places and the job
 * only ever writes `place_details`, and it refuses to run as any other role.
 *
 * Usage (from apps/importer, with the target database's env and GOOGLE_PLACES_SERVER_KEY loaded):
 *   pnpm exec tsx src/shopee/jobs/resolve-google-place-ids.ts                       (dry run: counts, samples, the lists)
 *   pnpm exec tsx src/shopee/jobs/resolve-google-place-ids.ts --only <model_key,...>  (pin the places)
 *   pnpm exec tsx src/shopee/jobs/resolve-google-place-ids.ts --apply --expect <n>    (n = places to write)
 *       [--max-calls <n>]
 *
 * Every run searches Google again, so an apply can differ from the dry run: `--expect` must match the
 * plan it just made and the job stops before the first write when it does not. A write only touches a
 * row whose `google_place_id` is still empty. `--max-calls` (default 2000) caps the number of place
 * searches per run (each search is paced <= 500 QPM with up to 2 bounded HTTP 429 backoff retries);
 * a Google key/permission refusal or persistent 429 stops it at once. Unknown, repeated or
 * `--flag=value` arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import {
  isAbortError,
  readBoundedJsonValue,
  readBoundedResponseText,
  releaseBoundedResponseBody,
} from '../http-bounded-body.js';
import type { RateSupabaseClient } from '../types.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { scopeSupabaseToRate } from '../types.js';
import { createRateSupabaseClientFromEnv } from './rekey-previous-slugs.js';

const logger = createImporterLogger('ResolveGooglePlaceIdsJob');

export const MAX_DISTANCE_M = 250;
const PAGE_SIZE = 1000;
/** Hard upper bound on offset pages per query chunk to prevent runaway overlapping pagination. */
export const MAX_RESOLVE_PAGES = 100;
const DB_IN_CHUNK_SIZE = 100;
const MAX_CLI_ARG_LENGTH = 4096;
const MAX_ID_LENGTH = 128;
const MAX_MODEL_KEY_LENGTH = 256;
const MAX_NAME_LENGTH = 1000;
const MAX_ADDRESS_LENGTH = 4096;
const MAX_SAMPLES = 10;
const DEFAULT_MAX_CALLS = 2000;
/** Minimum spacing between Google Text Search calls across concurrent workers (<= 500 QPM, under Google's 600 QPM burst cap; DOS/Rate#4531). */
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 120;
/** Bounded exponential backoff waits (ms) before retrying HTTP 429 responses; stops early if exhausted (DOS/Rate#4531). */
export const DEFAULT_RETRY_429_DELAYS_MS: readonly number[] = [2000, 5000];
export const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,255}$/;
const SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
const SEARCH_TIMEOUT_MS = 10_000;
export const MAX_GOOGLE_TEXT_SEARCH_BYTES = 512 * 1024;
export const MAX_GOOGLE_ERROR_BODY_BYTES = 64 * 1024;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const objectHasOwn = Object.hasOwn;

/* ------------------------------------------------------------------------------------------ */
/* Envelope & Row Validation Guards                                                           */
/* ------------------------------------------------------------------------------------------ */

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
    if (objectHasOwn(value, '__proto__')) return false;
    const keys = Object.getOwnPropertyNames(value);
    return !keys.includes('__proto__');
  } catch {
    return false;
  }
}

function isPlainArray(value: unknown): value is unknown[] {
  if (!safeIsArray(value)) return false;
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    return !objectHasOwn(value, '__proto__');
  } catch {
    return false;
  }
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

function isSafeStringValue(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim().length > 0 &&
    !/\p{Cc}/u.test(value)
  );
}

function readOwnSafeString(obj: unknown, key: string, maxLength: number): string | null {
  const value = ownProp(obj, key);
  return isSafeStringValue(value, maxLength) ? value : null;
}

function isValidCoordinatePair(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    Number.isFinite(lat) &&
    lat >= -90 &&
    lat <= 90 &&
    typeof lng === 'number' &&
    Number.isFinite(lng) &&
    lng >= -180 &&
    lng <= 180
  );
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

function resolveMethod(obj: unknown, name: string): ((...a: unknown[]) => unknown) | null {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(name)) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (objectHasOwn(cur, name)) {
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
  const thenFn = resolveMethod(value, 'then');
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

function safeThrownErrorMessage(err: unknown): string {
  try {
    if (err instanceof Error) {
      return sanitizeErrorText(err.message) || 'unknown error';
    }
    if (typeof err === 'string') {
      return sanitizeErrorText(err) || 'unknown error';
    }
    return sanitizeErrorText(String(err)) || 'unknown error';
  } catch {
    return 'unknown error';
  }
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

type SupabaseParsedResponse =
  | { readonly rows: Record<string, unknown>[]; readonly errorMessage: null }
  | {
      readonly rows: null;
      readonly errorMessage: string;
      readonly isMissingPlaceIdColumn?: boolean;
    };

function readSupabaseResponse(
  raw: unknown,
  options: { readonly maxRows: number }
): SupabaseParsedResponse {
  if (!isPlainRecord(raw)) {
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
    const hasStatus = hasOwnStrict(raw, 'status');
    const rawStatus =
      hasStatus === OWN_PROP_THREW
        ? OWN_PROP_THREW
        : hasStatus
          ? readOwnPropStrict(raw, 'status')
          : undefined;
    if (rawStatus === OWN_PROP_THREW) {
      return {
        rows: null,
        errorMessage: 'PostgREST response status getter threw',
      };
    }
    const isNonOutageStatus = rawStatus === undefined || rawStatus === 400;
    const isMissingPlaceIdColumn =
      rawError !== OWN_PROP_THREW &&
      isNonOutageStatus &&
      /google_place_id/.test(errorMessage) &&
      /exist|column/i.test(errorMessage);
    return { rows: null, errorMessage, isMissingPlaceIdColumn };
  }

  const statusResult = validatePostgrestStatus(raw);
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

  if (!hasData || rawData === undefined) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned a response without data',
    };
  }

  if (!isPlainArray(rawData)) {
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
  if (rawLength > options.maxRows) {
    return {
      rows: null,
      errorMessage: `PostgREST returned array data exceeding maximum length (${options.maxRows})`,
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

function readHttpResponseStatus(response: unknown): number | null {
  if (typeof response !== 'object' || response === null || safeIsArray(response)) {
    return null;
  }
  let rawStatus: unknown;
  try {
    rawStatus = (response as { status?: unknown }).status;
  } catch {
    return null;
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isInteger(rawStatus) ||
    Object.is(rawStatus, -0) ||
    rawStatus < 100 ||
    rawStatus > 599
  ) {
    return null;
  }
  return rawStatus;
}

function isValidOkFlag(response: unknown): boolean {
  if (typeof response !== 'object' || response === null || safeIsArray(response)) {
    return false;
  }
  try {
    if (!('ok' in response)) return true;
    const rawOk = (response as { ok?: unknown }).ok;
    return rawOk === undefined || rawOk === true;
  } catch {
    return false;
  }
}

function extractMasterProductRecord(
  rawMasterProducts: unknown,
  rowIndex: number,
  masterId: string
): Record<string, unknown> {
  if (isPlainRecord(rawMasterProducts)) {
    const snapped = snapshotPlainRow(rawMasterProducts);
    if (snapped === null) {
      throw new Error(
        `place read failed: PostgREST returned unreadable master_products at index ${rowIndex} for master_id ${masterId}`
      );
    }
    return snapped;
  }
  if (isPlainArray(rawMasterProducts)) {
    let rawLength: unknown;
    try {
      rawLength = rawMasterProducts.length;
    } catch {
      throw new Error(
        `place read failed: PostgREST returned unreadable master_products array at index ${rowIndex} for master_id ${masterId}`
      );
    }
    if (
      typeof rawLength !== 'number' ||
      !Number.isSafeInteger(rawLength) ||
      Object.is(rawLength, -0) ||
      rawLength !== 1
    ) {
      throw new Error(
        `place read failed: PostgREST returned malformed master_products array at index ${rowIndex} for master_id ${masterId}`
      );
    }
    const hasZero = hasOwnStrict(rawMasterProducts, '0');
    if (hasZero === OWN_PROP_THREW || !hasZero) {
      throw new Error(
        `place read failed: PostgREST returned sparse or unreadable master_products array at index ${rowIndex} for master_id ${masterId}`
      );
    }
    let elem: unknown;
    try {
      elem = rawMasterProducts[0];
    } catch {
      throw new Error(
        `place read failed: PostgREST returned unreadable master_products element at index ${rowIndex} for master_id ${masterId}`
      );
    }
    if (!isPlainRecord(elem)) {
      throw new Error(
        `place read failed: PostgREST returned malformed master_products element at index ${rowIndex} for master_id ${masterId}`
      );
    }
    const snapped = snapshotPlainRow(elem);
    if (snapped === null) {
      throw new Error(
        `place read failed: PostgREST returned unreadable master_products element at index ${rowIndex} for master_id ${masterId}`
      );
    }
    return snapped;
  }
  throw new Error(
    `place read failed: PostgREST returned missing or malformed master_products at index ${rowIndex} for master_id ${masterId}`
  );
}

function parseUnresolvedPlaceRow(raw: Record<string, unknown>, rowIndex: number): PlaceRow {
  const masterId = readOwnSafeString(raw, 'master_id', MAX_ID_LENGTH);
  if (masterId === null) {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} (missing or invalid master_id)`
    );
  }
  const rawGooglePlaceId = ownProp(raw, 'google_place_id');
  if (rawGooglePlaceId !== undefined && rawGooglePlaceId !== null) {
    throw new Error(
      `place read failed: PostgREST returned unexpected non-null google_place_id at index ${rowIndex} for master_id ${masterId}`
    );
  }
  const rawLat = ownProp(raw, 'geo_lat');
  const rawLng = ownProp(raw, 'geo_lng');
  if (!isValidCoordinatePair(rawLat, rawLng)) {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} for master_id ${masterId} (invalid geo_lat or geo_lng)`
    );
  }
  const lat = Object.is(rawLat, -0) ? 0 : (rawLat as number);
  const lng = Object.is(rawLng, -0) ? 0 : (rawLng as number);

  const hasAddress = hasOwnStrict(raw, 'address');
  const rawAddress = hasAddress === true ? ownProp(raw, 'address') : undefined;
  let address: string | null;
  if (rawAddress === null) {
    address = null;
  } else if (
    typeof rawAddress === 'string' &&
    rawAddress.length <= MAX_ADDRESS_LENGTH &&
    !rawAddress.includes('\0')
  ) {
    address = rawAddress;
  } else {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} for master_id ${masterId} (invalid address)`
    );
  }

  const master = extractMasterProductRecord(ownProp(raw, 'master_products'), rowIndex, masterId);
  const modelKey = readOwnSafeString(master, 'model_key', MAX_MODEL_KEY_LENGTH);
  if (modelKey === null) {
    throw new Error(
      `place read failed: PostgREST returned a malformed master_products at index ${rowIndex} for master_id ${masterId} (missing or invalid model_key)`
    );
  }
  const name = readOwnSafeString(master, 'name', MAX_NAME_LENGTH);
  if (name === null) {
    throw new Error(
      `place read failed: PostgREST returned a malformed master_products at index ${rowIndex} for master_id ${masterId} (missing or invalid name)`
    );
  }
  const rawStatus = ownProp(master, 'status');
  if (rawStatus !== undefined && rawStatus !== 'published') {
    throw new Error(
      `place read failed: PostgREST returned unexpected master_products.status at index ${rowIndex} for master_id ${masterId}`
    );
  }
  const rawEntityType = ownProp(master, 'entity_type');
  if (rawEntityType !== undefined && rawEntityType !== 'place') {
    throw new Error(
      `place read failed: PostgREST returned unexpected master_products.entity_type at index ${rowIndex} for master_id ${masterId}`
    );
  }

  return {
    masterId,
    modelKey,
    name,
    address,
    lat,
    lng,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface ResolveArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly only?: readonly string[];
  readonly maxCalls: number;
}

export function parseResolveArgs(argv: readonly string[]): ResolveArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const valued = new Set(['--expect', '--only', '--max-calls']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--apply') {
      if (flags.has(arg)) throw new Error(`${arg} is repeated`);
      flags.add(arg);
    } else if (valued.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (value.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(value)) {
        throw new Error(`${arg} has a value that is too long or holds a control character`);
      }
      if (values.has(arg)) throw new Error(`${arg} is repeated`);
      values.set(arg, value);
      i++;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }
  const whole = (flag: string, raw: string): number => {
    if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(Number(raw))) {
      throw new Error(`${flag} needs a whole number, got ${JSON.stringify(raw)}`);
    }
    return Number(raw);
  };
  const apply = flags.has('--apply');
  const expect = values.has('--expect') ? whole('--expect', values.get('--expect')!) : undefined;
  if (apply && expect === undefined) throw new Error('--apply needs --expect <places>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  const maxCalls = values.has('--max-calls')
    ? whole('--max-calls', values.get('--max-calls')!)
    : DEFAULT_MAX_CALLS;
  if (maxCalls < 1) throw new Error('--max-calls needs at least 1');
  const onlyRaw = values.get('--only');
  const only =
    onlyRaw === undefined
      ? undefined
      : [
          ...new Set(
            onlyRaw
              .split(',')
              .map(key => key.trim())
              .filter(Boolean)
          ),
        ];
  if (only !== undefined && only.length === 0) throw new Error('--only names no place');
  return {
    apply,
    maxCalls,
    ...(expect !== undefined ? { expect } : {}),
    ...(only !== undefined ? { only } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Matching                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface PlaceRow {
  readonly masterId: string;
  readonly modelKey: string;
  readonly name: string;
  readonly address: string | null;
  readonly lat: number;
  readonly lng: number;
}

export interface SearchCandidate {
  readonly id: string;
  readonly name: string;
  readonly lat: number;
  readonly lng: number;
}

export type MatchOutcome =
  | { readonly kind: 'matched'; readonly candidate: SearchCandidate; readonly distanceM: number }
  | { readonly kind: 'no-match' }
  | { readonly kind: 'ambiguous'; readonly ids: readonly string[] };

export function distanceMeters(
  a: { readonly lat: number; readonly lng: number },
  b: { readonly lat: number; readonly lng: number }
): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Lower-case, no diacritics, only letters and digits, in tokens. */
export function nameTokens(value: string): string[] {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter(Boolean);
}

/**
 * The names agree when the shorter one's tokens are almost all in the longer one: a branch suffix or a
 * brand prefix on one side does not break the match, a different business does.
 */
export function namesAgree(ours: string, theirs: string): boolean {
  const a = new Set(nameTokens(ours));
  const b = new Set(nameTokens(theirs));
  if (a.size === 0 || b.size === 0) return false;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const token of small) if (large.has(token)) shared++;
  return shared / small.size >= 0.75 && shared >= Math.min(2, small.size);
}

export function pickCandidate(
  place: Pick<PlaceRow, 'name' | 'lat' | 'lng'>,
  candidates: readonly SearchCandidate[]
): MatchOutcome {
  const fits = candidates
    .map(candidate => ({ candidate, distanceM: distanceMeters(place, candidate) }))
    .filter(
      ({ candidate, distanceM }) =>
        PLACE_ID_RE.test(candidate.id) &&
        distanceM <= MAX_DISTANCE_M &&
        namesAgree(place.name, candidate.name)
    )
    .sort((x, y) => x.distanceM - y.distanceM);
  const distinct = [...new Set(fits.map(f => f.candidate.id))];
  if (distinct.length === 0) return { kind: 'no-match' };
  if (distinct.length > 1) return { kind: 'ambiguous', ids: distinct };
  const best = fits[0]!;
  return { kind: 'matched', candidate: best.candidate, distanceM: Math.round(best.distanceM) };
}

/* ------------------------------------------------------------------------------------------ */
/* Google Text Search (New)                                                                   */
/* ------------------------------------------------------------------------------------------ */

export class GoogleStopError extends Error {}

export type SearchFn = (place: PlaceRow) => Promise<readonly SearchCandidate[]>;

export interface GoogleSearchOptions {
  /** Minimum spacing in ms between outgoing Google requests (default 120 ms, <= 500 QPM). */
  readonly minIntervalMs?: number;
  /** Backoff waits in ms before retrying HTTP 429 (default [2000, 5000]); throws GoogleStopError once exhausted. */
  readonly retry429DelaysMs?: readonly number[];
  /** Per-request timeout in ms covering headers and body read (default 10_000). */
  readonly timeoutMs?: number;
  /** Clock override for deterministic tests. */
  readonly now?: () => number;
  /** Sleep override for deterministic tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Text Search by name and address, biased to the place; only id, name and location are asked for. */
export function createGoogleSearch(
  key: string,
  fetchImpl: typeof fetch = fetch,
  options: GoogleSearchOptions = {}
): SearchFn {
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS;
  const retry429DelaysMs = options.retry429DelaysMs ?? DEFAULT_RETRY_429_DELAYS_MS;
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.max(1, Math.min(Math.trunc(options.timeoutMs), SEARCH_TIMEOUT_MS))
      : SEARCH_TIMEOUT_MS;
  const nowFn = options.now ?? (() => Date.now());
  const sleepFn = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let nextAllowedAt = 0;

  const waitForSlot = async (minDelayMs = 0): Promise<void> => {
    const now = nowFn();
    const earliest = now + Math.max(0, minDelayMs);
    const scheduledAt = minIntervalMs > 0 ? Math.max(earliest, nextAllowedAt) : earliest;
    if (minIntervalMs > 0) {
      nextAllowedAt = scheduledAt + minIntervalMs;
    }
    const waitMs = scheduledAt - now;
    if (waitMs > 0) await sleepFn(waitMs);
  };

  return async place => {
    if (!isValidCoordinatePair(place.lat, place.lng)) {
      throw new Error('Google Places Text Search requires finite in-range place coordinates');
    }
    const requestLat = Object.is(place.lat, -0) ? 0 : place.lat;
    const requestLng = Object.is(place.lng, -0) ? 0 : place.lng;
    const requestBody = JSON.stringify({
      textQuery: [place.name, place.address].filter(Boolean).join(', '),
      languageCode: 'vi',
      regionCode: 'VN',
      maxResultCount: 5,
      locationBias: {
        circle: {
          center: { latitude: requestLat, longitude: requestLng },
          radius: MAX_DISTANCE_M,
        },
      },
    });
    for (let attempt = 0; ; attempt++) {
      if (attempt === 0) {
        await waitForSlot();
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let retryDelayMs: number | undefined;
      try {
        const response = await fetchImpl(SEARCH_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': key,
            'X-Goog-FieldMask': 'places.id,places.displayName,places.location',
          },
          body: requestBody,
          redirect: 'error',
          signal: controller.signal,
        });
        const status = readHttpResponseStatus(response);
        if (status === null) {
          releaseBoundedResponseBody(response);
          throw new Error('Google returned an invalid HTTP response');
        }
        if (status === 429) {
          releaseBoundedResponseBody(response);
          retryDelayMs = retry429DelaysMs[attempt];
          if (retryDelayMs === undefined) {
            throw new GoogleStopError('Google answered 429: quota, key or permission');
          }
        } else if (status === 401 || status === 403) {
          releaseBoundedResponseBody(response);
          throw new GoogleStopError(`Google answered ${status}: quota, key or permission`);
        } else if (status === 400) {
          // A deleted, expired or restricted key is answered with 400 (INVALID_ARGUMENT, reason API_KEY_INVALID or
          // API_KEY_EXPIRED), not 401: stop at once too, so such a run cannot end as a green list of failures.
          let detail = '';
          try {
            detail = await readBoundedResponseText(response, {
              maxBytes: MAX_GOOGLE_ERROR_BODY_BYTES,
              signal: controller.signal,
              truncateOnLimit: true,
            });
          } catch (err) {
            if (isAbortError(err) || controller.signal.aborted) {
              throw err;
            }
            detail = '';
          }
          if (/API_KEY_[A-Z_]+|API key (not valid|expired)/i.test(detail)) {
            throw new GoogleStopError('Google answered 400: the API key is invalid or expired');
          }
          throw new Error('Google answered 400');
        } else if (status !== 200) {
          releaseBoundedResponseBody(response);
          throw new Error(`Google answered ${status}`);
        } else {
          if (!isValidOkFlag(response)) {
            releaseBoundedResponseBody(response);
            throw new Error('Google returned an invalid HTTP response');
          }
          const body = await readBoundedJsonValue(response, {
            maxBytes: MAX_GOOGLE_TEXT_SEARCH_BYTES,
            signal: controller.signal,
          });
          if (!isPlainRecord(body)) {
            throw new Error('Google Places Text Search returned non-object JSON payload');
          }
          const hasPlaces = hasOwnStrict(body, 'places');
          if (hasPlaces === OWN_PROP_THREW) {
            throw new Error('Google Places Text Search returned unreadable places field');
          }
          let places: unknown[] = [];
          let placesLength = 0;
          if (hasPlaces) {
            const rawPlaces = readOwnPropStrict(body, 'places');
            if (rawPlaces === OWN_PROP_THREW || !isPlainArray(rawPlaces)) {
              throw new Error('Google Places Text Search returned non-array places field');
            }
            let rawLength: unknown;
            try {
              rawLength = rawPlaces.length;
            } catch {
              throw new Error('Google Places Text Search returned unreadable places field');
            }
            if (
              typeof rawLength !== 'number' ||
              !Number.isSafeInteger(rawLength) ||
              rawLength < 0 ||
              Object.is(rawLength, -0)
            ) {
              throw new Error('Google Places Text Search returned unreadable places field');
            }
            places = rawPlaces;
            placesLength = rawLength;
          }
          const out: SearchCandidate[] = [];
          for (let i = 0; i < placesLength; i += 1) {
            if (hasOwnStrict(places, String(i)) !== true) continue;
            let raw: unknown;
            try {
              raw = places[i];
            } catch {
              continue;
            }
            if (!isPlainRecord(raw)) continue;
            const rawId = readOwnPropStrict(raw, 'id');
            const rawDisplayName = readOwnPropStrict(raw, 'displayName');
            const rawLocation = readOwnPropStrict(raw, 'location');
            const displayName = isPlainRecord(rawDisplayName) ? rawDisplayName : null;
            const location = isPlainRecord(rawLocation) ? rawLocation : null;
            const nameText = displayName ? readOwnPropStrict(displayName, 'text') : undefined;
            const latitude = location ? readOwnPropStrict(location, 'latitude') : undefined;
            const longitude = location ? readOwnPropStrict(location, 'longitude') : undefined;
            if (
              typeof rawId === 'string' &&
              typeof nameText === 'string' &&
              isValidCoordinatePair(latitude, longitude)
            ) {
              out.push({
                id: rawId,
                name: nameText,
                lat: Object.is(latitude, -0) ? 0 : (latitude as number),
                lng: Object.is(longitude, -0) ? 0 : (longitude as number),
              });
            }
          }
          return out;
        }
      } finally {
        clearTimeout(timer);
      }
      await waitForSlot(retryDelayMs);
    }
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Store                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface PlaceIdStore {
  /** Published places with coordinates and no Google place id yet; throws when the column is missing. */
  listUnresolved(only?: readonly string[]): Promise<readonly PlaceRow[]>;
  /** Sets the id only where it is still empty; true when a row changed. */
  setPlaceId(masterId: string, googlePlaceId: string): Promise<boolean>;
}

export function createSupabasePlaceIdStore(client: RateSupabaseClient): PlaceIdStore {
  return {
    async listUnresolved(only) {
      if (only && only.length === 0) return [];
      const keyChunks: ReadonlyArray<readonly string[] | undefined> = only
        ? (() => {
            const uniqueKeys = [...new Set(only)];
            const chunks: string[][] = [];
            for (let i = 0; i < uniqueKeys.length; i += DB_IN_CHUNK_SIZE) {
              chunks.push(uniqueKeys.slice(i, i + DB_IN_CHUNK_SIZE));
            }
            return chunks;
          })()
        : [undefined];
      const byMasterId = new Map<string, PlaceRow>();
      for (const keyChunk of keyChunks) {
        const seenInChunk = new Set<string>();
        for (let pageIndex = 0, from = 0; ; pageIndex += 1, from += PAGE_SIZE) {
          if (pageIndex >= MAX_RESOLVE_PAGES) {
            throw new Error(
              `place read failed: exceeded maximum pagination limit (${MAX_RESOLVE_PAGES} pages)`
            );
          }
          let query: unknown = callClientMethod(client, 'from', 'place_details');
          query = callClientMethod(
            query,
            'select',
            'master_id, address, geo_lat, geo_lng, google_place_id, master_products!inner(model_key, name, status, entity_type)'
          );
          query = callClientMethod(query, 'is', 'google_place_id', null);
          query = callClientMethod(query, 'not', 'geo_lat', 'is', null);
          query = callClientMethod(query, 'not', 'geo_lng', 'is', null);
          query = callClientMethod(query, 'eq', 'master_products.status', 'published');
          query = callClientMethod(query, 'eq', 'master_products.entity_type', 'place');
          query = callClientMethod(query, 'order', 'master_id');
          query = callClientMethod(query, 'range', from, from + PAGE_SIZE - 1);
          if (keyChunk) {
            query = callClientMethod(query, 'in', 'master_products.model_key', [...keyChunk]);
          }
          const { raw } = await awaitQueryResult(query);
          const parsed = readSupabaseResponse(raw, { maxRows: PAGE_SIZE });
          if (parsed.errorMessage !== null) {
            if (parsed.isMissingPlaceIdColumn) {
              throw new Error(
                'rate.place_details.google_place_id does not exist: the DOS-Me migration is not applied here'
              );
            }
            throw new Error(`place read failed: ${parsed.errorMessage}`);
          }
          const seenInPage = new Set<string>();
          let newlySeen = 0;
          for (let i = 0; i < parsed.rows.length; i += 1) {
            const place = parseUnresolvedPlaceRow(parsed.rows[i]!, i);
            if (seenInPage.has(place.masterId)) {
              throw new Error(
                `place read failed: PostgREST returned duplicate master_id ${place.masterId} on page ${pageIndex}`
              );
            }
            seenInPage.add(place.masterId);
            if (!seenInChunk.has(place.masterId)) {
              seenInChunk.add(place.masterId);
              newlySeen += 1;
            }
            if (!byMasterId.has(place.masterId)) {
              byMasterId.set(place.masterId, place);
            }
          }
          if (parsed.rows.length < PAGE_SIZE) break;
          if (newlySeen === 0) {
            throw new Error(
              `place read failed: PostgREST pagination stalled (full page ${pageIndex} yielded 0 new rows)`
            );
          }
        }
      }
      const rows = [...byMasterId.values()];
      if (keyChunks.length > 1) {
        rows.sort((a, b) => (a.masterId < b.masterId ? -1 : a.masterId > b.masterId ? 1 : 0));
      }
      return rows;
    },
    async setPlaceId(masterId, googlePlaceId) {
      if (!isSafeStringValue(masterId, MAX_ID_LENGTH)) {
        throw new Error('place id write failed: invalid masterId');
      }
      if (typeof googlePlaceId !== 'string' || !PLACE_ID_RE.test(googlePlaceId)) {
        throw new Error('place id write failed: invalid googlePlaceId');
      }
      let query: unknown = callClientMethod(client, 'from', 'place_details');
      query = callClientMethod(query, 'update', { google_place_id: googlePlaceId });
      query = callClientMethod(query, 'eq', 'master_id', masterId);
      query = callClientMethod(query, 'is', 'google_place_id', null);
      query = callClientMethod(query, 'select', 'master_id');
      const { raw } = await awaitQueryResult(query);
      const parsed = readSupabaseResponse(raw, { maxRows: PAGE_SIZE });
      if (parsed.errorMessage !== null) {
        throw new Error(`place id write failed: ${parsed.errorMessage}`);
      }
      if (parsed.rows.length === 0) return false;
      if (parsed.rows.length > 1) {
        throw new Error(
          `place id write failed: PostgREST updated ${parsed.rows.length} rows for master_id ${masterId} (expected at most 1)`
        );
      }
      const returnedMasterId = readOwnSafeString(parsed.rows[0], 'master_id', MAX_ID_LENGTH);
      if (returnedMasterId === null) {
        throw new Error(
          'place id write failed: PostgREST returned a malformed updated row (missing or invalid master_id)'
        );
      }
      if (returnedMasterId !== masterId) {
        throw new Error(
          `place id write failed: PostgREST updated unexpected master_id ${returnedMasterId} (expected ${masterId})`
        );
      }
      return true;
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* The run                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export interface ResolvePlan {
  readonly considered: number;
  readonly searched: number;
  readonly writes: readonly {
    readonly place: PlaceRow;
    readonly googlePlaceId: string;
    readonly distanceM: number;
  }[];
  readonly noMatch: readonly PlaceRow[];
  readonly ambiguous: readonly { readonly place: PlaceRow; readonly ids: readonly string[] }[];
  readonly failed: readonly { readonly place: PlaceRow; readonly reason: string }[];
  readonly stoppedEarly: string | null;
}

export interface ResolveResult {
  readonly dryRun: boolean;
  readonly plan: ResolvePlan;
  readonly written: number;
  readonly skipped: readonly string[];
}

const CONCURRENCY = 4;

export async function planResolve(
  store: PlaceIdStore,
  search: SearchFn,
  args: ResolveArgs
): Promise<ResolvePlan> {
  const places = await store.listUnresolved(args.only);
  if (args.only) {
    const found = new Set(places.map(p => p.modelKey));
    const unknown = args.only.filter(key => !found.has(key));
    if (unknown.length > 0) {
      throw new Error(
        `--only names no unresolved published place with coordinates: ${unknown.join(', ')}`
      );
    }
  }
  const writes: Array<ResolvePlan['writes'][number]> = [];
  const noMatch: PlaceRow[] = [];
  const ambiguous: Array<ResolvePlan['ambiguous'][number]> = [];
  const failed: Array<ResolvePlan['failed'][number]> = [];
  let searched = 0;
  let stoppedEarly: string | null = null;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (stoppedEarly === null) {
      const index = next++;
      const place = places[index];
      if (!place) return;
      if (searched >= args.maxCalls) {
        stoppedEarly = `--max-calls ${args.maxCalls} reached`;
        return;
      }
      searched++;
      try {
        const outcome = pickCandidate(place, await search(place));
        if (outcome.kind === 'matched') {
          writes.push({ place, googlePlaceId: outcome.candidate.id, distanceM: outcome.distanceM });
        } else if (outcome.kind === 'ambiguous') {
          ambiguous.push({ place, ids: outcome.ids });
        } else {
          noMatch.push(place);
        }
      } catch (err) {
        if (err instanceof GoogleStopError) {
          stoppedEarly = err.message;
          return;
        }
        failed.push({ place, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const byKey = <T extends { place: PlaceRow }>(a: T, b: T) =>
    a.place.modelKey.localeCompare(b.place.modelKey);
  return {
    considered: places.length,
    searched,
    writes: writes.sort(byKey),
    noMatch: noMatch.sort((a, b) => a.modelKey.localeCompare(b.modelKey)),
    ambiguous: ambiguous.sort(byKey),
    failed: failed.sort(byKey),
    stoppedEarly,
  };
}

export async function runResolve(
  store: PlaceIdStore,
  search: SearchFn,
  args: ResolveArgs
): Promise<ResolveResult> {
  const plan = await planResolve(store, search, args);
  if (!args.apply) return { dryRun: true, plan, written: 0, skipped: [] };
  if (plan.stoppedEarly) {
    throw new Error(`the run stopped early (${plan.stoppedEarly}): nothing written`);
  }
  if (args.expect !== plan.writes.length) {
    throw new Error(
      `--expect ${args.expect} does not match the ${plan.writes.length} place(s) this run would write: nothing written`
    );
  }
  let written = 0;
  const skipped: string[] = [];
  const done: string[] = [];
  for (const w of plan.writes) {
    try {
      if (await store.setPlaceId(w.place.masterId, w.googlePlaceId)) {
        written++;
        done.push(`${w.place.modelKey}  ${w.googlePlaceId}`);
      } else {
        skipped.push(`${w.place.modelKey} (changed since the plan)`);
      }
    } catch (err) {
      const base = safeThrownErrorMessage(err);
      throw new Error(
        `${base} (after ${written} of ${plan.writes.length} place(s) written; stopped at ${w.place.modelKey})` +
          (done.length > 0 ? `\nwritten so far:\n  ${done.join('\n  ')}` : ''),
        { cause: err }
      );
    }
  }
  // Every write refused (for example row-level security stopping the role) must not end as a green
  // "applied: 0": the run did not do what --expect promised.
  if (written === 0 && plan.writes.length > 0) {
    throw new Error(
      `0 of ${plan.writes.length} place(s) were written: every update was refused or the rows changed since the plan`
    );
  }
  return { dryRun: false, plan, written, skipped };
}

/** Every search of a run failed: no verdict on the places, so the run must not look green. */
export function assertSomeSearchSucceeded(plan: ResolvePlan): void {
  if (plan.searched > 0 && plan.failed.length === plan.searched) {
    throw new Error(`all ${plan.searched} search(es) failed: see the failed lines above`);
  }
}

export function formatResolvePlan(plan: ResolvePlan): string {
  const lines = [
    `places without a Google place id: ${plan.considered}; searched: ${plan.searched}`,
    `to write: ${plan.writes.length}; no match: ${plan.noMatch.length}; ambiguous: ${plan.ambiguous.length}; failed: ${plan.failed.length}`,
  ];
  if (plan.stoppedEarly) lines.push(`STOPPED EARLY: ${plan.stoppedEarly}`);
  for (const w of plan.writes.slice(0, MAX_SAMPLES)) {
    lines.push(`  + ${w.place.modelKey}  ${w.place.name}  ${w.distanceM} m`);
  }
  for (const p of plan.noMatch.slice(0, MAX_SAMPLES))
    lines.push(`  - no match: ${p.modelKey}  ${p.name}`);
  for (const a of plan.ambiguous.slice(0, MAX_SAMPLES)) {
    lines.push(`  ? ambiguous: ${a.place.modelKey}  ${a.place.name}  (${a.ids.length} candidates)`);
  }
  for (const f of plan.failed.slice(0, MAX_SAMPLES)) {
    lines.push(`  ! failed: ${f.place.modelKey}  ${f.reason}`);
  }
  if (plan.writes.length > 0) {
    lines.push(`pin these with --only: ${plan.writes.map(w => w.place.modelKey).join(',')}`);
  }
  return lines.join('\n');
}

/**
 * The database client: the secret key when the environment has one, else the rate_worker sign-in of
 * the scheduled workflows (publishable key, worker email and password). `signOut` is a no-op for the
 * secret key.
 */
export async function createResolveClient(
  env: NodeJS.ProcessEnv = process.env
): Promise<{ client: RateSupabaseClient; signOut: () => Promise<void> }> {
  if ((env.SUPABASE_SECRET_KEY || env.SUPABASE_KEY || '').trim()) {
    return { client: await createRateSupabaseClientFromEnv(), signOut: async () => undefined };
  }
  const rawUrl = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = (env.SUPABASE_PUBLISHABLE_KEY || env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  const email = (env.RATE_WORKER_EMAIL || '').trim();
  const password = env.RATE_WORKER_PASSWORD || '';
  if (!rawUrl.trim() || !key || !email || !password) {
    throw new Error(
      'Missing SUPABASE_URL and SUPABASE_SECRET_KEY, or SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, RATE_WORKER_EMAIL and RATE_WORKER_PASSWORD, in environment.'
    );
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const { createClient } = await import('@supabase/supabase-js');
  const raw = createClient(url, key, { auth: { persistSession: false } });
  const { data: auth, error } = await raw.auth.signInWithPassword({ email, password });
  if (error || !auth.session) {
    throw new Error(`Sign-in as the rate_worker user failed: ${error?.message ?? 'no session'}`);
  }
  const role = (auth.user?.role ?? '').trim();
  if (role !== 'rate_worker') {
    await raw.auth.signOut().catch(() => undefined);
    throw new Error(`The signed-in user has role '${role}', not rate_worker; refusing to run.`);
  }
  return {
    client: scopeSupabaseToRate(raw),
    signOut: async () => {
      await raw.auth.signOut().catch(() => undefined);
    },
  };
}

export async function resolveGooglePlaceIds(args: ResolveArgs): Promise<ResolveResult> {
  const key = (process.env.GOOGLE_PLACES_SERVER_KEY ?? '').trim();
  if (!key) throw new Error('GOOGLE_PLACES_SERVER_KEY is not set in the environment.');
  const { client, signOut } = await createResolveClient();
  try {
    return await runResolve(createSupabasePlaceIdStore(client), createGoogleSearch(key), args);
  } finally {
    await signOut();
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  (async () => {
    dotenv.config({ quiet: true });
    dotenv.config({ path: '../../.env', quiet: true });
    const args = parseResolveArgs(process.argv.slice(2));
    const result = await resolveGooglePlaceIds(args);
    process.stdout.write(`${formatResolvePlan(result.plan)}\n`);
    assertSomeSearchSucceeded(result.plan);
    if (result.dryRun) {
      process.stdout.write(
        `dry run: nothing written; to apply: --apply --expect ${result.plan.writes.length}\n`
      );
    } else {
      process.stdout.write(
        `applied: ${result.written} place(s) changed${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
    }
  })().catch((err: unknown) => {
    logger.error(
      'resolve-google-place-ids.fatal',
      `Run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
