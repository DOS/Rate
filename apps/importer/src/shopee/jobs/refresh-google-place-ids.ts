/**
 * Refresh the stored Google place ids (DOS/Rate#3606, follow-up of DOS/Rate#3575).
 *
 * Google asks that a saved place id be refreshed at least every 12 months: an id can go stale (the place
 * moved or was merged and Google answers with a new id) or be gone (404 NOT_FOUND), and the photo bridge
 * treats a 404 as "no photo" without saying so. `rate.place_details.google_place_id` has no timestamp, so
 * this job does not try to age an id: a Place Details call with the field mask `id` only is the free
 * IDs-only tier, so every stored id is simply checked on each run. Run it about every 11 months.
 *
 * For each stored id (one Place Details call, field mask `id`):
 *   - Google answers the same id: nothing to do.
 *   - Google answers a different id: the place moved or was merged; the stored id is replaced.
 *   - Google answers 404 NOT_FOUND: the name and address Text Search of `resolve-google-place-ids` runs
 *     again (accepted only within 250 m and with a matching name). A match replaces the id; no match
 *     clears it, so the resolver picks the place up again later; an ambiguous result is listed and left
 *     alone. A place Google no longer knows is never guessed.
 * Only the id is written: no name, address, location, photo or rating from Google. Only published places
 * with coordinates are checked, the same set the resolver fills. The re-search is the billed Text Search
 * (Pro) tier, for the few places that answer 404; a run over about 2,000 gone places needs a higher
 * `--max-calls` before an apply is allowed. After an apply the old ids are printed, one line per change,
 * and are written nowhere else.
 *
 * Usage (from apps/importer, with the target database's env and GOOGLE_PLACES_SERVER_KEY loaded):
 *   pnpm exec tsx src/shopee/jobs/refresh-google-place-ids.ts                       (dry run: counts, the lists)
 *   pnpm exec tsx src/shopee/jobs/refresh-google-place-ids.ts --only <model_key,...>  (pin the places)
 *   pnpm exec tsx src/shopee/jobs/refresh-google-place-ids.ts --apply --expect <n>    (n = ids to change)
 *       [--max-calls <n>]
 *
 * Every run asks Google again, so an apply can differ from the dry run: `--expect` must match the plan it
 * just made (replaced plus cleared) and the job stops before the first write when it does not. A write only
 * touches a row whose `google_place_id` is still the id the plan read. `--max-calls` (default 4000, counting
 * logical Details and Text Search operations; each operation is paced <= 500 QPM with up to 2 bounded HTTP
 * 429 backoff retries) stops the run before it starts more operations than that; a Google key/permission
 * refusal (401, 403) or persistent 429 stops it at once and nothing is written. Unknown, repeated or
 * `--flag=value` arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import {
  BoundedBodyLimitError,
  isAbortError,
  readBoundedJsonValue,
  releaseBoundedResponseBody,
} from '../http-bounded-body.js';
import type { RateSupabaseClient } from '../types.js';
import { createRateSupabaseClientFromEnv } from './rekey-previous-slugs.js';
import {
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  DEFAULT_RETRY_429_DELAYS_MS,
  GoogleStopError,
  PLACE_ID_RE,
  createGoogleSearch,
  pickCandidate,
  type GoogleSearchOptions,
  type PlaceRow,
  type SearchFn,
} from './resolve-google-place-ids.js';

const logger = createImporterLogger('RefreshGooglePlaceIdsJob');

const PAGE_SIZE = 1000;
/** Hard upper bound on offset pages per query chunk to prevent runaway overlapping pagination. */
export const MAX_REFRESH_PAGES = 100;
const DB_IN_CHUNK_SIZE = 100;
const MAX_CLI_ARG_LENGTH = 4096;
const MAX_ID_LENGTH = 128;
const MAX_MODEL_KEY_LENGTH = 256;
const MAX_NAME_LENGTH = 1000;
const MAX_ADDRESS_LENGTH = 4096;
const MAX_GOOGLE_PLACE_ID_LENGTH = 512;
const MAX_SAMPLES = 10;
const DEFAULT_MAX_CALLS = 4000;
const DETAILS_URL = 'https://places.googleapis.com/v1/places/';
const DETAILS_TIMEOUT_MS = 10_000;
export const MAX_GOOGLE_PLACE_DETAILS_BYTES = 256 * 1024;
const CONCURRENCY = 4;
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

function readOwnSafeString(obj: unknown, key: string, maxLength: number): string | null {
  const value = ownProp(obj, key);
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    value.trim().length === 0 ||
    /\p{Cc}/u.test(value)
  ) {
    return null;
  }
  return value;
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
    const isMissingPlaceIdColumn =
      rawError !== OWN_PROP_THREW &&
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

function parseResolvedPlaceRow(raw: Record<string, unknown>, rowIndex: number): StoredPlace {
  const masterId = readOwnSafeString(raw, 'master_id', MAX_ID_LENGTH);
  if (masterId === null) {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} (missing or invalid master_id)`
    );
  }
  const googlePlaceId = readOwnSafeString(raw, 'google_place_id', MAX_GOOGLE_PLACE_ID_LENGTH);
  if (googlePlaceId === null) {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} for master_id ${masterId} (missing or invalid google_place_id)`
    );
  }
  const rawLat = ownProp(raw, 'geo_lat');
  const rawLng = ownProp(raw, 'geo_lng');
  if (
    typeof rawLat !== 'number' ||
    !Number.isFinite(rawLat) ||
    rawLat < -90 ||
    rawLat > 90 ||
    typeof rawLng !== 'number' ||
    !Number.isFinite(rawLng) ||
    rawLng < -180 ||
    rawLng > 180
  ) {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} for master_id ${masterId} (invalid geo_lat or geo_lng)`
    );
  }
  const lat = Object.is(rawLat, -0) ? 0 : rawLat;
  const lng = Object.is(rawLng, -0) ? 0 : rawLng;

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
    googlePlaceId,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface RefreshArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly only?: readonly string[];
  readonly maxCalls: number;
}

export function parseRefreshArgs(argv: readonly string[]): RefreshArgs {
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
  if (apply && expect === undefined) throw new Error('--apply needs --expect <ids to change>');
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
/* Google Place Details (New), id only                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface StoredPlace extends PlaceRow {
  readonly googlePlaceId: string;
}

export type IdCheck =
  | { readonly kind: 'same' }
  | { readonly kind: 'moved'; readonly id: string }
  | { readonly kind: 'gone' };

export type CheckFn = (googlePlaceId: string) => Promise<IdCheck>;

export type GoogleIdCheckOptions = GoogleSearchOptions;

/** A Place Details call that asks for the `id` field only, the free IDs-only tier. */
export function createGoogleIdCheck(
  key: string,
  fetchImpl: typeof fetch = fetch,
  options: GoogleIdCheckOptions = {}
): CheckFn {
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS;
  const retry429DelaysMs = options.retry429DelaysMs ?? DEFAULT_RETRY_429_DELAYS_MS;
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.max(1, Math.min(Math.trunc(options.timeoutMs), DETAILS_TIMEOUT_MS))
      : DETAILS_TIMEOUT_MS;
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

  return async googlePlaceId => {
    const url = `${DETAILS_URL}${encodeURIComponent(googlePlaceId)}`;
    for (let attempt = 0; ; attempt++) {
      if (attempt === 0) {
        await waitForSlot();
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let retryDelayMs: number | undefined;
      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'id' },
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
        } else if (status === 404) {
          // Only Google's own NOT_FOUND counts as gone: a proxy or edge 404 must not trigger a re-search.
          let body: unknown = null;
          try {
            body = await readBoundedJsonValue(response, {
              maxBytes: MAX_GOOGLE_PLACE_DETAILS_BYTES,
              signal: controller.signal,
            });
          } catch (err) {
            if (
              err instanceof BoundedBodyLimitError ||
              isAbortError(err) ||
              controller.signal.aborted
            ) {
              throw err;
            }
            body = null;
          }
          const rawErrObj = isPlainRecord(body) ? readOwnPropStrict(body, 'error') : undefined;
          const errObj = isPlainRecord(rawErrObj) ? rawErrObj : null;
          const errStatus = errObj ? readOwnPropStrict(errObj, 'status') : undefined;
          if (errStatus === 'NOT_FOUND') {
            return { kind: 'gone' };
          }
          throw new Error('Google answered 404 without NOT_FOUND');
        } else if (status !== 200) {
          releaseBoundedResponseBody(response);
          throw new Error(`Google answered ${status}`);
        } else {
          if (!isValidOkFlag(response)) {
            releaseBoundedResponseBody(response);
            throw new Error('Google returned an invalid HTTP response');
          }
          const body = await readBoundedJsonValue(response, {
            maxBytes: MAX_GOOGLE_PLACE_DETAILS_BYTES,
            signal: controller.signal,
          });
          const rawId = isPlainRecord(body) ? readOwnPropStrict(body, 'id') : undefined;
          if (typeof rawId !== 'string' || !PLACE_ID_RE.test(rawId)) {
            throw new Error('Google answered without a usable id');
          }
          return rawId === googlePlaceId ? { kind: 'same' } : { kind: 'moved', id: rawId };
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

export interface PlaceIdRefreshStore {
  /** Published places that hold a Google place id; throws when the column is missing. */
  listResolved(only?: readonly string[]): Promise<readonly StoredPlace[]>;
  /** Sets `next` where the row still holds `previous`; true when a row changed. `null` clears it. */
  swapPlaceId(masterId: string, previous: string, next: string | null): Promise<boolean>;
}

export function createSupabaseRefreshStore(client: RateSupabaseClient): PlaceIdRefreshStore {
  return {
    async listResolved(only) {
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
      const byMasterId = new Map<string, StoredPlace>();
      for (const keyChunk of keyChunks) {
        const seenInChunk = new Set<string>();
        for (let pageIndex = 0, from = 0; ; pageIndex += 1, from += PAGE_SIZE) {
          if (pageIndex >= MAX_REFRESH_PAGES) {
            throw new Error(
              `place read failed: exceeded maximum pagination limit (${MAX_REFRESH_PAGES} pages)`
            );
          }
          let query: unknown = callClientMethod(client, 'from', 'place_details');
          query = callClientMethod(
            query,
            'select',
            'master_id, address, geo_lat, geo_lng, google_place_id, master_products!inner(model_key, name, status, entity_type)'
          );
          query = callClientMethod(query, 'not', 'google_place_id', 'is', null);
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
            const place = parseResolvedPlaceRow(parsed.rows[i]!, i);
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
    async swapPlaceId(masterId, previous, next) {
      let query: unknown = callClientMethod(client, 'from', 'place_details');
      query = callClientMethod(query, 'update', { google_place_id: next });
      query = callClientMethod(query, 'eq', 'master_id', masterId);
      query = callClientMethod(query, 'eq', 'google_place_id', previous);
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

export interface RefreshChange {
  readonly place: StoredPlace;
  /** The new id, or null to clear a place Google no longer knows. */
  readonly next: string | null;
  readonly why: 'moved' | 'gone-rematched' | 'gone-cleared';
}

export interface RefreshPlan {
  readonly considered: number;
  readonly calls: number;
  readonly unchanged: number;
  readonly changes: readonly RefreshChange[];
  readonly ambiguous: readonly { readonly place: StoredPlace; readonly ids: readonly string[] }[];
  readonly failed: readonly { readonly place: StoredPlace; readonly reason: string }[];
  readonly stoppedEarly: string | null;
}

export interface RefreshResult {
  readonly dryRun: boolean;
  readonly plan: RefreshPlan;
  readonly written: number;
  readonly skipped: readonly string[];
}

export async function planRefresh(
  store: PlaceIdRefreshStore,
  check: CheckFn,
  search: SearchFn,
  args: RefreshArgs
): Promise<RefreshPlan> {
  const places = await store.listResolved(args.only);
  if (args.only) {
    const found = new Set(places.map(p => p.modelKey));
    const unknown = args.only.filter(key => !found.has(key));
    if (unknown.length > 0) {
      throw new Error(
        `--only names no published place with a Google place id: ${unknown.join(', ')}`
      );
    }
  }
  const changes: RefreshChange[] = [];
  const ambiguous: Array<RefreshPlan['ambiguous'][number]> = [];
  const failed: Array<RefreshPlan['failed'][number]> = [];
  let unchanged = 0;
  let calls = 0;
  let stoppedEarly: string | null = null;
  let next = 0;
  /** Counts one Google call, or stops the run when the cap is spent. */
  const spend = (): boolean => {
    if (stoppedEarly !== null) return false;
    if (calls >= args.maxCalls) {
      stoppedEarly = `--max-calls ${args.maxCalls} reached`;
      return false;
    }
    calls++;
    return true;
  };
  const worker = async (): Promise<void> => {
    while (stoppedEarly === null) {
      const index = next++;
      const place = places[index];
      if (!place) return;
      try {
        if (!spend()) return;
        const result = await check(place.googlePlaceId);
        if (result.kind === 'same') {
          unchanged++;
        } else if (result.kind === 'moved') {
          changes.push({ place, next: result.id, why: 'moved' });
        } else {
          if (!spend()) return;
          const outcome = pickCandidate(place, await search(place));
          if (outcome.kind === 'matched') {
            if (outcome.candidate.id === place.googlePlaceId) unchanged++;
            else changes.push({ place, next: outcome.candidate.id, why: 'gone-rematched' });
          } else if (outcome.kind === 'ambiguous') {
            ambiguous.push({ place, ids: outcome.ids });
          } else {
            changes.push({ place, next: null, why: 'gone-cleared' });
          }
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
  const byKey = <T extends { place: StoredPlace }>(a: T, b: T) =>
    a.place.modelKey.localeCompare(b.place.modelKey);
  return {
    considered: places.length,
    calls,
    unchanged,
    changes: changes.sort(byKey),
    ambiguous: ambiguous.sort(byKey),
    failed: failed.sort(byKey),
    stoppedEarly,
  };
}

export async function runRefresh(
  store: PlaceIdRefreshStore,
  check: CheckFn,
  search: SearchFn,
  args: RefreshArgs
): Promise<RefreshResult> {
  const plan = await planRefresh(store, check, search, args);
  if (!args.apply) return { dryRun: true, plan, written: 0, skipped: [] };
  if (plan.stoppedEarly) {
    throw new Error(`the run stopped early (${plan.stoppedEarly}): nothing written`);
  }
  if (args.expect !== plan.changes.length) {
    throw new Error(
      `--expect ${args.expect} does not match the ${plan.changes.length} id(s) this run would change: nothing written`
    );
  }
  let written = 0;
  const skipped: string[] = [];
  const done: string[] = [];
  for (const c of plan.changes) {
    try {
      if (await store.swapPlaceId(c.place.masterId, c.place.googlePlaceId, c.next)) {
        written++;
        done.push(`${c.place.modelKey}  ${c.place.googlePlaceId} -> ${c.next ?? '(cleared)'}`);
      } else skipped.push(`${c.place.modelKey} (changed since the plan)`);
    } catch (err) {
      // The old ids of the rows already written exist nowhere else: keep them in the error.
      throw new Error(
        `${err instanceof Error ? err.message : String(err)} (after ${written} id(s) written; stopped at ${c.place.modelKey})` +
          (done.length > 0 ? `\nwritten so far:\n  ${done.join('\n  ')}` : '')
      );
    }
  }
  return { dryRun: false, plan, written, skipped };
}

/** One line per change with the old and the new id: the only record once an apply has run. */
export function formatChangeAudit(plan: RefreshPlan): string[] {
  return plan.changes.map(
    c => `${c.place.modelKey}  ${c.place.googlePlaceId} -> ${c.next ?? '(cleared)'}  ${c.why}`
  );
}

export function formatRefreshPlan(plan: RefreshPlan): string {
  const replaced = plan.changes.filter(c => c.next !== null).length;
  const cleared = plan.changes.length - replaced;
  const lines = [
    `places with a Google place id: ${plan.considered}; Google calls: ${plan.calls}`,
    `unchanged: ${plan.unchanged}; to replace: ${replaced}; to clear: ${cleared}; ambiguous: ${plan.ambiguous.length}; failed: ${plan.failed.length}`,
  ];
  if (plan.stoppedEarly) lines.push(`STOPPED EARLY: ${plan.stoppedEarly}`);
  for (const c of plan.changes.slice(0, MAX_SAMPLES)) {
    lines.push(
      `  ${c.next === null ? '-' : '~'} ${c.place.modelKey}  ${c.place.name}  ${c.place.googlePlaceId} -> ${c.next ?? '(cleared)'}  ${c.why}`
    );
  }
  for (const a of plan.ambiguous.slice(0, MAX_SAMPLES)) {
    lines.push(`  ? ambiguous: ${a.place.modelKey}  ${a.place.name}  (${a.ids.length} candidates)`);
  }
  for (const f of plan.failed.slice(0, MAX_SAMPLES)) {
    lines.push(`  ! failed: ${f.place.modelKey}  ${f.reason}`);
  }
  if (plan.changes.length > 0) {
    lines.push(`pin these with --only: ${plan.changes.map(c => c.place.modelKey).join(',')}`);
  }
  return lines.join('\n');
}

export async function refreshGooglePlaceIds(args: RefreshArgs): Promise<RefreshResult> {
  const key = (process.env.GOOGLE_PLACES_SERVER_KEY ?? '').trim();
  if (!key) throw new Error('GOOGLE_PLACES_SERVER_KEY is not set in the environment.');
  const store = createSupabaseRefreshStore(await createRateSupabaseClientFromEnv());
  return runRefresh(store, createGoogleIdCheck(key), createGoogleSearch(key), args);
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
    const args = parseRefreshArgs(process.argv.slice(2));
    const result = await refreshGooglePlaceIds(args);
    process.stdout.write(`${formatRefreshPlan(result.plan)}\n`);
    if (result.dryRun && result.plan.stoppedEarly) {
      process.stdout.write('dry run stopped early: not a complete plan, nothing to apply\n');
      process.exitCode = 1;
    } else if (result.dryRun) {
      process.stdout.write(
        `dry run: nothing written; to apply: --apply --expect ${result.plan.changes.length}\n`
      );
    } else {
      // The old ids are written nowhere else once the rows change.
      for (const line of formatChangeAudit(result.plan))
        process.stdout.write(`  changed: ${line}\n`);
      process.stdout.write(
        `applied: ${result.written} id(s) changed${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
    }
  })().catch((err: unknown) => {
    logger.error(
      'refresh-google-place-ids.fatal',
      `Run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
