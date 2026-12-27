/**
 * Rewrites dead cellphones.com.vn image paths in master, Item and listing pictures
 * (DOS/Rate#3163, root cause of DOS/Rate#3159).
 *
 * cellphones.com.vn moved its image files from `/media/catalog/product/<file>` to
 * `/x/media/catalog/product/<file>`. A stored URL on the old path answers 404, and so does the
 * `/x/media//<file>` spelling the product page's og:image uses (double slash). The job rewrites both
 * dead shapes to `https://cdn2.cellphones.com.vn/x/media/catalog/product/<file>` in
 * `master_products.thumbnail`, `master_products.images`, `items.thumbnail`, `items.images` and
 * `products.images`.
 *
 * - A URL is rewritten only when the old one does not probe as a working image and the new one probes
 *   as one (HTTP 200 and an image content type). When both fail (or the new one answers anything but
 *   `ok`) the URL stays as it is and the dry run says why. A URL that already works
 *   (for example `/200x/media/catalog/product/...`) or is on any other shape is never touched.
 * - Only the columns that change are written, so a row with another odd column is not blocked by it.
 *   Each update repeats `id` and the old value of every column it writes as a condition and must change
 *   exactly one row, so a row edited since the read stops the run (and says how many were written).
 * - Dry run is the default and prints counts per table: rows with a cellphones URL, rows to write,
 *   URLs rewritten, URLs left alone and why. `--apply --expect <n>`: n is the number of rows written
 *   (masters, Items and listings); the job stops before any write unless it matches.
 * - Before the first write the job writes a JSON snapshot (`<dir>/rewrite-cellphones-image-path-<timestamp>.json`,
 *   default dir `purge-backup`, `--snapshot-dir` overrides), reads it back and compares it; when it
 *   cannot be written and verified nothing is changed.
 * - Idempotent: after a run no row holds a rewritable shape, so a second run writes nothing.
 * - `--revert <snapshot>` (dry run by default, then `--apply --expect <n>`) puts the old values of a
 *   snapshot this job wrote back, only while every column it wrote still has the new value; it writes its
 *   own snapshot first, so a revert can be undone too.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/rewrite-cellphones-image-path.ts
 *   pnpm exec tsx src/shopee/jobs/rewrite-cellphones-image-path.ts --apply --expect <n> [--plan-hash <sha256-hex>] [--snapshot-dir <dir>]
 *   ... --only <table:id,...>   Plans only these rows (the dry run prints the list to paste); a row that does not exist fails. Not with --revert.
 *   pnpm exec tsx src/shopee/jobs/rewrite-cellphones-image-path.ts --revert <snapshot.json> [--apply --expect <n> [--plan-hash <sha256-hex>]]
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { probeImageUrlDetailed, type ImageProbe, type ImageProbeDetail } from '../image-probe.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { assertOnlyKnown, normalizeOnlyList, onlyHint, parseOnlyList } from '../only-filter.js';
import { assertPlanHashMatch, computePlanHash, parsePlanHash } from '../plan-hash.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('RewriteCellphonesImagePathJob');
const JOB_NAME = 'rewrite-cellphones-image-path';
const CDN_HOST = 'cdn2.cellphones.com.vn';
const NEW_PREFIX = `https://${CDN_HOST}/x/media/catalog/product/`;
const MAX_CLI_ARG_LENGTH = 65_536;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_SNAPSHOT_CREATED_AT_LENGTH = 128;
const MAX_URL_LENGTH = 500;
const MAX_ARRAY_ITEMS = 200;
const MAX_ROWS = 5000;
const MAX_DISTINCT_URLS = 3000;
const MAX_SNAPSHOT_ROWS = 5000;
export const MAX_SNAPSHOT_CHARS = 8_000_000;
const MAX_ID_LENGTH = 100;
const PAGE_SIZE = 500;
/** Hard upper bound on offset pages per table (allows bounded overlap while preventing runaway paging). */
export const MAX_REWRITE_PAGES = Math.ceil(MAX_ROWS / PAGE_SIZE) * 2 + 1;
const IN_CHUNK = 50;
const PROBE_CONCURRENCY = 6;
const DEFAULT_SNAPSHOT_DIR = 'purge-backup';
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const objectHasOwn = Object.hasOwn;
const FILE_PATH_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._%-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._%-]*)*$/;

export type Table = 'master_products' | 'items' | 'products';
const TABLES: readonly Table[] = ['master_products', 'items', 'products'];
/** Masters and Items hold a thumbnail next to the image list; listings hold the list only. */
const hasThumbnail = (table: Table): boolean => table !== 'products';
const columnsOf = (table: Table): string =>
  hasThumbnail(table) ? 'id, images, thumbnail' : 'id, images';
const emptyCounts = (): Record<Table, TableCounts> => ({
  master_products: { scanned: 0, withDeadShape: 0, rows: 0, urls: 0 },
  items: { scanned: 0, withDeadShape: 0, rows: 0, urls: 0 },
  products: { scanned: 0, withDeadShape: 0, rows: 0, urls: 0 },
});

/* -------------------------------------------------------------------------- */
/* The rewrite rule                                                            */
/* -------------------------------------------------------------------------- */

/**
 * The working URL for a URL on one of the two dead shapes, or null for any other URL (working shapes,
 * other hosts, query strings, odd paths): `/media/catalog/product/<f>` and `/x/media//<f>` both become
 * `/x/media/catalog/product/<f>`.
 */
export function rewriteCellphonesUrl(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) return null;
  if (/[\p{Cc}\s\\]/u.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.hostname !== CDN_HOST) return null;
  if (u.username !== '' || u.password !== '' || u.port !== '' || u.search !== '' || u.hash !== '') {
    return null;
  }
  // A bare trailing `?` or `#` leaves search and hash empty but is still not the file's URL.
  if (raw.includes('?') || raw.includes('#')) return null;
  // The raw string must be the URL the parser reads: no percent-escaped dots, no mixed-case host.
  if (raw !== u.href) return null;
  let file: string | null = null;
  const old = '/media/catalog/product/';
  const og = '/x/media//';
  if (u.pathname.startsWith(old)) file = u.pathname.slice(old.length);
  else if (u.pathname.startsWith(og)) file = u.pathname.slice(og.length);
  if (file === null || !FILE_PATH_PATTERN.test(file)) return null;
  if (file.split('/').some(seg => seg === '.' || seg === '..' || seg.includes('..'))) return null;
  return `${NEW_PREFIX}${file}`;
}

/** A URL on one of the two dead shapes, whether or not the file name is one the rule can rewrite. */
const DEAD_SHAPE_RE =
  /^https:\/\/cdn2\.cellphones\.com\.vn\/(?:media\/catalog\/product\/|x\/media\/\/)/;

/* -------------------------------------------------------------------------- */
/* Guards                                                                      */
/* -------------------------------------------------------------------------- */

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
    if (!objectHasOwn(obj, key)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) return OWN_PROP_THREW;
    if (
      (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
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
  return typeof value === 'string' && !/\p{Cc}/u.test(value) && !hasLoneSurrogate(value)
    ? value
    : null;
}

function readEnvString(env: unknown, key: string): string {
  const value = readOwnPropStrict(env, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable ${key} could not be read.`);
  }
  return typeof value === 'string' ? value : '';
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
  label: string
): Promise<string> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(resolvedPath, flags);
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
    if (!Number.isSafeInteger(st.size) || st.size > maxBytes) {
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

function validateSafePathArg(value: unknown, flagName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${flagName} must be a non-empty path`);
  }
  if (value.trim() === '') {
    throw new Error(`${flagName} is empty`);
  }
  if (value.length > MAX_PATH_ARG_LENGTH || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
    throw new Error(
      `${flagName} must be a non-empty path without control characters or lone surrogates (max ${MAX_PATH_ARG_LENGTH} chars)`
    );
  }
  if (value === '..' || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value)) {
    throw new Error(`${flagName} must not contain path traversal segments (..)`);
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

async function readSnapshotFileSafe(filePath: string): Promise<string> {
  const safePath = validateSafePathArg(filePath, '--revert');
  const resolvedPath = path.resolve(safePath);
  await assertNoSymlinkPath(path.dirname(resolvedPath), lstat, realpath, 'snapshot directory');
  const st = await lstat(resolvedPath);
  if (st.isSymbolicLink()) {
    throw new Error(`snapshot file must not be a symbolic link: ${safePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`snapshot file is not a regular file: ${safePath}`);
  }
  if (!Number.isSafeInteger(st.size) || st.size > MAX_SNAPSHOT_CHARS) {
    throw new Error(
      `snapshot file exceeds maximum allowed size (${st.size} bytes > ${MAX_SNAPSHOT_CHARS} bytes)`
    );
  }
  return readRegularFileUtf8NoFollow(resolvedPath, MAX_SNAPSHOT_CHARS, 'snapshot file');
}

function validateOnlyEntries(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  const noun = 'row keys (<table>:<id>)';
  if (!safeIsArray(raw)) {
    throw new Error(`--only needs a comma-separated list of ${noun}`);
  }
  let rawLength: unknown;
  try {
    rawLength = raw.length;
  } catch {
    throw new Error(`--only needs a comma-separated list of ${noun}`);
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength <= 0 ||
    rawLength > MAX_ROWS
  ) {
    throw new Error(`--only needs a comma-separated list of ${noun}`);
  }
  const dense: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const present = hasOwnStrict(raw, String(i));
    if (present === OWN_PROP_THREW || !present) {
      throw new Error(`--only needs a comma-separated list of ${noun}`);
    }
    let item: unknown;
    try {
      item = raw[i];
    } catch {
      throw new Error(`--only needs a comma-separated list of ${noun}`);
    }
    if (typeof item !== 'string' || hasLoneSurrogate(item)) {
      throw new Error(`--only needs a comma-separated list of ${noun}`);
    }
    dense.push(item);
  }
  return normalizeOnlyList(dense, noun);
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

function denseArrayElements(value: unknown, maxItems = MAX_ARRAY_ITEMS): unknown[] {
  if (!safeIsArray(value)) return [];
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const limit = Number.isInteger(rawLength) && rawLength > 0 ? Math.min(rawLength, maxItems) : 0;
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (objectHasOwn(value, i)) out.push(value[i]);
    } catch {
      // Skip elements whose index getter throws.
    }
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
  | { readonly rows: null; readonly errorMessage: string };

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
    return { rows: null, errorMessage };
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

/**
 * Whether a URL can be carried by the array guard and by the snapshot: 1 to 500 characters, no
 * whitespace, control character, quote, backslash, brace or comma. The plan, the guard and the snapshot
 * parser all use this one rule, so a planned row is always one apply can write and revert can read.
 */
export function isCarriableUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_URL_LENGTH &&
    !/[\p{Cc}\s"\\{},]/u.test(value) &&
    !hasLoneSurrogate(value)
  );
}

/** A Postgres text[] literal for `eq` on an array column; only carriable URLs go into it. */
export function pgTextArrayLiteral(values: readonly string[]): string {
  for (const v of values) {
    if (!isCarriableUrl(v))
      throw new Error('an image URL has a character an array guard cannot carry');
  }
  return `{${values.map(v => `"${v}"`).join(',')}}`;
}

/* -------------------------------------------------------------------------- */
/* Arguments                                                                   */
/* -------------------------------------------------------------------------- */

export interface RewriteArgs {
  /** Path of a snapshot this job wrote: puts its old values back. */
  readonly revert?: string;
  readonly apply: boolean;
  readonly expect?: number;
  readonly planHash?: string;
  readonly snapshotDir?: string;
  /**
   * Plans only these rows, each named `<table>:<id>` (`master_products:…`, `items:…`, `products:…`)
   * exactly as the dry run printed them; these rows carry no model_key of their own.
   */
  readonly only?: readonly string[];
}

/** The name a row goes by in `--only`. */
export const rowKey = (table: string, id: string): string => `${table}:${id}`;

export function parseRewriteArgs(argv: readonly string[]): RewriteArgs {
  if (!safeIsArray(argv)) throw new Error('CLI arguments must be an array.');
  let rawLength: unknown;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0) ||
    rawLength > 32
  ) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }
  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const present = hasOwnStrict(argv, String(i));
    if (present === OWN_PROP_THREW) {
      throw new Error('CLI argument could not be read.');
    }
    if (!present) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    let item: unknown;
    try {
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
  let revertRaw: string | undefined;
  let expectRaw: string | undefined;
  let planHashRaw: string | undefined;
  let snapshotDirRaw: string | undefined;
  let onlyRaw: string | undefined;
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
    } else if (arg === '--revert') {
      if (revertRaw !== undefined) throw new Error('--revert is repeated');
      revertRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--only') {
      if (onlyRaw !== undefined) throw new Error('--only is repeated');
      onlyRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--expect') {
      if (expectRaw !== undefined) throw new Error('--expect is repeated');
      expectRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--plan-hash') {
      if (planHashRaw !== undefined) throw new Error('--plan-hash is repeated');
      planHashRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--snapshot-dir') {
      if (snapshotDirRaw !== undefined) throw new Error('--snapshot-dir is repeated');
      snapshotDirRaw = takeValue(arg, i);
      i += 1;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }
  const revert = revertRaw === undefined ? undefined : validateSafePathArg(revertRaw, '--revert');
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
  const planHash = planHashRaw === undefined ? undefined : parsePlanHash(planHashRaw);
  if (apply && expect === undefined) throw new Error('--apply needs --expect');
  if (expect !== undefined && !apply) throw new Error('--expect only goes with --apply');
  if (planHash !== undefined && !apply) throw new Error('--plan-hash only goes with --apply');
  if (snapshotDirRaw !== undefined && !apply) {
    throw new Error('--snapshot-dir only goes with --apply');
  }
  const snapshotDir =
    snapshotDirRaw === undefined
      ? undefined
      : validateSafePathArg(snapshotDirRaw, '--snapshot-dir');
  if (onlyRaw !== undefined && revert !== undefined) {
    throw new Error('--only and --revert cannot be used together');
  }
  const only =
    onlyRaw === undefined ? undefined : parseOnlyList(onlyRaw, 'row keys (<table>:<id>)');
  return {
    ...(revert !== undefined ? { revert } : {}),
    apply,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(planHash !== undefined ? { planHash } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Plan                                                                        */
/* -------------------------------------------------------------------------- */

/** The columns of one row a run changes; a column that stays as it is is absent. */
export interface RowChange {
  readonly table: Table;
  readonly id: string;
  readonly images?: { readonly from: readonly string[]; readonly to: readonly string[] };
  readonly thumbnail?: { readonly from: string; readonly to: string };
}

export interface LeftAlone {
  readonly table: Table;
  readonly id: string;
  readonly url: string;
  readonly reason: string;
}

export interface TableCounts {
  /** Rows read. */
  scanned: number;
  /** Rows that hold a URL on one of the two dead shapes. */
  withDeadShape: number;
  /** Rows written. */
  rows: number;
  /** URLs rewritten (a master thumbnail counts as one). */
  urls: number;
}

export interface RewritePlan {
  readonly changes: RowChange[];
  readonly left: LeftAlone[];
  readonly counts: Record<Table, TableCounts>;
}

interface SourceRow {
  readonly table: Table;
  readonly id: string;
  readonly images: string[];
  readonly thumbnail: string | null;
  /** False when the images column held something the guard cannot carry (not a list of strings, over 200). */
  readonly whole: boolean;
}

function toSourceRow(table: Table, raw: Record<string, unknown>, rowIndex: number): SourceRow {
  const id = readOwnString(raw, 'id');
  if (id === null || id === '' || id.length > MAX_ID_LENGTH) {
    throw new Error(
      `Failed to read ${table}: PostgREST returned a malformed row at index ${rowIndex} (missing or invalid id)`
    );
  }
  const rawImages = ownProp(raw, 'images');
  // A row whose array holds a non-string or a hole is not rewritten: the guard could not carry it.
  // Throwing getters, revoked proxies, or unreadable array lengths fail closed.
  let images: string[] = [];
  let whole = false;
  if (rawImages === null || rawImages === undefined) {
    whole = true;
  } else {
    if (typeof rawImages === 'object') {
      try {
        Object.getPrototypeOf(rawImages);
      } catch {
        throw new Error(
          `Failed to read ${table}: PostgREST returned an unreadable images list for row ${id}`
        );
      }
    }
    if (safeIsArray(rawImages)) {
      let rawLength: unknown;
      try {
        rawLength = rawImages.length;
      } catch {
        throw new Error(
          `Failed to read ${table}: PostgREST returned an unreadable images list for row ${id}`
        );
      }
      if (
        typeof rawLength !== 'number' ||
        !Number.isSafeInteger(rawLength) ||
        rawLength < 0 ||
        Object.is(rawLength, -0)
      ) {
        throw new Error(
          `Failed to read ${table}: PostgREST returned an unreadable images list for row ${id}`
        );
      }
      const isPlainImgList = isPlainArray(rawImages);
      const limit = Math.min(rawLength, MAX_ARRAY_ITEMS);
      const collected: string[] = [];
      let allDenseStrings = isPlainImgList && rawLength <= MAX_ARRAY_ITEMS;
      for (let i = 0; i < limit; i += 1) {
        const hasIndex = hasOwnStrict(rawImages, String(i));
        if (hasIndex === OWN_PROP_THREW) {
          throw new Error(
            `Failed to read ${table}: PostgREST returned an unreadable images element at index ${i} for row ${id}`
          );
        }
        if (!hasIndex) {
          allDenseStrings = false;
          continue;
        }
        let elem: unknown;
        try {
          elem = rawImages[i];
        } catch {
          throw new Error(
            `Failed to read ${table}: PostgREST returned an unreadable images element at index ${i} for row ${id}`
          );
        }
        if (typeof elem === 'string') {
          collected.push(elem);
        } else {
          allDenseStrings = false;
        }
      }
      whole = allDenseStrings;
      images = whole ? collected : [];
    }
  }
  const thumb = hasThumbnail(table) ? ownProp(raw, 'thumbnail') : null;
  if (thumb !== null && thumb !== undefined && typeof thumb !== 'string') {
    throw new Error(
      `Failed to read ${table}: PostgREST returned a malformed thumbnail for row ${id}`
    );
  }
  return {
    table,
    id,
    images,
    whole,
    thumbnail: typeof thumb === 'string' && thumb.length > 0 ? thumb : null,
  };
}

async function readAllRows(supabase: unknown, table: Table): Promise<SourceRow[]> {
  const columns = columnsOf(table);
  const out: SourceRow[] = [];
  const seen = new Set<string>();
  for (let pageIndex = 0, from = 0; ; pageIndex += 1, from += PAGE_SIZE) {
    if (pageIndex >= MAX_REWRITE_PAGES) {
      throw new Error(
        `Failed to read ${table}: exceeded maximum pagination limit (${MAX_REWRITE_PAGES} pages)`
      );
    }
    let q: unknown = callClientMethod(callClientMethod(supabase, 'from', table), 'select', columns);
    q = callClientMethod(q, 'order', 'id');
    q = callClientMethod(q, 'range', from, from + PAGE_SIZE - 1);
    const { raw } = await awaitQueryResult(q);
    const { rows, errorMessage } = readSupabaseResponse(raw, { maxRows: PAGE_SIZE });
    if (errorMessage !== null) throw new Error(`Failed to read ${table}: ${errorMessage}`);
    const seenInPage = new Set<string>();
    let newlySeen = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const row = toSourceRow(table, rows[i]!, i);
      if (seenInPage.has(row.id)) {
        throw new Error(
          `Failed to read ${table}: PostgREST returned duplicate row id ${row.id} on page ${pageIndex}`
        );
      }
      seenInPage.add(row.id);
      // Offset paging can return a row twice when a row is inserted meanwhile: keep the first.
      if (!seen.has(row.id)) {
        seen.add(row.id);
        out.push(row);
        newlySeen += 1;
      }
    }
    if (out.length > MAX_ROWS) throw new Error(`${table} has more than ${MAX_ROWS} rows`);
    if (rows.length < PAGE_SIZE) return out;
    if (newlySeen === 0) {
      throw new Error(
        `Failed to read ${table}: PostgREST pagination stalled (full page ${pageIndex} yielded 0 new rows)`
      );
    }
  }
}

async function probeOne(probe: ImageProbe, url: string): Promise<ImageProbeDetail> {
  const answer = await probe(url);
  return typeof answer === 'string' ? { verdict: answer } : answer;
}

/**
 * What each distinct URL becomes: a URL on a dead shape whose own probe is not `ok` and whose
 * rewrite probes `ok` gets the rewrite; every other answer is a reason to leave it.
 */
async function decideUrls(
  candidates: ReadonlyMap<string, string>,
  probe: ImageProbe
): Promise<Map<string, { to: string } | { reason: string }>> {
  const urls = [...candidates.keys()];
  if (urls.length > MAX_DISTINCT_URLS) {
    throw new Error(`more than ${MAX_DISTINCT_URLS} distinct URLs to probe`);
  }
  const decisions = new Map<string, { to: string } | { reason: string }>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < urls.length) {
      const url = urls[next++]!;
      const to = candidates.get(url)!;
      const old = await probeOne(probe, url);
      if (old.verdict === 'ok') {
        decisions.set(url, { reason: 'the old URL still works' });
        continue;
      }
      const fresh = await probeOne(probe, to);
      decisions.set(
        url,
        fresh.verdict === 'ok'
          ? { to }
          : {
              reason: `the new URL does not probe ok (${fresh.reason ?? fresh.verdict}); old is ${old.reason ?? old.verdict}`,
            }
      );
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PROBE_CONCURRENCY, urls.length) }, () => worker())
  );
  return decisions;
}

export async function planRewrite(
  supabase: RateSupabaseClient,
  probe: ImageProbe,
  only?: readonly string[]
): Promise<RewritePlan> {
  if (typeof probe !== 'function') throw new Error('planRewrite requires a probe function');
  let rows: SourceRow[] = [];
  for (const table of TABLES) rows.push(...(await readAllRows(supabase, table)));
  if (only !== undefined) {
    assertOnlyKnown(
      only,
      rows.map(r => rowKey(r.table, r.id)),
      'row in master_products, items or products'
    );
    // Pinned run: rows outside the approved set are not probed, planned or counted.
    const onlySet = new Set(only);
    rows = rows.filter(r => onlySet.has(rowKey(r.table, r.id)));
  }
  const candidates = new Map<string, string>();
  for (const r of rows) {
    for (const url of [...r.images, ...(r.thumbnail ? [r.thumbnail] : [])]) {
      const to = rewriteCellphonesUrl(url);
      if (to !== null) candidates.set(url, to);
    }
  }
  const decisions = await decideUrls(candidates, probe);
  const counts = emptyCounts();
  const changes: RowChange[] = [];
  const left: LeftAlone[] = [];
  const mapUrl = (r: SourceRow, url: string): string => {
    const d = decisions.get(url);
    if (d === undefined) {
      if (DEAD_SHAPE_RE.test(url)) {
        left.push({
          table: r.table,
          id: r.id,
          url,
          reason: 'dead shape, but the file name is not in the set the rule rewrites',
        });
      }
      return url;
    }
    if ('to' in d) return d.to;
    left.push({ table: r.table, id: r.id, url, reason: d.reason });
    return url;
  };
  for (const r of rows) {
    counts[r.table].scanned += 1;
    const urls = [...r.images, ...(r.thumbnail ? [r.thumbnail] : [])];
    if (urls.some(u => DEAD_SHAPE_RE.test(u))) counts[r.table].withDeadShape += 1;
    if (!r.whole) {
      if (r.thumbnail !== null && DEAD_SHAPE_RE.test(r.thumbnail)) {
        left.push({
          table: r.table,
          id: r.id,
          url: r.thumbnail,
          reason: 'the images column is not a plain list of at most 200 strings: row left alone',
        });
      }
      continue;
    }
    const mapped = r.images.map(u => mapUrl(r, u));
    const rewrittenImages = mapped.filter((u, i) => u !== r.images[i]).length;
    // The list is deduplicated only when a rewrite happened in it (two shapes of one file collapse).
    const newImages = rewrittenImages > 0 ? [...new Set(mapped)] : r.images;
    const imagesChanged = rewrittenImages > 0;
    const newThumb = r.thumbnail === null ? null : mapUrl(r, r.thumbnail);
    const thumbChanged = r.thumbnail !== null && newThumb !== r.thumbnail;
    if (!imagesChanged && !thumbChanged) continue;
    const change: RowChange = {
      table: r.table,
      id: r.id,
      ...(imagesChanged ? { images: { from: r.images, to: newImages } } : {}),
      ...(thumbChanged ? { thumbnail: { from: r.thumbnail!, to: newThumb! } } : {}),
    };
    // A row apply could not write, or revert could not read back, is never planned.
    const carried = [
      ...(change.images ? [...change.images.from, ...change.images.to] : []),
      ...(change.thumbnail ? [change.thumbnail.from, change.thumbnail.to] : []),
    ];
    if (!carried.every(isCarriableUrl)) {
      left.push({
        table: r.table,
        id: r.id,
        url: '',
        reason:
          'the row holds a URL the array guard or the snapshot cannot carry (space, comma, quote, brace, over 500 characters): row left alone',
      });
      continue;
    }
    changes.push(change);
    counts[r.table].rows += 1;
    counts[r.table].urls += rewrittenImages + (thumbChanged ? 1 : 0);
  }
  return { changes, left, counts };
}

/* -------------------------------------------------------------------------- */
/* Snapshot and revert                                                         */
/* -------------------------------------------------------------------------- */

export interface RewriteSnapshot {
  readonly job: typeof JOB_NAME;
  readonly createdAt: string;
  readonly rows: readonly RowChange[];
}

export type SnapshotWriter = (snapshot: RewriteSnapshot) => Promise<string>;

export function buildSnapshot(
  plan: { changes: readonly RowChange[] },
  now = new Date()
): RewriteSnapshot {
  if (!safeIsValidDate(now)) {
    throw new Error('snapshot timestamp must be a valid Date');
  }
  return { job: JOB_NAME, createdAt: now.toISOString(), rows: plan.changes };
}

export function snapshotFileName(now: Date): string {
  if (!safeIsValidDate(now)) {
    throw new Error('snapshot timestamp must be a valid Date');
  }
  return `${JOB_NAME}-${now.toISOString().replace(/[:.]/g, '-')}.json`;
}

/** Writes the snapshot (never overwrites), reads it back and compares: not intact means no snapshot. */
export function createFileSnapshotWriter(dir: string = DEFAULT_SNAPSHOT_DIR): SnapshotWriter {
  const safeDir = validateSafePathArg(dir, 'snapshotDir');
  const resolvedDir = path.resolve(safeDir);
  return async snapshot => {
    if (!isPlainRecord(snapshot)) {
      throw new Error('snapshot must be a plain object');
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
    const serialized = JSON.stringify(snapshot, null, 2);
    if (typeof serialized !== 'string') {
      throw new Error('snapshot could not be serialized');
    }
    const text = `${serialized}\n`;
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > MAX_SNAPSHOT_CHARS) {
      throw new Error(
        `snapshot exceeds maximum allowed size (${byteLength} bytes > ${MAX_SNAPSHOT_CHARS} bytes)`
      );
    }
    await assertNoSymlinkPath(resolvedDir, lstat, realpath, 'snapshot directory');
    await mkdir(resolvedDir, { recursive: true });
    const dirStat = await lstat(resolvedDir);
    const allowedRootSymlink =
      dirStat.isSymbolicLink() && (await isAllowedSystemRootSymlink(resolvedDir, 0, realpath));
    if (!allowedRootSymlink && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
      throw new Error('snapshot directory must be a real directory, not a symbolic link');
    }
    await writeFile(file, text, { flag: 'wx', mode: 0o600, encoding: 'utf8' });
    const fileStat = await lstat(file);
    if (fileStat.isSymbolicLink()) {
      throw new Error(`snapshot ${file} must not be a symbolic link`);
    }
    if (!fileStat.isFile()) {
      throw new Error(`snapshot ${file} is not a regular file`);
    }
    const back = await readRegularFileUtf8NoFollow(file, MAX_SNAPSHOT_CHARS, 'snapshot');
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

function readUrl(raw: unknown, where: string): string {
  if (!isCarriableUrl(raw)) throw new Error(`${where} has an unusable URL`);
  return raw;
}

function readUrlList(raw: unknown, where: string): string[] {
  if (!safeIsArray(raw) || raw.length > MAX_ARRAY_ITEMS) throw new Error(`${where} is not a list`);
  const items = denseArrayElements(raw, MAX_ARRAY_ITEMS + 1);
  if (items.length !== raw.length) throw new Error(`${where} has a sparse list`);
  return items.map(u => readUrl(u, where));
}

/** Reads a snapshot this job wrote. Anything that is not exactly that shape is refused. */
export function parseSnapshot(text: string): RowChange[] {
  if (
    typeof text !== 'string' ||
    text.length === 0 ||
    text.length > MAX_SNAPSHOT_CHARS ||
    Buffer.byteLength(text, 'utf8') > MAX_SNAPSHOT_CHARS
  ) {
    throw new Error('the snapshot is empty or too large');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('the snapshot is not valid JSON');
  }
  if (!isPlainRecord(parsed) || readOwnString(parsed, 'job') !== JOB_NAME) {
    throw new Error(`the file is not a ${JOB_NAME} snapshot`);
  }
  const rawRows = readOwnPropStrict(parsed, 'rows');
  if (
    rawRows === OWN_PROP_THREW ||
    !safeIsArray(rawRows) ||
    rawRows.length === 0 ||
    rawRows.length > MAX_SNAPSHOT_ROWS
  ) {
    throw new Error(`the snapshot needs 1 to ${MAX_SNAPSHOT_ROWS} rows`);
  }
  const seen = new Set<string>();
  const rows: RowChange[] = [];
  for (const [i, raw] of rawRows.entries()) {
    const where = `snapshot row ${i + 1}`;
    if (!isPlainRecord(raw)) throw new Error(`${where} is not an object`);
    const table = readOwnString(raw, 'table');
    if (table !== 'master_products' && table !== 'items' && table !== 'products') {
      throw new Error(`${where} has an unknown table`);
    }
    const id = readOwnString(raw, 'id');
    if (id === null || id === '' || id.length > MAX_ID_LENGTH) {
      throw new Error(`${where} has no usable id`);
    }
    const rawImages = ownProp(raw, 'images');
    const rawThumb = ownProp(raw, 'thumbnail');
    if (rawImages === undefined && rawThumb === undefined) {
      throw new Error(`${where} changes nothing`);
    }
    let images: RowChange['images'];
    if (rawImages !== undefined) {
      if (!isPlainRecord(rawImages)) throw new Error(`${where} images is not an object`);
      const from = readUrlList(ownProp(rawImages, 'from'), `${where} images.from`);
      const to = readUrlList(ownProp(rawImages, 'to'), `${where} images.to`);
      if (from.length === 0 || to.length === 0) throw new Error(`${where} has an empty image list`);
      if (from.length === to.length && from.every((u, k) => u === to[k])) {
        throw new Error(`${where} images does not change`);
      }
      images = { from, to };
    }
    let thumbnail: RowChange['thumbnail'];
    if (rawThumb !== undefined) {
      if (!hasThumbnail(table)) throw new Error(`${where} has a thumbnail on a listing`);
      if (!isPlainRecord(rawThumb)) throw new Error(`${where} thumbnail is not an object`);
      const from = readUrl(ownProp(rawThumb, 'from'), `${where} thumbnail.from`);
      const to = readUrl(ownProp(rawThumb, 'to'), `${where} thumbnail.to`);
      if (from === to) throw new Error(`${where} thumbnail does not change`);
      thumbnail = { from, to };
    }
    const key = `${table}:${id}`;
    if (seen.has(key)) throw new Error(`${where} repeats ${key}`);
    seen.add(key);
    rows.push({ table, id, ...(images ? { images } : {}), ...(thumbnail ? { thumbnail } : {}) });
  }
  return rows;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((u, i) => u === b[i]);

/** A row goes back only while every column the run wrote still holds the new value. */
export async function planRevert(
  supabase: RateSupabaseClient,
  rows: readonly RowChange[]
): Promise<RewritePlan> {
  const counts = emptyCounts();
  const current = new Map<string, SourceRow>();
  for (const table of TABLES) {
    const ids = rows.filter(r => r.table === table).map(r => r.id);
    const columns = columnsOf(table);
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      let q: unknown = callClientMethod(
        callClientMethod(supabase, 'from', table),
        'select',
        columns
      );
      q = callClientMethod(q, 'in', 'id', ids.slice(i, i + IN_CHUNK));
      const { raw } = await awaitQueryResult(q);
      const { rows: pageRows, errorMessage } = readSupabaseResponse(raw, { maxRows: IN_CHUNK });
      if (errorMessage !== null) throw new Error(`Failed to read ${table}: ${errorMessage}`);
      const seenInChunk = new Set<string>();
      for (let rowIndex = 0; rowIndex < pageRows.length; rowIndex += 1) {
        const row = toSourceRow(table, pageRows[rowIndex]!, rowIndex);
        if (seenInChunk.has(row.id)) {
          throw new Error(`Failed to read ${table}: PostgREST returned duplicate row id ${row.id}`);
        }
        seenInChunk.add(row.id);
        current.set(`${table}:${row.id}`, row);
      }
    }
  }
  const changes: RowChange[] = [];
  const left: LeftAlone[] = [];
  for (const r of [...rows].reverse()) {
    counts[r.table].scanned += 1;
    const now = current.get(`${r.table}:${r.id}`);
    const skip = (reason: string): void => {
      left.push({ table: r.table, id: r.id, url: '', reason });
    };
    if (now === undefined) {
      skip('row not found');
    } else if (r.images && !sameList(now.images, r.images.to)) {
      skip(
        sameList(now.images, r.images.from)
          ? 'images are at the old value already (never written or reverted)'
          : 'images were edited since: left alone'
      );
    } else if (r.thumbnail && now.thumbnail !== r.thumbnail.to) {
      skip(
        now.thumbnail === r.thumbnail.from
          ? 'thumbnail is at the old value already (never written or reverted)'
          : 'thumbnail was edited since: left alone'
      );
    } else {
      changes.push({
        table: r.table,
        id: r.id,
        ...(r.images ? { images: { from: r.images.to, to: r.images.from } } : {}),
        ...(r.thumbnail ? { thumbnail: { from: r.thumbnail.to, to: r.thumbnail.from } } : {}),
      });
      counts[r.table].rows += 1;
      counts[r.table].urls += (r.images ? r.images.to.length : 0) + (r.thumbnail ? 1 : 0);
    }
  }
  return { changes, left, counts };
}

/* -------------------------------------------------------------------------- */
/* Run                                                                         */
/* -------------------------------------------------------------------------- */

export interface RewriteResult {
  readonly plan: RewritePlan;
  readonly written: number;
  readonly snapshotPath: string | null;
}

async function updateRow(supabase: unknown, c: RowChange): Promise<number> {
  const values: Record<string, unknown> = {};
  if (c.images) values.images = [...c.images.to];
  if (c.thumbnail) values.thumbnail = c.thumbnail.to;
  let q: unknown = callClientMethod(callClientMethod(supabase, 'from', c.table), 'update', values);
  q = callClientMethod(q, 'eq', 'id', c.id);
  if (c.images) q = callClientMethod(q, 'eq', 'images', pgTextArrayLiteral(c.images.from));
  if (c.thumbnail) q = callClientMethod(q, 'eq', 'thumbnail', c.thumbnail.from);
  q = callClientMethod(q, 'select', 'id');
  const { raw } = await awaitQueryResult(q);
  const { rows, errorMessage } = readSupabaseResponse(raw, { maxRows: PAGE_SIZE });
  if (errorMessage !== null) throw new Error(errorMessage);
  for (let i = 0; i < rows.length; i += 1) {
    const returnedId = readOwnString(rows[i], 'id');
    if (returnedId === null || returnedId === '' || returnedId.length > MAX_ID_LENGTH) {
      throw new Error(
        `PostgREST returned a malformed updated row at index ${i} (missing or invalid id)`
      );
    }
    if (returnedId !== c.id) {
      throw new Error(`PostgREST updated unexpected row id ${returnedId} (expected ${c.id})`);
    }
  }
  return rows.length;
}

const SHOWN_LEFT = 40;

export function rewritePlanHash(plan: RewritePlan, mode: 'apply' | 'revert' = 'apply'): string {
  const action = mode === 'revert' ? 'revert' : 'rewrite';
  return computePlanHash(
    `rewrite-cellphones-image-path:${mode}`,
    plan.changes.map(c => ({
      id: rowKey(c.table, c.id),
      action,
      value: {
        ...(c.images ? { images: { from: c.images.from, to: c.images.to } } : {}),
        ...(c.thumbnail ? { thumbnail: { from: c.thumbnail.from, to: c.thumbnail.to } } : {}),
      },
    }))
  );
}

function logPlan(plan: RewritePlan, mode: string, planHash: string): void {
  for (const l of plan.left.slice(0, SHOWN_LEFT)) {
    logger.warn(
      'rewrite.left',
      `${l.table} ${l.id}: ${l.url ? `${l.url.slice(0, 200)} ` : ''}left as it is, ${l.reason}`
    );
  }
  if (plan.left.length > SHOWN_LEFT) {
    logger.warn('rewrite.left', `... and ${plan.left.length - SHOWN_LEFT} more left as they are`);
  }
  for (const table of TABLES) {
    const c = plan.counts[table];
    logger.info(
      'rewrite.table',
      `${table}: ${c.scanned} read, ${c.withDeadShape} with a dead cellphones shape, ${c.rows} row(s) to write, ${c.urls} URL(s) rewritten`
    );
  }
  logger.info(
    'rewrite.plan',
    `Plan [mode=${mode}]: ${plan.changes.length} row(s) to write, ${plan.left.length} URL(s) left as they are, plan_hash=${planHash}`,
    { planHash }
  );
}

export async function rewriteCellphonesImagePathWith(
  supabase: RateSupabaseClient,
  args: RewriteArgs,
  options: {
    readonly probe?: ImageProbe;
    readonly writeSnapshot?: SnapshotWriter;
    readonly readSnapshotFile?: (file: string) => Promise<string>;
  } = {}
): Promise<RewriteResult> {
  if (!isPlainRecord(args)) {
    throw new Error('rewriteCellphonesImagePathWith requires a plain args object');
  }
  if (!isPlainRecord(options)) {
    throw new Error('rewriteCellphonesImagePathWith requires a plain options object');
  }
  const rawApply = readOwnPropStrict(args, 'apply');
  if (rawApply === OWN_PROP_THREW || typeof rawApply !== 'boolean') {
    throw new Error('rewriteCellphonesImagePathWith requires args.apply');
  }
  const rawPlanHash = readOwnPropStrict(args, 'planHash');
  if (rawPlanHash === OWN_PROP_THREW) {
    throw new Error('rewriteCellphonesImagePathWith: args.planHash could not be read');
  }
  const planHashArg = rawPlanHash === undefined ? undefined : parsePlanHash(rawPlanHash);
  const rawExpect = readOwnPropStrict(args, 'expect');
  if (rawExpect === OWN_PROP_THREW) {
    throw new Error('rewriteCellphonesImagePathWith: args.expect could not be read');
  }
  let expectVal: number | undefined;
  if (rawExpect !== undefined) {
    if (
      typeof rawExpect !== 'number' ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0 ||
      Object.is(rawExpect, -0)
    ) {
      throw new Error(
        'rewriteCellphonesImagePathWith: args.expect must be a non-negative safe integer'
      );
    }
    expectVal = rawExpect;
  }
  if (rawApply && expectVal === undefined) {
    throw new Error('--apply needs --expect');
  }
  const rawRevert = readOwnPropStrict(args, 'revert');
  if (rawRevert === OWN_PROP_THREW) {
    throw new Error('rewriteCellphonesImagePathWith: args.revert could not be read');
  }
  const revertPath =
    rawRevert === undefined ? undefined : validateSafePathArg(rawRevert, 'args.revert');
  const rawSnapshotDir = readOwnPropStrict(args, 'snapshotDir');
  if (rawSnapshotDir === OWN_PROP_THREW) {
    throw new Error('rewriteCellphonesImagePathWith: args.snapshotDir could not be read');
  }
  const snapshotDir =
    rawSnapshotDir === undefined
      ? undefined
      : validateSafePathArg(rawSnapshotDir, 'args.snapshotDir');
  const rawOnly = readOwnPropStrict(args, 'only');
  if (rawOnly === OWN_PROP_THREW) {
    throw new Error('rewriteCellphonesImagePathWith: args.only could not be read');
  }
  if (rawOnly !== undefined && revertPath !== undefined) {
    throw new Error('--only and --revert cannot be used together');
  }
  const onlyList = validateOnlyEntries(rawOnly);

  const rawProbe = readOwnPropStrict(options, 'probe');
  if (rawProbe === OWN_PROP_THREW) {
    throw new Error('rewriteCellphonesImagePathWith: options.probe could not be read');
  }
  if (rawProbe !== undefined && typeof rawProbe !== 'function') {
    throw new Error('rewriteCellphonesImagePathWith: options.probe must be a function');
  }
  const probe: ImageProbe =
    (rawProbe as ImageProbe | undefined) ?? (url => probeImageUrlDetailed(url));

  const rawWriteSnapshot = readOwnPropStrict(options, 'writeSnapshot');
  if (rawWriteSnapshot === OWN_PROP_THREW) {
    throw new Error('rewriteCellphonesImagePathWith: options.writeSnapshot could not be read');
  }
  if (rawWriteSnapshot !== undefined && typeof rawWriteSnapshot !== 'function') {
    throw new Error('rewriteCellphonesImagePathWith: options.writeSnapshot must be a function');
  }
  const writeSnapshot: SnapshotWriter =
    (rawWriteSnapshot as SnapshotWriter | undefined) ?? createFileSnapshotWriter(snapshotDir);

  const rawReadSnapshotFile = readOwnPropStrict(options, 'readSnapshotFile');
  if (rawReadSnapshotFile === OWN_PROP_THREW) {
    throw new Error('rewriteCellphonesImagePathWith: options.readSnapshotFile could not be read');
  }
  if (rawReadSnapshotFile !== undefined && typeof rawReadSnapshotFile !== 'function') {
    throw new Error('rewriteCellphonesImagePathWith: options.readSnapshotFile must be a function');
  }
  const readSnapshotFile: (file: string) => Promise<string> =
    (rawReadSnapshotFile as ((file: string) => Promise<string>) | undefined) ??
    readSnapshotFileSafe;

  const plan =
    revertPath !== undefined
      ? await planRevert(supabase, parseSnapshot(await readSnapshotFile(revertPath)))
      : await planRewrite(supabase, probe, onlyList);
  const planHash = rewritePlanHash(plan, revertPath !== undefined ? 'revert' : 'apply');
  logPlan(plan, rawApply ? 'APPLY' : 'DRY-RUN', planHash);
  if (revertPath === undefined) {
    const pin = onlyHint(plan.changes.map(c => rowKey(c.table, c.id)));
    if (pin !== null) logger.info('rewrite.only', `To pin this plan: ${pin}`);
  }
  if (expectVal !== undefined && plan.changes.length !== expectVal) {
    throw new Error(
      `--expect ${String(expectVal)} does not match the plan (${plan.changes.length} row(s)): nothing written`
    );
  }
  assertPlanHashMatch(planHashArg, planHash);
  if (!rawApply || plan.changes.length === 0) return { plan, written: 0, snapshotPath: null };

  // The snapshot must read back through the revert's own parser, or nothing is written.
  const snapshot = buildSnapshot(plan);
  parseSnapshot(JSON.stringify(snapshot));
  const snapshotPath = await writeSnapshot(snapshot);
  logger.info('rewrite.snapshot', `Snapshot written: ${snapshotPath}`);
  let written = 0;
  for (const c of plan.changes) {
    let changed: number;
    try {
      changed = await updateRow(supabase, c);
    } catch (err) {
      throw new Error(
        `Updating ${c.table} ${c.id} failed: ${safeErrorMessage(err)} (${written} written before it)`
      );
    }
    if (changed !== 1) {
      throw new Error(
        `Updating ${c.table} ${c.id} changed ${changed} row(s), not 1: it was edited since the read (${written} written before it)`
      );
    }
    written += 1;
  }
  logger.info('rewrite.written', `${written} row(s) written`);
  return { plan, written, snapshotPath };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<RateSupabaseClient> {
  if (typeof env !== 'object' || env === null || safeIsArray(env)) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const rawUrl =
    readEnvString(env, 'SUPABASE_URL') || readEnvString(env, 'NEXT_PUBLIC_SUPABASE_URL');
  const rawKey = readEnvString(env, 'SUPABASE_SECRET_KEY') || readEnvString(env, 'SUPABASE_KEY');
  const key = rawKey.trim();
  if (
    !rawUrl.trim() ||
    /\p{Cc}/u.test(rawUrl) ||
    hasLoneSurrogate(rawUrl) ||
    !key ||
    /\p{Cc}/u.test(rawKey) ||
    hasLoneSurrogate(rawKey)
  ) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
  logger.info('rewrite.target', `Database host: ${host}`);
  const { createClient } = await import('@supabase/supabase-js');
  return scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
}

const entryArg =
  typeof process !== 'undefined' && safeIsArray(process.argv) && objectHasOwn(process.argv, 1)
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
    const args = parseRewriteArgs(rawArgv.slice(2));
    await rewriteCellphonesImagePathWith(await createRateSupabaseClientFromEnv(process.env), args);
  })().catch((err: unknown) => {
    logger.error('rewrite.fatal', `Rewrite cellphones image path failed: ${safeErrorMessage(err)}`);
    process.exit(1);
  });
}
