/**
 * Gives named masters, and the Items that only they back, the display name their seed states
 * (DOS/Rate#3081, follow-up of DOS/Rate#3026).
 *
 * The #3026 re-key renames keys, slugs and `previous_slugs` only, and the seed update writes no
 * `name`, so the two surviving Samsung Galaxy Watch masters keep "Samsung Galaxy Watch8" and
 * "Samsung Galaxy Watch9" under `samsung:galaxy-watch8-44mm` and `samsung:galaxy-watch9-40mm`.
 * Given `--keys <model_key,...>` the job looks each key up in the flagship seed list, takes the seed's
 * `name` (for example "Samsung Galaxy Watch8 44mm") and sets `master_products.name` and, when the
 * master is the only live one on its Item, `items.name` (the seed name without a trailing storage).
 * The Item is written before its master, so a run that stops between the two is finished by a rerun. It writes no other column and deletes nothing:
 * `slug`, `item_key`, `model_key`, `previous_slugs` and `status` stay as they are (a name write does
 * not fire the Item sync or listing-move triggers, which watch `model_key`, `status`, `item_id`,
 * `entity_type` and `category_id`).
 *
 * - Dry run is the default: one line per key with the master and Item, their current names and the
 *   new name. A key that is not a seed, has no master or no Item, whose Item key is not the key's own
 *   Item key, or that already has the seed name is listed as skipped with the reason; a name another
 *   live master or Item already carries blocks that key. An Item shared with other masters, or whose
 *   name is not the master's current name, is left alone (the master is still renamed) and said so.
 * - `--apply --expect <n>`: n is the number of rows the plan writes (masters plus Items); the job stops
 *   before any write unless it matches. Every update repeats the old name as a condition and must
 *   change exactly one row, so a name edited since the read stops the run.
 * - Before the first write the job writes a JSON snapshot (`<dir>/set-names-from-seeds-<timestamp>.json`,
 *   default dir `purge-backup`, `--snapshot-dir` overrides) with each row's table, id, old and new
 *   name, reads it back and compares it; when it cannot be written and verified nothing is changed.
 *   Rollback is `--revert <snapshot>` (below): the snapshot lists every planned row, and a
 *   row is only changed back while it still has the new name, so rows a failed run never wrote stay.
 * - Idempotent: a second run finds every name already set and writes nothing.
 * - `--revert <snapshot>` (dry run by default, then `--apply --expect <n>`) puts the old names of a
 *   snapshot this job wrote back: a row is changed only while it still has the new name, by an update
 *   that also checks the name and must change exactly one row; rows at the old name already or
 *   edited since are skipped. It writes its own snapshot first, like any apply.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/set-names-from-seeds.ts --keys samsung:galaxy-watch8-44mm:32gb,samsung:galaxy-watch9-40mm:32gb
 *   pnpm exec tsx src/shopee/jobs/set-names-from-seeds.ts --keys ... --apply --expect <n> [--snapshot-dir <dir>]
 *   `--only <model_key,...>` is the same list as `--keys`, under the name the other guarded jobs use;
 *   the dry run prints the keys it renames as `--only ...` to paste into the apply.
 *   pnpm exec tsx src/shopee/jobs/set-names-from-seeds.ts --revert <snapshot.json> [--apply --expect <n>]
 *
 * - `--clean-names` (DOS/Rate#3527) takes each key's name from the master's own name with the seller's
 *   words cut, not from a seed (places and supplements have none): a place master loses the SEO text
 *   after its name (`cleanPlaceDisplayName`), a product master loses "Hàng chính hãng"
 *   (`stripSellerClaim`); any other entity type is skipped. The same plan, `--expect`, snapshot and
 *   `--revert` apply. Only the name changes: the slug and model key keep their words (a key is
 *   renamed by `rekey-previous-slugs.ts`).
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { constants as fsConstants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { FLAGSHIP_DEVICES_TO_SEED } from '../flagship-seed-data.js';
import { PAGE_ROWS, resolveBackfillSupabaseTarget } from '../paging.js';
import { cleanPlaceDisplayName, stripSellerClaim } from '../display-name-cleanup.js';
import { createImporterLogger } from '../logger.js';
import { onlyHint } from '../only-filter.js';
import { findRenamedKeys } from '../renamed-keys.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('SetNamesFromSeedsJob');
const MAX_KEYS = 20;
const MAX_NAME_LENGTH = 200;
export const MAX_SNAPSHOT_NAME_LENGTH = 1000;
const IN_CHUNK = 50;
const POSTGREST_PAGE_SIZE = PAGE_ROWS;
const MAX_CHUNK_PAGES = 50;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CLI_ARG_LENGTH = 65_536;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_SNAPSHOT_CREATED_AT_LENGTH = 128;
const MAX_ENV_CREDENTIAL_LENGTH = 4096;
const DEFAULT_SNAPSHOT_DIR = 'purge-backup';
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');

const MODEL_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/;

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

function hasPathTraversal(value: string): boolean {
  return value === '..' || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value);
}

function safeIsValidDate(value: unknown): value is Date {
  try {
    return value instanceof Date && Number.isFinite(value.getTime());
  } catch {
    return false;
  }
}

function safeErrorMessage(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.message === 'string') {
      return err.message;
    }
  } catch {
    return 'unknown error';
  }
  try {
    return String(err);
  } catch {
    return 'unknown error';
  }
}

function hasUnsafeOwnKey(record: object): boolean | typeof OWN_PROP_THREW {
  for (const key of UNSAFE_OWN_KEYS) {
    const has = hasOwnStrict(record, key);
    if (has === OWN_PROP_THREW) return OWN_PROP_THREW;
    if (has) return true;
  }
  return false;
}

function hasLoneSurrogateInOwnRecord(record: Record<string, unknown>): boolean {
  const keys = Object.getOwnPropertyNames(record);
  for (const key of keys) {
    if (hasLoneSurrogate(key)) return true;
    const val = record[key];
    if (typeof val === 'string' && hasLoneSurrogate(val)) return true;
  }
  return false;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && readOwnPropStrict(err, 'code') === code;
}

async function isAllowedSystemRootSymlink(
  cur: string,
  segmentIndex: number,
  realpathFn: typeof realpath
): Promise<boolean> {
  if (
    process.platform !== 'darwin' ||
    segmentIndex !== 0 ||
    (cur !== '/var' && cur !== '/tmp' && cur !== '/etc')
  ) {
    return false;
  }
  try {
    return (await realpathFn(cur)) === `/private${cur}`;
  } catch {
    return false;
  }
}

async function assertNoSymlinkPath(
  resolvedPath: string,
  lstatFn: typeof lstat,
  realpathFn: typeof realpath,
  label: string
): Promise<void> {
  const { root } = path.parse(resolvedPath);
  const rest = resolvedPath.slice(root.length);
  const segments = rest.split(path.sep).filter(seg => seg.length > 0);
  let cur = root;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]!);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstatFn(cur);
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        return;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      if (await isAllowedSystemRootSymlink(cur, i, realpathFn)) {
        continue;
      }
      throw new Error(`${label} must not traverse a symbolic link: ${cur}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`${label} is not a directory: ${cur}`);
    }
  }
}

async function readRegularFileUtf8NoFollow(
  resolvedPath: string,
  maxBytes: number,
  label: string,
  openFn: typeof open = open
): Promise<string> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await openFn(resolvedPath, flags);
  } catch (err) {
    if (isErrnoCode(err, 'ELOOP')) {
      throw new Error(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`${label} is not a regular file: ${resolvedPath}`);
    }
    if (!Number.isSafeInteger(st.size) || st.size < 0 || st.size > maxBytes) {
      throw new Error(
        `${label} exceeds maximum allowed size (${st.size} bytes > ${maxBytes} bytes)`
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 65_536;
    while (true) {
      const remaining = maxBytes - total + 1;
      const toRead = Math.min(chunkSize, remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`${label} exceeds maximum allowed size (max ${maxBytes} bytes)`);
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    await handle.close();
  }
}

function validateSafePathArg(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a non-empty path`);
  }
  if (value.trim() === '') {
    throw new Error(`${label} is empty`);
  }
  if (value.length > MAX_PATH_ARG_LENGTH || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
    throw new Error(
      `${label} must be a non-empty path without control characters or lone surrogates (max ${MAX_PATH_ARG_LENGTH} chars)`
    );
  }
  if (hasPathTraversal(value)) {
    throw new Error(`${label} must not contain path traversal segments (..)`);
  }
  return value;
}

function validateSnapshotCreatedAt(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('createdAt must be a non-empty ISO timestamp string');
  }
  if (
    value.trim() === '' ||
    value.length > MAX_SNAPSHOT_CREATED_AT_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error(
      'createdAt must be a non-empty timestamp without control characters or lone surrogates'
    );
  }
  if (/[\\/]/.test(value) || value.includes('..') || !ISO_TIMESTAMP_PATTERN.test(value)) {
    throw new Error(`createdAt must be a valid ISO timestamp, got ${JSON.stringify(value)}`);
  }
  if (Number.isNaN(Date.parse(value))) {
    throw new Error(`createdAt is not a parseable timestamp: ${JSON.stringify(value)}`);
  }
  return value;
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
  if (typeof value !== 'object' || value === null || safeIsArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    Reflect.ownKeys(value);
    return !Object.prototype.hasOwnProperty.call(value, '__proto__');
  } catch {
    return false;
  }
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) return OWN_PROP_THREW;
    if (
      (Object.prototype.hasOwnProperty.call(desc, 'get') ||
        Object.prototype.hasOwnProperty.call(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return OWN_PROP_THREW;
    }
    return (obj as Record<string, unknown>)[key];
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
  if (typeof value !== 'string' || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) return null;
  return value;
}

function readEnvString(env: unknown, key: string): string {
  const value = readOwnPropStrict(env, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable ${key} could not be read.`);
  }
  return typeof value === 'string' ? value : '';
}

function readStrictStringArray(value: unknown, label: string): string[] {
  if (!safeIsArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  let rawLength: unknown;
  try {
    rawLength = value.length;
  } catch {
    throw new Error(`${label} length could not be read`);
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0) ||
    rawLength > MAX_DENSE_ARRAY_ITEMS
  ) {
    throw new Error(`${label} exceeds allowed length bounds`);
  }
  const out: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    let hasIndex: boolean;
    try {
      hasIndex = Object.prototype.hasOwnProperty.call(value, i);
    } catch {
      throw new Error(`${label} could not be read at index ${i}`);
    }
    if (!hasIndex) {
      throw new Error(`${label} must not contain sparse holes`);
    }
    let item: unknown;
    try {
      item = value[i];
    } catch {
      throw new Error(`${label} could not be read at index ${i}`);
    }
    if (typeof item !== 'string' || /\p{Cc}/u.test(item) || hasLoneSurrogate(item)) {
      throw new Error(`${label} must contain valid strings`);
    }
    out.push(item);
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

function cleanErrorText(s: string): string {
  return s
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, 500);
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW) return 'PostgREST response error getter threw';
  if (typeof rawError === 'string') return cleanErrorText(rawError) || 'unknown error';
  if (typeof rawError === 'boolean') return `unexpected error value (${String(rawError)})`;
  if (typeof rawError === 'number') {
    return `unexpected error value (${Object.is(rawError, -0) ? '-0' : String(rawError)})`;
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return `unexpected error value (${typeof rawError})`;
  }
  const msg = readOwnPropStrict(rawError, 'message');
  if (msg === OWN_PROP_THREW) return 'PostgREST error message getter threw';
  if (typeof msg === 'string') {
    const cleaned = cleanErrorText(msg);
    if (cleaned) return cleaned;
  }
  const details = readOwnPropStrict(rawError, 'details');
  if (details === OWN_PROP_THREW) return 'PostgREST error details getter threw';
  if (typeof details === 'string') {
    const cleaned = cleanErrorText(details);
    if (cleaned) return cleaned;
  }
  const code = readOwnPropStrict(rawError, 'code');
  if (code === OWN_PROP_THREW) return 'PostgREST error code getter threw';
  if (typeof code === 'string') {
    const cleaned = cleanErrorText(code);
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

function readSupabaseResponse(raw: unknown): { data: unknown; errorMessage: string | null } {
  if (!isPlainEnvelope(raw)) {
    return { data: null, errorMessage: 'PostgREST returned a malformed response envelope' };
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return { data: null, errorMessage: 'PostgREST returned an unreadable response envelope' };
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
    return { data: null, errorMessage: 'PostgREST returned an empty response envelope' };
  }

  const rawData = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (rawData === OWN_PROP_THREW) {
    return { data: null, errorMessage: 'PostgREST response data getter threw' };
  }
  if (!hasData || rawData === undefined) {
    return { data: null, errorMessage: 'PostgREST returned a response without data' };
  }

  return { data: rawData, errorMessage: null };
}

function readStrictResponseRows(
  data: unknown,
  label: string,
  maxPageRows?: number
): Record<string, unknown>[] {
  if (!safeIsArray(data)) {
    const desc = data === null ? 'null' : typeof data;
    throw new Error(`Failed to read ${label}: PostgREST returned non-array data (${desc})`);
  }
  let rawLength: unknown;
  try {
    rawLength = data.length;
  } catch {
    throw new Error(`Failed to read ${label}: PostgREST returned unreadable array data`);
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    throw new Error(`Failed to read ${label}: PostgREST returned unreadable array data`);
  }
  if (maxPageRows !== undefined && rawLength > maxPageRows) {
    throw new Error(
      `Failed to read ${label}: PostgREST returned oversized page (${rawLength} rows, max ${maxPageRows})`
    );
  }
  if (rawLength > MAX_DENSE_ARRAY_ITEMS) {
    throw new Error(
      `Failed to read ${label}: PostgREST returned array exceeding maximum length ${MAX_DENSE_ARRAY_ITEMS}`
    );
  }
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    let hasIndex: boolean;
    try {
      hasIndex = Object.prototype.hasOwnProperty.call(data, i);
    } catch {
      throw new Error(`Failed to read ${label}: PostgREST returned unreadable row at index ${i}`);
    }
    if (!hasIndex) {
      throw new Error(`Failed to read ${label}: PostgREST returned sparse hole at index ${i}`);
    }
    let row: unknown;
    try {
      row = data[i];
    } catch {
      throw new Error(`Failed to read ${label}: PostgREST returned unreadable row at index ${i}`);
    }
    if (!isPlainEnvelope(row)) {
      throw new Error(`Failed to read ${label}: PostgREST returned non-plain row at index ${i}`);
    }
    out.push(row);
  }
  return out;
}

function readPagedRowKey(
  row: Record<string, unknown>,
  label: string,
  rowIndex: number
): { readonly key: string; readonly hasExplicitId: boolean } {
  const rawId = readOwnPropStrict(row, 'id');
  if (rawId === OWN_PROP_THREW) {
    throw new Error(`Failed to read ${label}: PostgREST returned row with unreadable id`);
  }
  if (typeof rawId === 'string' && rawId.length > 0) {
    return { key: `id:${rawId}`, hasExplicitId: true };
  }
  if (typeof rawId === 'number' && Number.isFinite(rawId)) {
    return { key: `id:${Object.is(rawId, -0) ? '0' : String(rawId)}`, hasExplicitId: true };
  }
  const rawModelKey = readOwnPropStrict(row, 'model_key');
  if (rawModelKey === OWN_PROP_THREW) {
    throw new Error(`Failed to read ${label}: PostgREST returned row with unreadable model_key`);
  }
  if (typeof rawModelKey === 'string' && rawModelKey.length > 0) {
    return { key: `model_key:${rawModelKey}`, hasExplicitId: true };
  }
  try {
    return { key: `row:${JSON.stringify(row)}`, hasExplicitId: false };
  } catch {
    throw new Error(
      `Failed to read ${label}: PostgREST returned unreadable row at index ${rowIndex}`
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Arguments                                                                   */
/* -------------------------------------------------------------------------- */

export interface SetNamesArgs {
  /** The model keys to name; empty when `revert` is set. */
  readonly keys: readonly string[];
  /** Path of a snapshot this job wrote: puts its old names back instead of naming keys. */
  readonly revert?: string;
  readonly apply: boolean;
  readonly expect?: number;
  readonly snapshotDir?: string;
  /**
   * Takes each key's name from the master's own name with the seller's words cut
   * (`cleanPlaceDisplayName` for a place, `stripSellerClaim` for a product; DOS/Rate#3527), not
   * from a seed.
   */
  readonly cleanNames?: boolean;
  /**
   * Set when the keys came from `--only`: a key with no seed or no master fails the run instead of
   * being skipped, like the other guarded jobs (DOS/Rate#3558).
   */
  readonly strictKeys?: boolean;
}

export function parseSetNamesArgs(argv: readonly string[]): SetNamesArgs {
  if (!safeIsArray(argv)) throw new Error('CLI arguments must be an array.');
  let rawLength: unknown = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0) ||
    rawLength > 64
  ) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }
  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    let hasIndex: boolean;
    try {
      hasIndex = Object.prototype.hasOwnProperty.call(argv, i);
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (!hasIndex) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    let item: unknown;
    try {
      const desc = Object.getOwnPropertyDescriptor(argv, i);
      if (
        !desc ||
        ((Object.prototype.hasOwnProperty.call(desc, 'get') ||
          Object.prototype.hasOwnProperty.call(desc, 'set')) &&
          typeof desc.get !== 'function')
      ) {
        throw new Error('write-only');
      }
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') throw new Error('CLI argument must be a string.');
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item) || hasLoneSurrogate(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    args.push(item);
  }

  let apply = false;
  let cleanNames = false;
  let keysRaw: string | undefined;
  let onlyRaw: string | undefined;
  let revertRaw: string | undefined;
  let expectRaw: string | undefined;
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
    } else if (arg === '--clean-names') {
      if (cleanNames) throw new Error('--clean-names is repeated');
      cleanNames = true;
    } else if (arg === '--keys') {
      if (keysRaw !== undefined) throw new Error('--keys is repeated');
      keysRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--only') {
      // The same list as --keys under the name the other guarded jobs use (DOS/Rate#3558).
      if (onlyRaw !== undefined) throw new Error('--only is repeated');
      onlyRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--revert') {
      if (revertRaw !== undefined) throw new Error('--revert is repeated');
      revertRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--expect') {
      if (expectRaw !== undefined) throw new Error('--expect is repeated');
      expectRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--snapshot-dir') {
      if (snapshotDir !== undefined) throw new Error('--snapshot-dir is repeated');
      snapshotDir = takeValue(arg, i);
      i += 1;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }

  if (keysRaw !== undefined && onlyRaw !== undefined) {
    throw new Error('--keys and --only are the same list: pass one of them');
  }
  if (onlyRaw !== undefined) keysRaw = onlyRaw;
  if (keysRaw !== undefined && revertRaw !== undefined) {
    throw new Error('--keys and --revert cannot be used together');
  }
  if (keysRaw === undefined && revertRaw === undefined) {
    throw new Error('--keys (or --revert <snapshot>) is required');
  }
  if (revertRaw !== undefined) {
    if (revertRaw.trim() === '') throw new Error('--revert is empty');
    if (revertRaw.length > MAX_PATH_ARG_LENGTH) {
      throw new Error(`--revert exceeds maximum path length (${MAX_PATH_ARG_LENGTH} chars)`);
    }
    if (hasPathTraversal(revertRaw)) {
      throw new Error('--revert must not contain path traversal segments (..)');
    }
  }
  if (cleanNames && revertRaw !== undefined) {
    throw new Error('--clean-names and --revert cannot be used together');
  }
  const keys = keysRaw === undefined ? [] : keysRaw.split(',').map(s => s.trim());
  if (keysRaw !== undefined) {
    if (keys.length === 0 || keys.length > MAX_KEYS) {
      throw new Error(`--keys takes 1 to ${MAX_KEYS} model keys`);
    }
    for (const key of keys) {
      if (!MODEL_KEY_PATTERN.test(key) || key.length > 200) {
        throw new Error(`--keys has an invalid model key ${JSON.stringify(key)}`);
      }
    }
    if (new Set(keys).size !== keys.length) throw new Error('--keys has a repeated key');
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
  if (apply && expect === undefined) throw new Error('--apply needs --expect');
  if (snapshotDir !== undefined && !apply) throw new Error('--snapshot-dir only goes with --apply');
  if (snapshotDir !== undefined) {
    if (snapshotDir.trim() === '') throw new Error('--snapshot-dir is empty');
    if (snapshotDir.length > MAX_PATH_ARG_LENGTH) {
      throw new Error(`--snapshot-dir exceeds maximum path length (${MAX_PATH_ARG_LENGTH} chars)`);
    }
    if (hasPathTraversal(snapshotDir)) {
      throw new Error('--snapshot-dir must not contain path traversal segments (..)');
    }
  }

  return {
    keys,
    ...(revertRaw !== undefined ? { revert: revertRaw } : {}),
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    ...(cleanNames ? { cleanNames } : {}),
    ...(onlyRaw !== undefined ? { strictKeys: true } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Plan                                                                        */
/* -------------------------------------------------------------------------- */

export interface NameWrite {
  readonly table: 'master_products' | 'items';
  readonly id: string;
  readonly key: string;
  readonly from: string;
  readonly to: string;
}

export interface NameSkip {
  readonly key: string;
  readonly reason: string;
  /** The key has no master, but a master was re-keyed from it: its live key(s) (DOS/Rate#3652). */
  readonly renamedTo?: readonly string[];
}

export interface NamePlan {
  readonly writes: NameWrite[];
  readonly skipped: NameSkip[];
  /** Notes that do not stop a key (for example an Item left alone). */
  readonly notes: string[];
}

/** The Item key of a model key: `brand:model` of `brand:model:variant`. */
export function itemKeyOf(modelKey: string): string {
  const i = modelKey.lastIndexOf(':');
  return i > 0 ? modelKey.slice(0, i) : modelKey;
}

/** The name each seed states, by model key. Own-property reads only. */
export function seedNamesByKey(
  seeds: readonly unknown[] = FLAGSHIP_DEVICES_TO_SEED
): Map<string, string> {
  const out = new Map<string, string>();
  for (const seed of seeds) {
    const key = readOwnString(seed, 'model_key');
    const name = readOwnString(seed, 'name');
    if (key === null || name === null) continue;
    const clean = name.trim();
    if (clean === '' || clean.length > MAX_NAME_LENGTH) continue;
    // A quote or backslash would break the PostgREST `in (...)` list the collision check builds.
    if (/["\\]/.test(clean)) continue;
    out.set(key, clean);
  }
  return out;
}

/**
 * The name each master gets with the seller's words cut (DOS/Rate#3527), by model key: a place
 * loses the SEO text after its name, a product loses "Hàng chính hãng"; other entity types take
 * no part. A name that is empty, over the limit or holds a quote or backslash (it would break the
 * collision check's `in (...)` list) is left out.
 */
export async function cleanedNamesByKey(
  supabase: RateSupabaseClient,
  keys: readonly string[]
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const rows = await readChunked(
    supabase,
    'master_products (names to clean)',
    'master_products',
    'id, model_key, name, entity_type',
    'model_key',
    [...new Set(keys)]
  );
  for (const row of rows) {
    const key = readOwnString(row, 'model_key');
    const name = readOwnString(row, 'name');
    const entityType = readOwnString(row, 'entity_type');
    if (key === null || name === null) continue;
    const clean =
      entityType === 'place'
        ? cleanPlaceDisplayName(name)
        : entityType === 'product'
          ? stripSellerClaim(name)
          : null;
    if (clean === null || clean === '' || clean.length > MAX_NAME_LENGTH || /["\\]/.test(clean)) {
      continue;
    }
    out.set(key, clean);
  }
  return out;
}

/** An Item name is the master name without a trailing storage (same rule as the seed and the sync trigger). */
export function itemNameOf(masterName: string): string {
  return masterName.replace(/ \d+(?:[.,]\d+)? ?(?:GB|TB)$/i, '');
}

async function readChunked(
  supabase: unknown,
  label: string,
  table: string,
  select: string,
  column: string,
  values: readonly string[]
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < values.length; i += IN_CHUNK) {
    const chunk = values.slice(i, i + IN_CHUNK);
    const buildInQuery = (): unknown => {
      const q1 = callClientMethod(supabase, 'from', table);
      const q2 = callClientMethod(q1, 'select', select);
      return callClientMethod(q2, 'in', column, chunk);
    };
    const initialInQuery = buildInQuery();
    const initialOrderFn = resolveObjectMethod<
      (col: string, opts: { readonly ascending: boolean }) => unknown
    >(initialInQuery, 'order');
    const initialRangeFn = resolveObjectMethod<(from: number, to: number) => unknown>(
      initialInQuery,
      'range'
    );

    if (initialOrderFn === null || initialRangeFn === null) {
      const { raw } = await awaitQueryResult(initialInQuery);
      const { data, errorMessage } = readSupabaseResponse(raw);
      if (errorMessage !== null) throw new Error(`Failed to read ${label}: ${errorMessage}`);
      const rows = readStrictResponseRows(data, label);
      if (rows.length >= POSTGREST_PAGE_SIZE) {
        throw new Error(
          `Failed to read ${label}: unpaged response reached the ${POSTGREST_PAGE_SIZE}-row PostgREST limit without pagination`
        );
      }
      for (const row of rows) {
        if (out.length >= MAX_DENSE_ARRAY_ITEMS) {
          throw new Error(
            `Failed to read ${label}: total rows exceeded maximum limit ${MAX_DENSE_ARRAY_ITEMS}`
          );
        }
        out.push(row);
      }
      continue;
    }

    const seenRowKeys = new Set<string>();
    let prevPageSignature: string | null = null;
    for (let pageIndex = 0; ; pageIndex += 1) {
      if (pageIndex >= MAX_CHUNK_PAGES) {
        throw new Error(
          `Failed to read ${label}: exceeded maximum pagination limit (${MAX_CHUNK_PAGES} pages)`
        );
      }
      const from = pageIndex * POSTGREST_PAGE_SIZE;
      const to = from + POSTGREST_PAGE_SIZE - 1;
      const ordered =
        pageIndex === 0
          ? initialOrderFn('id', { ascending: true })
          : callClientMethod(buildInQuery(), 'order', 'id', { ascending: true });
      const paged = callClientMethod(ordered, 'range', from, to);
      const { raw } = await awaitQueryResult(paged);
      const { data, errorMessage } = readSupabaseResponse(raw);
      if (errorMessage !== null) throw new Error(`Failed to read ${label}: ${errorMessage}`);
      const page = readStrictResponseRows(data, label, POSTGREST_PAGE_SIZE);
      if (page.length === 0) break;

      const pageIds = new Set<string>();
      const pageKeyParts: string[] = [];
      let newInPage = 0;
      for (let rowIndex = 0; rowIndex < page.length; rowIndex += 1) {
        const row = page[rowIndex]!;
        const { key, hasExplicitId } = readPagedRowKey(row, label, rowIndex);
        if (hasExplicitId) {
          if (pageIds.has(key)) {
            throw new Error(
              `Failed to read ${label}: PostgREST returned duplicate row id on page ${pageIndex}`
            );
          }
          pageIds.add(key);
        }
        pageKeyParts.push(key);
        if (!seenRowKeys.has(key)) {
          seenRowKeys.add(key);
          newInPage += 1;
          if (out.length >= MAX_DENSE_ARRAY_ITEMS) {
            throw new Error(
              `Failed to read ${label}: total rows exceeded maximum limit ${MAX_DENSE_ARRAY_ITEMS}`
            );
          }
          out.push(row);
        }
      }

      const pageSignature = JSON.stringify(pageKeyParts);
      if (prevPageSignature !== null && pageSignature === prevPageSignature) {
        throw new Error(
          `Failed to read ${label}: PostgREST returned a duplicate page (page ${pageIndex})`
        );
      }
      if (page.length === POSTGREST_PAGE_SIZE && newInPage === 0) {
        throw new Error(
          `Failed to read ${label}: PostgREST pagination stalled on a repeated page (page ${pageIndex})`
        );
      }
      prevPageSignature = pageSignature;
      if (page.length < POSTGREST_PAGE_SIZE) break;
    }
  }
  return out;
}

/** Reads the named masters, their Items and the names already taken. Reads only. */
export async function planNames(
  supabase: RateSupabaseClient,
  args: SetNamesArgs,
  seedNames: ReadonlyMap<string, string> = seedNamesByKey()
): Promise<NamePlan> {
  if (!isPlainEnvelope(args)) {
    throw new Error('planNames requires a plain args object');
  }
  const rawKeys = readOwnPropStrict(args, 'keys');
  if (rawKeys === OWN_PROP_THREW) {
    throw new Error('planNames received unreadable args.keys');
  }
  const keys = readStrictStringArray(rawKeys, 'args.keys');
  const rawCleanNames = readOwnPropStrict(args, 'cleanNames');
  if (
    rawCleanNames === OWN_PROP_THREW ||
    (rawCleanNames !== undefined && typeof rawCleanNames !== 'boolean')
  ) {
    throw new Error('planNames requires args.cleanNames to be a boolean');
  }
  const cleanNames = rawCleanNames === true;

  const writes: NameWrite[] = [];
  const skipped: NameSkip[] = [];
  const notes: string[] = [];

  const known: string[] = [];
  for (const key of new Set(keys)) {
    if (seedNames.has(key)) known.push(key);
    else
      skipped.push({
        key,
        reason: cleanNames
          ? 'not a place or product master, or no usable cleaned name'
          : 'not a seed model key: no name to take',
      });
  }
  const masters =
    known.length === 0
      ? []
      : await readChunked(
          supabase,
          'master_products',
          'master_products',
          'id, model_key, name, status, item_id',
          'model_key',
          known
        );
  const byKey = new Map<string, Record<string, unknown>[]>();
  for (const m of masters) {
    const key = readOwnString(m, 'model_key');
    if (key === null) continue;
    byKey.set(key, [...(byKey.get(key) ?? []), m]);
  }
  const itemIds = [
    ...new Set(masters.map(m => readOwnString(m, 'item_id')).filter((id): id is string => !!id)),
  ];
  const items = new Map<string, Record<string, unknown>>();
  const mastersOnItem = new Map<string, Set<string>>();
  if (itemIds.length > 0) {
    for (const it of await readChunked(
      supabase,
      'items',
      'items',
      'id, item_key, name, status',
      'id',
      itemIds
    )) {
      const id = readOwnString(it, 'id');
      if (id !== null) items.set(id, it);
    }
    for (const sib of await readChunked(
      supabase,
      'master_products (items shared)',
      'master_products',
      'id, item_id, status',
      'item_id',
      itemIds
    )) {
      const itemId = readOwnString(sib, 'item_id');
      const sibId = readOwnString(sib, 'id');
      if (itemId === null || sibId === null || readOwnString(sib, 'status') === 'archived')
        continue;
      mastersOnItem.set(itemId, (mastersOnItem.get(itemId) ?? new Set<string>()).add(sibId));
    }
  }

  // A name another live row already carries would make two pages read alike.
  const targetNames = [
    ...new Set(known.flatMap(k => [seedNames.get(k)!, itemNameOf(seedNames.get(k)!)])),
  ];
  const takenBy = new Map<string, Set<string>>();
  if (targetNames.length > 0) {
    for (const table of ['master_products', 'items'] as const) {
      for (const row of await readChunked(
        supabase,
        `${table} (names taken)`,
        table,
        'id, name, status',
        'name',
        targetNames
      )) {
        const id = readOwnString(row, 'id');
        const name = readOwnString(row, 'name');
        if (id === null || name === null || readOwnString(row, 'status') === 'archived') continue;
        takenBy.set(name, (takenBy.get(name) ?? new Set()).add(id));
      }
    }
  }

  const plannedNames = new Map<string, string>();
  for (const key of known) {
    const to = seedNames.get(key)!;
    const found = byKey.get(key) ?? [];
    if (found.length === 0) {
      skipped.push({ key, reason: 'no master with this model key' });
      continue;
    }
    if (found.length > 1) {
      skipped.push({ key, reason: `${found.length} masters share this model key` });
      continue;
    }
    const m = found[0]!;
    const masterId = readOwnString(m, 'id');
    const masterName = readOwnString(m, 'name');
    const itemId = readOwnString(m, 'item_id');
    if (masterId === null || masterId === '' || masterName === null) {
      skipped.push({ key, reason: 'the master row is unreadable' });
      continue;
    }
    if (itemId === null || itemId === '') {
      skipped.push({ key, reason: 'no Item (item_id is null)' });
      continue;
    }
    const item = items.get(itemId);
    const itemKey = item ? readOwnString(item, 'item_key') : null;
    const itemName = item ? readOwnString(item, 'name') : null;
    if (!item || itemKey === null || itemName === null) {
      skipped.push({ key, reason: 'the Item row is missing or unreadable' });
      continue;
    }
    if (itemKey !== itemKeyOf(key)) {
      skipped.push({
        key,
        reason: `the Item key is ${itemKey}, not ${itemKeyOf(key)}: the key is not renamed yet`,
      });
      continue;
    }
    const others = [...new Set([to, itemNameOf(to)])].flatMap(n =>
      [...(takenBy.get(n) ?? [])].filter(id => id !== masterId && id !== itemId)
    );
    if (others.length > 0) {
      skipped.push({
        key,
        reason: `another live row already carries the name ${JSON.stringify(to)}`,
      });
      continue;
    }
    const masterDone = masterName === to;
    const itemTo = itemNameOf(to);
    const itemDone = itemName === itemTo;
    if (masterDone && itemDone) {
      skipped.push({ key, reason: 'already named' });
      continue;
    }
    const claimedBy = plannedNames.get(to);
    if (claimedBy !== undefined) {
      skipped.push({
        key,
        reason: `the same plan already gives the name ${JSON.stringify(to)} to ${claimedBy}`,
      });
      continue;
    }
    // The Item goes first: a run that stops between the two writes leaves the master unchanged, so
    // a rerun plans both again (Item already named, master next).
    if (!itemDone) {
      const backers = mastersOnItem.get(itemId) ?? new Set<string>();
      if (backers.size !== 1 || !backers.has(masterId)) {
        notes.push(
          `${key}: Item ${itemKey} is not backed by this master alone (${backers.size} live master(s)), so its name is left alone`
        );
      } else if (itemName !== itemNameOf(masterName)) {
        notes.push(
          `${key}: Item name ${JSON.stringify(itemName)} is not the master's ${JSON.stringify(masterName)}, so it is left alone`
        );
      } else {
        writes.push({ table: 'items', id: itemId, key, from: itemName, to: itemTo });
      }
    }
    if (!masterDone)
      writes.push({ table: 'master_products', id: masterId, key, from: masterName, to });
    plannedNames.set(to, key);
  }
  return { writes, skipped: await withRenamedKeys(supabase, skipped), notes };
}

/** A skip for a key no master holds says what the key became, when a re-key renamed it (DOS/Rate#3652). */
const NO_MASTER_REASONS = [
  'no master with this model key',
  'not a seed model key',
  'not a place or product master',
];

async function withRenamedKeys(supabase: unknown, skipped: NameSkip[]): Promise<NameSkip[]> {
  const stale = skipped.filter(s => NO_MASTER_REASONS.some(r => s.reason.startsWith(r)));
  if (stale.length === 0) return skipped;
  const renamed = await findRenamedKeys(
    supabase as RateSupabaseClient,
    stale.map(s => s.key)
  );
  if (renamed.size === 0) return skipped;
  return skipped.map(s => {
    const live = renamed.get(s.key);
    return live && live.length > 0 && stale.includes(s)
      ? {
          key: s.key,
          reason: `no master with this model key: it was renamed to ${live.join(', ')}; use that key`,
          renamedTo: live,
        }
      : s;
  });
}

/* -------------------------------------------------------------------------- */
/* Revert                                                                      */
/* -------------------------------------------------------------------------- */

const MAX_SNAPSHOT_ROWS = 100;
const MAX_SNAPSHOT_CHARS = 1_000_000;
export const MAX_SNAPSHOT_FILE_BYTES = MAX_SNAPSHOT_CHARS;
const MAX_ID_LENGTH = 100;

/** Reads a snapshot this job wrote. Anything that is not exactly that shape is refused. */
export function parseNameSnapshot(text: string): NameWrite[] {
  if (
    typeof text !== 'string' ||
    text.length === 0 ||
    text.length > MAX_SNAPSHOT_CHARS ||
    Buffer.byteLength(text, 'utf8') > MAX_SNAPSHOT_FILE_BYTES
  ) {
    throw new Error('the snapshot is empty or too large');
  }
  if (hasLoneSurrogate(text)) {
    throw new Error('the snapshot contains lone UTF-16 surrogates');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('the snapshot is not valid JSON');
  }
  if (!isPlainRecord(parsed)) {
    throw new Error('the file is not a set-names-from-seeds snapshot');
  }
  const unsafeRootKey = hasUnsafeOwnKey(parsed);
  if (unsafeRootKey === OWN_PROP_THREW || unsafeRootKey) {
    throw new Error('the snapshot contains an unsafe property key');
  }
  if (hasLoneSurrogateInOwnRecord(parsed)) {
    throw new Error('the snapshot contains lone UTF-16 surrogates');
  }
  if (readOwnString(parsed, 'job') !== 'set-names-from-seeds') {
    throw new Error('the file is not a set-names-from-seeds snapshot');
  }
  const rawRows = ownProp(parsed, 'rows');
  if (!Array.isArray(rawRows) || rawRows.length === 0 || rawRows.length > MAX_SNAPSHOT_ROWS) {
    throw new Error(`the snapshot needs 1 to ${MAX_SNAPSHOT_ROWS} rows`);
  }
  const seen = new Set<string>();
  const rows: NameWrite[] = [];
  for (const [i, raw] of rawRows.entries()) {
    const where = `snapshot row ${i + 1}`;
    if (!isPlainRecord(raw)) throw new Error(`${where} is not an object`);
    const unsafeRowKey = hasUnsafeOwnKey(raw);
    if (unsafeRowKey === OWN_PROP_THREW || unsafeRowKey) {
      throw new Error(`${where} contains an unsafe property key`);
    }
    if (hasLoneSurrogateInOwnRecord(raw)) {
      throw new Error(`${where} contains lone UTF-16 surrogates`);
    }
    const table = readOwnString(raw, 'table');
    if (table !== 'master_products' && table !== 'items') {
      throw new Error(`${where} has an unknown table`);
    }
    const id = readOwnString(raw, 'id');
    if (id === null || id === '' || id.length > MAX_ID_LENGTH) {
      throw new Error(`${where} has no usable id`);
    }
    const key = readOwnString(raw, 'key');
    if (key === null || !MODEL_KEY_PATTERN.test(key) || key.length > 200) {
      throw new Error(`${where} has no usable model key`);
    }
    const from = readOwnString(raw, 'from');
    const to = readOwnString(raw, 'to');
    if (from === null || to === null || from === '' || to === '' || from === to) {
      throw new Error(`${where} has no usable names`);
    }
    if (from.length > MAX_SNAPSHOT_NAME_LENGTH || to.length > MAX_SNAPSHOT_NAME_LENGTH) {
      throw new Error(`${where} has a name over ${MAX_SNAPSHOT_NAME_LENGTH} characters`);
    }
    const restore = ownProp(raw, 'restore');
    if (!isPlainRecord(restore)) {
      throw new Error(`${where} restore name does not match its old name`);
    }
    const unsafeRestoreKey = hasUnsafeOwnKey(restore);
    if (unsafeRestoreKey === OWN_PROP_THREW || unsafeRestoreKey) {
      throw new Error(`${where} restore contains an unsafe property key`);
    }
    if (hasLoneSurrogateInOwnRecord(restore)) {
      throw new Error(`${where} restore contains lone UTF-16 surrogates`);
    }
    if (readOwnString(restore, 'name') !== from) {
      throw new Error(`${where} restore name does not match its old name`);
    }
    if (seen.has(`${table}:${id}`)) throw new Error(`${where} repeats ${table} ${id}`);
    seen.add(`${table}:${id}`);
    rows.push({ table, id, key, from, to });
  }
  return rows;
}

/**
 * Plans the revert of a snapshot: a row goes back to its old name only while it still carries the
 * new name this job gave it. A row at the old name already (a failed run never wrote it) or at any
 * other name (edited since) is skipped. Rows are undone in the reverse of the order they were written.
 */
export async function planRevert(
  supabase: RateSupabaseClient,
  rows: readonly NameWrite[]
): Promise<NamePlan> {
  const writes: NameWrite[] = [];
  const skipped: NameSkip[] = [];
  const current = new Map<string, string | null>();
  for (const table of ['master_products', 'items'] as const) {
    const ids = rows.filter(r => r.table === table).map(r => r.id);
    if (ids.length === 0) continue;
    for (const row of await readChunked(supabase, table, table, 'id, name', 'id', ids)) {
      const id = readOwnString(row, 'id');
      if (id !== null) current.set(`${table}:${id}`, readOwnString(row, 'name'));
    }
  }
  for (const r of [...rows].reverse()) {
    const label = `${r.table} ${r.key}`;
    const name = current.get(`${r.table}:${r.id}`);
    if (name === undefined) skipped.push({ key: label, reason: `row ${r.id} not found` });
    else if (name === r.to) writes.push({ ...r, from: r.to, to: r.from });
    else if (name === r.from) {
      skipped.push({ key: label, reason: 'already at the old name (never written or reverted)' });
    } else {
      skipped.push({
        key: label,
        reason: `the name is now ${JSON.stringify(name)}, not ${JSON.stringify(r.to)}: left alone`,
      });
    }
  }
  return { writes, skipped, notes: [] };
}

/* -------------------------------------------------------------------------- */
/* Snapshot                                                                    */
/* -------------------------------------------------------------------------- */

export interface NameSnapshot {
  readonly job: 'set-names-from-seeds';
  readonly createdAt: string;
  readonly rows: ReadonlyArray<NameWrite & { readonly restore: { readonly name: string } }>;
}

export type SnapshotWriter = (snapshot: NameSnapshot) => Promise<string>;

export function buildNameSnapshot(plan: NamePlan, now: Date = new Date()): NameSnapshot {
  if (!safeIsValidDate(now)) {
    throw new Error('snapshot timestamp must be a valid Date');
  }
  return {
    job: 'set-names-from-seeds',
    createdAt: now.toISOString(),
    rows: plan.writes.map(w => ({ ...w, restore: { name: w.from } })),
  };
}

export function snapshotFileName(now: Date): string {
  if (!safeIsValidDate(now)) {
    throw new Error('snapshot timestamp must be a valid Date');
  }
  return `set-names-from-seeds-${now.toISOString().replace(/[:.]/g, '-')}.json`;
}

export interface FileSnapshotWriterDeps {
  readonly mkdirFn?: typeof mkdir;
  readonly writeFileFn?: typeof writeFile;
  readonly openFn?: typeof open;
  readonly lstatFn?: typeof lstat;
  readonly realpathFn?: typeof realpath;
}

export interface SnapshotReadDeps {
  readonly openFn?: typeof open;
  readonly lstatFn?: typeof lstat;
  readonly realpathFn?: typeof realpath;
}

function readOptionalDep<T extends (...args: never[]) => unknown>(
  deps: Record<string, unknown>,
  key: string,
  owner: string
): T | undefined {
  const val = readOwnPropStrict(deps, key);
  if (val === OWN_PROP_THREW) {
    throw new Error(`${owner} deps.${key} could not be read`);
  }
  if (val === undefined) return undefined;
  if (typeof val !== 'function') {
    throw new Error(`${owner} deps.${key} must be a function`);
  }
  return val as T;
}

/**
 * Reads a snapshot file from disk via symlink-free parent validation, regular-file `lstat` check,
 * `O_RDONLY | O_NOFOLLOW` open, `fstat` regular-file/size check, and bounded chunked read.
 */
export async function readSnapshotFileBounded(
  filePath: string,
  deps?: SnapshotReadDeps
): Promise<string> {
  const safePath = validateSafePathArg(filePath, '--revert');
  let openFn = open;
  let lstatFn = lstat;
  let realpathFn = realpath;
  if (deps !== undefined) {
    if (!isPlainEnvelope(deps)) {
      throw new Error('readSnapshotFileBounded deps must be a plain object');
    }
    openFn = readOptionalDep<typeof open>(deps, 'openFn', 'readSnapshotFileBounded') ?? open;
    lstatFn = readOptionalDep<typeof lstat>(deps, 'lstatFn', 'readSnapshotFileBounded') ?? lstat;
    realpathFn =
      readOptionalDep<typeof realpath>(deps, 'realpathFn', 'readSnapshotFileBounded') ?? realpath;
  }
  const resolvedPath = path.resolve(safePath);
  await assertNoSymlinkPath(path.dirname(resolvedPath), lstatFn, realpathFn, 'snapshot directory');
  const st = await lstatFn(resolvedPath);
  if (st.isSymbolicLink()) {
    throw new Error(`snapshot file must not be a symbolic link: ${safePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`snapshot file is not a regular file: ${safePath}`);
  }
  if (!Number.isSafeInteger(st.size) || st.size < 0 || st.size > MAX_SNAPSHOT_FILE_BYTES) {
    throw new Error(
      `snapshot file exceeds maximum allowed size (${st.size} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
    );
  }
  return readRegularFileUtf8NoFollow(
    resolvedPath,
    MAX_SNAPSHOT_FILE_BYTES,
    'snapshot file',
    openFn
  );
}

/**
 * Writes `<dir>/set-names-from-seeds-<timestamp>.json` (never overwrites, mode 0o600,
 * symlink-safe, size-bounded), then reads it back via bounded `O_NOFOLLOW` reader and compares:
 * a snapshot that is not on disk and intact is the same as no snapshot.
 */
export function createFileSnapshotWriter(
  dir: string = DEFAULT_SNAPSHOT_DIR,
  deps?: FileSnapshotWriterDeps
): SnapshotWriter {
  const safeDir = validateSafePathArg(dir, 'snapshotDir');
  const resolvedDir = path.resolve(safeDir);
  let mkdirFn = mkdir;
  let writeFileFn = writeFile;
  let openFn = open;
  let lstatFn = lstat;
  let realpathFn = realpath;
  if (deps !== undefined) {
    if (!isPlainEnvelope(deps)) {
      throw new Error('createFileSnapshotWriter deps must be a plain object');
    }
    mkdirFn = readOptionalDep<typeof mkdir>(deps, 'mkdirFn', 'createFileSnapshotWriter') ?? mkdir;
    writeFileFn =
      readOptionalDep<typeof writeFile>(deps, 'writeFileFn', 'createFileSnapshotWriter') ??
      writeFile;
    openFn = readOptionalDep<typeof open>(deps, 'openFn', 'createFileSnapshotWriter') ?? open;
    lstatFn = readOptionalDep<typeof lstat>(deps, 'lstatFn', 'createFileSnapshotWriter') ?? lstat;
    realpathFn =
      readOptionalDep<typeof realpath>(deps, 'realpathFn', 'createFileSnapshotWriter') ?? realpath;
  }

  return async snapshot => {
    if (!isPlainEnvelope(snapshot)) {
      throw new Error('snapshot must be a plain object');
    }
    const unsafeKey = hasUnsafeOwnKey(snapshot);
    if (unsafeKey === OWN_PROP_THREW || unsafeKey) {
      throw new Error('snapshot contains an unsafe property key');
    }
    const rawCreatedAt = readOwnPropStrict(snapshot, 'createdAt');
    if (rawCreatedAt === OWN_PROP_THREW) {
      throw new Error('snapshot createdAt getter threw');
    }
    const createdAt = validateSnapshotCreatedAt(rawCreatedAt);
    const filename = snapshotFileName(new Date(createdAt));
    if (path.basename(filename) !== filename || filename.includes('..') || /[\\/]/.test(filename)) {
      throw new Error(
        `snapshot createdAt produces an unsafe filename: ${JSON.stringify(createdAt)}`
      );
    }
    const file = path.resolve(resolvedDir, filename);
    const rel = path.relative(resolvedDir, file);
    if (
      path.dirname(file) !== resolvedDir ||
      !rel ||
      rel === '.' ||
      rel === '..' ||
      rel !== filename ||
      rel.startsWith(`..${path.sep}`) ||
      rel.includes(path.sep) ||
      rel.includes('/') ||
      rel.includes('\\') ||
      path.isAbsolute(rel)
    ) {
      throw new Error(`snapshot path escapes snapshot directory: ${filename}`);
    }
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(snapshot, null, 2);
    } catch (err) {
      throw new Error(`snapshot could not be serialized: ${safeErrorMessage(err)}`);
    }
    if (typeof serialized !== 'string') {
      throw new Error('snapshot could not be serialized');
    }
    const text = `${serialized}\n`;
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > MAX_SNAPSHOT_FILE_BYTES) {
      throw new Error(
        `snapshot exceeds maximum allowed size (${byteLength} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
      );
    }
    await assertNoSymlinkPath(resolvedDir, lstatFn, realpathFn, 'snapshot directory');
    await mkdirFn(resolvedDir, { recursive: true, mode: 0o700 });
    await assertNoSymlinkPath(resolvedDir, lstatFn, realpathFn, 'snapshot directory');
    const dirStat = await lstatFn(resolvedDir);
    const allowedRootSymlink =
      dirStat.isSymbolicLink() && (await isAllowedSystemRootSymlink(resolvedDir, 0, realpathFn));
    if (!allowedRootSymlink && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
      throw new Error('snapshot directory must be a real directory, not a symbolic link');
    }
    let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      existingStat = await lstatFn(file);
    } catch (err) {
      if (!isErrnoCode(err, 'ENOENT')) {
        throw err;
      }
    }
    if (existingStat !== null && existingStat.isSymbolicLink()) {
      throw new Error(`snapshot ${file} must not be a symbolic link`);
    }
    await writeFileFn(file, text, { flag: 'wx', mode: 0o600, encoding: 'utf8' });
    const fileStat = await lstatFn(file);
    if (fileStat.isSymbolicLink()) {
      throw new Error(`snapshot ${file} must not be a symbolic link`);
    }
    if (!fileStat.isFile()) {
      throw new Error(`snapshot ${file} is not a regular file`);
    }
    const back = await readRegularFileUtf8NoFollow(
      file,
      MAX_SNAPSHOT_FILE_BYTES,
      'snapshot',
      openFn
    );
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

/* -------------------------------------------------------------------------- */
/* Run                                                                         */
/* -------------------------------------------------------------------------- */

export interface SetNamesResult {
  readonly plan: NamePlan;
  readonly written: number;
  readonly snapshotPath: string | null;
}

async function updateRows(
  supabase: unknown,
  table: string,
  values: Record<string, unknown>,
  conditions: ReadonlyArray<readonly [string, string]>,
  returning: string,
  expectedId: string
): Promise<number> {
  let q: unknown = callClientMethod(callClientMethod(supabase, 'from', table), 'update', values);
  for (const [column, value] of conditions) q = callClientMethod(q, 'eq', column, value);
  q = callClientMethod(q, 'select', returning);
  const { raw } = await awaitQueryResult(q);
  const { data, errorMessage } = readSupabaseResponse(raw);
  if (errorMessage !== null) throw new Error(errorMessage);
  if (!safeIsArray(data)) {
    const desc = data === null ? 'null' : typeof data;
    throw new Error(`PostgREST returned non-array update data (${desc})`);
  }
  let rawLength: unknown;
  try {
    rawLength = data.length;
  } catch {
    throw new Error('PostgREST returned unreadable update response');
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    throw new Error('PostgREST returned unreadable update response');
  }
  if (rawLength === 0) return 0;
  if (rawLength > 1) {
    throw new Error(`PostgREST update returned ${rawLength} rows, expected at most 1`);
  }
  let hasZero: boolean;
  try {
    hasZero = Object.prototype.hasOwnProperty.call(data, 0);
  } catch {
    throw new Error('PostgREST returned unreadable update row');
  }
  if (!hasZero) {
    throw new Error('PostgREST returned sparse update response');
  }
  let updatedRow: unknown;
  try {
    updatedRow = data[0];
  } catch {
    throw new Error('PostgREST returned unreadable update row');
  }
  if (!isPlainEnvelope(updatedRow)) {
    throw new Error('PostgREST returned malformed update row');
  }
  const returnedId = readOwnPropStrict(updatedRow, 'id');
  if (returnedId === OWN_PROP_THREW) {
    throw new Error('PostgREST update row id getter threw');
  }
  if (returnedId !== expectedId) {
    const returnedDesc =
      typeof returnedId === 'string'
        ? JSON.stringify(returnedId)
        : returnedId === null
          ? 'null'
          : typeof returnedId === 'number'
            ? String(returnedId)
            : typeof returnedId;
    throw new Error(
      `PostgREST update returned mismatched row id ${returnedDesc}, expected ${JSON.stringify(expectedId)}`
    );
  }
  return 1;
}

export async function setNamesFromSeedsWith(
  supabase: RateSupabaseClient,
  args: SetNamesArgs,
  writeSnapshot?: SnapshotWriter,
  seedNames: ReadonlyMap<string, string> = seedNamesByKey(),
  readSnapshotFile?: (file: string) => Promise<string>
): Promise<SetNamesResult> {
  if (!isPlainEnvelope(args)) {
    throw new Error('setNamesFromSeedsWith requires a plain args object');
  }
  const rawApply = readOwnPropStrict(args, 'apply');
  if (rawApply === OWN_PROP_THREW || typeof rawApply !== 'boolean') {
    throw new Error('setNamesFromSeedsWith requires args.apply');
  }
  const apply = rawApply;

  const rawRevert = readOwnPropStrict(args, 'revert');
  if (rawRevert === OWN_PROP_THREW) {
    throw new Error('setNamesFromSeedsWith received unreadable args.revert');
  }
  if (
    rawRevert !== undefined &&
    (typeof rawRevert !== 'string' ||
      rawRevert.trim() === '' ||
      rawRevert.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(rawRevert) ||
      hasLoneSurrogate(rawRevert) ||
      hasPathTraversal(rawRevert))
  ) {
    throw new Error(
      `setNamesFromSeedsWith requires args.revert to be a non-empty string of at most ${MAX_PATH_ARG_LENGTH} characters without control characters, lone surrogates, or path traversal`
    );
  }
  const revert = rawRevert;

  const rawCleanNames = readOwnPropStrict(args, 'cleanNames');
  if (
    rawCleanNames === OWN_PROP_THREW ||
    (rawCleanNames !== undefined && typeof rawCleanNames !== 'boolean')
  ) {
    throw new Error('setNamesFromSeedsWith requires args.cleanNames to be a boolean');
  }
  const cleanNames = rawCleanNames === true;

  const rawStrictKeys = readOwnPropStrict(args, 'strictKeys');
  if (
    rawStrictKeys === OWN_PROP_THREW ||
    (rawStrictKeys !== undefined && typeof rawStrictKeys !== 'boolean')
  ) {
    throw new Error('setNamesFromSeedsWith requires args.strictKeys to be a boolean');
  }
  const strictKeys = rawStrictKeys === true;

  const rawExpect = readOwnPropStrict(args, 'expect');
  if (rawExpect === OWN_PROP_THREW) {
    throw new Error('setNamesFromSeedsWith received unreadable args.expect');
  }
  if (
    rawExpect !== undefined &&
    (typeof rawExpect !== 'number' ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0 ||
      Object.is(rawExpect, -0))
  ) {
    throw new Error('setNamesFromSeedsWith requires args.expect to be a non-negative safe integer');
  }
  const expect = rawExpect;

  const rawSnapshotDir = readOwnPropStrict(args, 'snapshotDir');
  if (rawSnapshotDir === OWN_PROP_THREW) {
    throw new Error('setNamesFromSeedsWith received unreadable args.snapshotDir');
  }
  if (
    rawSnapshotDir !== undefined &&
    (typeof rawSnapshotDir !== 'string' ||
      rawSnapshotDir.trim() === '' ||
      rawSnapshotDir.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(rawSnapshotDir) ||
      hasLoneSurrogate(rawSnapshotDir) ||
      hasPathTraversal(rawSnapshotDir))
  ) {
    throw new Error(
      `setNamesFromSeedsWith requires args.snapshotDir to be a non-empty string of at most ${MAX_PATH_ARG_LENGTH} characters without control characters, lone surrogates, or path traversal`
    );
  }
  const snapshotDir = rawSnapshotDir;

  const rawKeys = readOwnPropStrict(args, 'keys');
  if (rawKeys === OWN_PROP_THREW) {
    throw new Error('setNamesFromSeedsWith received unreadable args.keys');
  }
  const keys =
    revert !== undefined && rawKeys === undefined
      ? []
      : readStrictStringArray(rawKeys, 'args.keys');

  const resolvedWriteSnapshot: SnapshotWriter =
    writeSnapshot === undefined ? createFileSnapshotWriter(snapshotDir) : writeSnapshot;
  if (typeof resolvedWriteSnapshot !== 'function') {
    throw new Error('setNamesFromSeedsWith requires a snapshot writer');
  }
  if (readSnapshotFile !== undefined && typeof readSnapshotFile !== 'function') {
    throw new Error('setNamesFromSeedsWith requires a snapshot reader');
  }

  const safeArgs: SetNamesArgs = {
    keys,
    ...(revert !== undefined ? { revert } : {}),
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    ...(cleanNames ? { cleanNames: true } : {}),
    ...(strictKeys ? { strictKeys: true } : {}),
  };

  let plan: NamePlan;
  if (revert !== undefined) {
    let text: string;
    try {
      text =
        readSnapshotFile === undefined
          ? await readSnapshotFileBounded(revert)
          : await readSnapshotFile(path.resolve(revert));
    } catch (err) {
      throw new Error(`Cannot read the snapshot ${revert}: ${safeErrorMessage(err)}`);
    }
    plan = await planRevert(supabase, parseNameSnapshot(text));
  } else {
    plan = await planNames(
      supabase,
      safeArgs,
      cleanNames ? await cleanedNamesByKey(supabase, keys) : seedNames
    );
  }
  if (strictKeys && revert === undefined) {
    const unknown = plan.skipped
      .filter(
        s =>
          s.reason.startsWith('no master with this model key') ||
          s.reason.startsWith('not a seed model key') ||
          s.reason.startsWith('not a place or product master')
      )
      .map(s => (s.renamedTo ? `${s.key} (renamed to ${s.renamedTo.join(', ')})` : s.key));
    if (unknown.length > 0) {
      throw new Error(`--only names no seed master: ${unknown.join(', ')}`);
    }
  }
  for (const w of plan.writes) {
    logger.info(
      'names.plan',
      `${w.key}: ${w.table} ${JSON.stringify(w.from)} -> ${JSON.stringify(w.to)}`,
      { id: w.id }
    );
  }
  for (const note of plan.notes) logger.info('names.note', note);
  if (revert === undefined) {
    const pin = onlyHint([...new Set(plan.writes.map(w => w.key))]);
    if (pin !== null) logger.info('names.only', `To pin this plan: ${pin}`);
  }
  for (const s of plan.skipped) {
    logger.info('names.skip', `${s.key}: skipped, ${s.reason}`, { key: s.key });
  }
  const matches = expect === undefined ? undefined : plan.writes.length === expect;
  logger.info(
    'names.summary',
    `Plan [mode=${apply ? 'APPLY' : 'DRY-RUN'}${revert === undefined ? '' : ', REVERT'}]: ${plan.writes.length} row(s) renamed${revert === undefined ? ` for ${keys.length} key(s)` : ''}, ${plan.skipped.length} skipped${expect === undefined ? '' : `, expected ${expect}${matches ? '' : ' (MISMATCH)'}`}`,
    { rows: plan.writes.length, skipped: plan.skipped.length, expect }
  );
  if (matches === false) {
    throw new Error(
      `--expect ${String(expect)} does not match the plan (${plan.writes.length} row(s)): nothing written`
    );
  }
  if (!apply || plan.writes.length === 0) return { plan, written: 0, snapshotPath: null };

  const snapshot = buildNameSnapshot(plan);
  parseNameSnapshot(JSON.stringify(snapshot));

  const snapshotPath = await resolvedWriteSnapshot(snapshot);
  logger.info('names.snapshot', `Snapshot written: ${snapshotPath}`);

  let written = 0;
  for (const w of plan.writes) {
    const before = `${written} written before it`;
    let rows: number;
    try {
      rows = await updateRows(
        supabase,
        w.table,
        { name: w.to },
        [
          ['id', w.id],
          ['name', w.from],
        ],
        'id',
        w.id
      );
    } catch (err) {
      throw new Error(`Renaming ${w.table} ${w.key} failed: ${safeErrorMessage(err)} (${before})`);
    }
    if (rows !== 1) {
      throw new Error(
        `${w.table} ${w.key} changed since the read (${rows} row(s) updated, expected 1): stopped (${before})`
      );
    }
    written += 1;
    logger.info('names.written', `${w.key}: ${w.table} is now ${JSON.stringify(w.to)}`, {
      id: w.id,
    });
  }
  return { plan, written, snapshotPath };
}

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<RateSupabaseClient> {
  if (typeof env !== 'object' || env === null || safeIsArray(env)) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const rawUrl =
    readEnvString(env, 'SUPABASE_URL') || readEnvString(env, 'NEXT_PUBLIC_SUPABASE_URL');
  const rawKey = readEnvString(env, 'SUPABASE_SECRET_KEY') || readEnvString(env, 'SUPABASE_KEY');
  const trimmedUrl = rawUrl.trim();
  const key = rawKey.trim();
  if (
    !trimmedUrl ||
    rawUrl.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(rawUrl) ||
    hasLoneSurrogate(rawUrl) ||
    !key ||
    rawKey.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(rawKey) ||
    hasLoneSurrogate(rawKey)
  ) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url, host } = resolveBackfillSupabaseTarget(trimmedUrl);
  logger.info('names.target', `Database host: ${host}`);
  const { createClient } = await import('@supabase/supabase-js');
  return scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
}

function readEntryArgv1(argv: unknown): string | null {
  if (!safeIsArray(argv)) return null;
  try {
    if (!Object.prototype.hasOwnProperty.call(argv, 1)) return null;
    const desc = Object.getOwnPropertyDescriptor(argv, 1);
    if (!desc) return null;
    if (
      (Object.prototype.hasOwnProperty.call(desc, 'get') ||
        Object.prototype.hasOwnProperty.call(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return null;
    }
    const value = (argv as unknown[])[1];
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(value) ||
      hasLoneSurrogate(value)
    ) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

export function isDirectExecution(...args: [argv?: unknown, moduleUrl?: unknown]): boolean {
  const argv =
    args.length >= 1 ? args[0] : typeof process !== 'undefined' ? process.argv : undefined;
  const moduleUrl = args.length >= 2 ? args[1] : import.meta.url;
  const entryArg = readEntryArgv1(argv);
  if (entryArg === null) return false;
  if (
    typeof moduleUrl !== 'string' ||
    !moduleUrl.startsWith('file://') ||
    moduleUrl.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(moduleUrl) ||
    hasLoneSurrogate(moduleUrl)
  ) {
    return false;
  }
  try {
    const resolved = path.resolve(entryArg);
    const realEntry = realpathSync(resolved);
    const realModule = realpathSync(fileURLToPath(moduleUrl));
    return realEntry === realModule;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    const args = parseSetNamesArgs(rawArgv.slice(2));
    await setNamesFromSeedsWith(await createRateSupabaseClientFromEnv(process.env), args);
  })().catch((err: unknown) => {
    logger.error('names.fatal', `Set names from seeds failed: ${safeErrorMessage(err)}`);
    process.exit(1);
  });
}
