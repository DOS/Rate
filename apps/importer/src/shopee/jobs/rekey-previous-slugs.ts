/**
 * Re-keys named masters AND appends the old slugs to `rate.items.metadata.previous_slugs` on
 * the surviving Item (DOS/Rate#2390). The web side 308s any slug in `previous_slugs` to the
 * Item's current slug (#2283, #2291); until a re-key writes it, the old URL is a 404.
 *
 * Input: an explicit list of `old_key -> new_key` (default: the 11 approved by #2278 (8) and
 * #2311 (3), `REKEY_PAIRS_2278_2311`). Per pair the job reads the current rows and plans:
 *
 * - Rename (the new key is free): the old Item is renamed in place (`item_key`, `slug`, old
 *   slugs appended to `previous_slugs`) and then the master (`model_key`, `slug`, a
 *   `rekeyed_from` marker). Ids, listings, reviews and alerts do not move. The Item goes
 *   first, so the master's sync trigger finds the renamed Item and creates no second one.
 * - Merge (a master already holds the new key): the old slugs go on the Item that stays
 *   (`previous_slugs`), the old master's listings and price alerts move to the surviving
 *   master and Item, the `item_relations` of the old Item are re-pointed to the surviving Item
 *   (DOS/Rate#3460: a relation that would become a self-relation, or a copy of one the survivor
 *   already has, is archived on the old Item instead, never deleted), the old master's
 *   `expert_citations` move to the surviving master and Item (DOS/Rate#3649: a citation whose
 *   source the survivor already cites stays on the archived master, the survivor's wins), the
 *   old master and old Item are archived (never deleted), and both stats are refreshed.
 *
 * `previous_slugs` rules: deduplicated, existing entries are never removed or reordered, the
 * Item's current slug is never added, and a slug that is a live slug of another Item blocks
 * the pair (that entry would be dead).
 *
 * `--place-duplicates` (DOS/Rate#2533) merges duplicate places: the old master's place_details row
 * stays on the archived master (never moved, never deleted) and the pair is blocked unless the
 * surviving master holds its own place_details row. Pairs come from `plan-place-merges.ts`.
 *
 * Dry run is the default and writes nothing. It prints every planned row change. `--apply`
 * needs `--expect <n>`: n is the number of rows the plan writes, and the job stops before the
 * first write when the plan differs. Idempotent: the plan is derived from the current rows,
 * so a second apply plans nothing and writes nothing. A run that stops midway is finished by
 * re-running it (each step is safe to repeat). PostgREST has no multi-statement transaction,
 * so the steps are ordered so that every intermediate state serves every URL.
 *
 * Snapshot (DOS/Rate#2460): before the first write of an `--apply` run the job writes a JSON
 * snapshot (`<dir>/rekey-<timestamp>.json`, default dir `purge-backup`, `--snapshot-dir`
 * overrides) holding, per pair, the masters and Items as they are now (key, slug, status,
 * `previous_slugs`, re-key markers), the ids of the listings (with `cluster_id`/`item_id`) and
 * alerts (with `master_product_id`) that will move, and the planned steps. The snapshot is
 * read back after writing; when it cannot be written and verified the run stops before any
 * row changes. `--revert <snapshot>` prints the reverse plan from a snapshot and writes
 * nothing (it does not even open the database): a real revert is a separate, approved step.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts [--pairs old=new,old2=new2] [--place-duplicates]
 *   pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts [--pairs ...] [--place-duplicates] --apply --expect <n>
 *       [--snapshot-dir <dir>]
 *   pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts --revert <snapshot.json>
 *   pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts --citation-repoint <archived_slug>=<survivor_slug>,...
 *       [--apply --expect <n> [--snapshot-dir <dir>]]
 *
 * `--citation-repoint` (DOS/Rate#3649) is a one-time repair for merges an older run finished
 * without carrying the expert citations: per `archived_slug=survivor_slug` it moves the archived
 * master's citations to the survivor (same dedupe, snapshot and revert as a merge) and writes
 * nothing else. The archived master must carry `rekeyed_into` = the survivor's key, and the
 * dry run prints every citation row with its action.
 *
 * Never writes crawlers' tables (merchants, reviews, prices, specs, images) beyond moving the
 * merged master's listings and alerts, and never deletes a row.
 */
import { constants as fsConstants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('RekeyPreviousSlugsJob');

const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CLI_ARG_LENGTH = 65_536;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_SNAPSHOT_CREATED_AT_LENGTH = 128;
const MAX_ENV_CREDENTIAL_LENGTH = 4096;
export const MAX_SNAPSHOT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_KEY_LENGTH = 200;
const MAX_SLUG_LENGTH = 256;
const MAX_PREVIOUS_SLUGS = 500;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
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

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    Reflect.ownKeys(value);
    return !Object.prototype.hasOwnProperty.call(value, '__proto__');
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

function hasUnsafeOwnKey(record: object): boolean | typeof OWN_PROP_THREW {
  for (const key of UNSAFE_OWN_KEYS) {
    const has = hasOwnStrict(record, key);
    if (has === OWN_PROP_THREW) return OWN_PROP_THREW;
    if (has) return true;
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

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function parseJsonUnicodeEscape(value: string, backslashIndex: number): number {
  if (backslashIndex + 5 >= value.length || value.charCodeAt(backslashIndex + 1) !== 0x75) {
    return -1;
  }
  for (let j = backslashIndex + 2; j < backslashIndex + 6; j += 1) {
    if (!isHexDigit(value.charCodeAt(j))) return -1;
  }
  return Number.parseInt(value.slice(backslashIndex + 2, backslashIndex + 6), 16);
}

function hasJsonEscapedLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length;) {
    if (value.charCodeAt(i) !== 0x5c) {
      i += 1;
      continue;
    }
    if (i + 1 >= value.length) break;
    const next = value.charCodeAt(i + 1);
    if (next === 0x5c) {
      i += 2;
      continue;
    }
    if (next === 0x75) {
      const code = parseJsonUnicodeEscape(value, i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const pairCode =
          i + 6 < value.length && value.charCodeAt(i + 6) === 0x5c
            ? parseJsonUnicodeEscape(value, i + 6)
            : -1;
        if (pairCode >= 0xdc00 && pairCode <= 0xdfff) {
          i += 12;
          continue;
        }
        return true;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
      if (code >= 0) {
        i += 6;
        continue;
      }
    }
    i += 2;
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
    if (!Number.isSafeInteger(st.size) || st.size < 0) {
      throw new Error(`${label} has invalid file size (${st.size} bytes)`);
    }
    if (st.size > maxBytes) {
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
    const combined = Buffer.concat(chunks, total);
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(combined);
    } catch {
      throw new Error(`${label} contains invalid UTF-8 or lone UTF-16 surrogates`);
    }
  } finally {
    await handle.close();
  }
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
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error(`createdAt is not a parseable timestamp: ${JSON.stringify(value)}`);
  }
  return value;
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

function readEnvString(env: unknown, key: string): string {
  const value = readOwnPropStrict(env, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable ${key} could not be read.`);
  }
  return typeof value === 'string' ? value : '';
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

function denseArrayElements<T = unknown>(value: unknown, maxItems = MAX_DENSE_ARRAY_ITEMS): T[] {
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
      ? maxItems
      : MAX_DENSE_ARRAY_ITEMS;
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

function callStoreMethod<T>(store: unknown, methodName: keyof RekeyStore, ...args: unknown[]): T {
  const fn = resolveObjectMethod<(...a: unknown[]) => T>(store, methodName);
  if (!fn) {
    throw new Error(`RekeyStore.${methodName} is not available`);
  }
  return fn(...args);
}

function requireSafeCount(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} returned an invalid count`);
  }
  return Object.is(value, -0) ? 0 : value;
}

function safeJsonStringify(value: unknown): string {
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  } catch {
    return '"(unserializable)"';
  }
}

function validateSafePathArg(value: unknown, flagName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${flagName} must be a non-empty path`);
  }
  if (
    !value.trim() ||
    value.length > MAX_PATH_ARG_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error(`${flagName} contains invalid characters or exceeds length bounds`);
  }
  if (value === '..' || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value)) {
    throw new Error(`${flagName} must not contain path traversal segments (..)`);
  }
  return value;
}

function isSafeStringValue(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLen &&
    !/\p{Cc}/u.test(value) &&
    !hasLoneSurrogate(value)
  );
}

function sanitizeMasterRow(raw: unknown): MasterRow | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainRecord(raw)) {
    throw new Error('store returned a malformed master row');
  }
  const id = readOwnPropStrict(raw, 'id');
  const modelKey = readOwnPropStrict(raw, 'model_key');
  const slug = readOwnPropStrict(raw, 'slug');
  const status = readOwnPropStrict(raw, 'status');
  const itemId = readOwnPropStrict(raw, 'item_id');
  const metadata = readOwnPropStrict(raw, 'metadata');
  if (
    !isSafeStringValue(id, 128) ||
    !isSafeStringValue(modelKey, MAX_KEY_LENGTH) ||
    !isSafeStringValue(slug, MAX_SLUG_LENGTH) ||
    !isSafeStringValue(status, 64) ||
    itemId === OWN_PROP_THREW ||
    (itemId !== null && itemId !== undefined && !isSafeStringValue(itemId, 128)) ||
    metadata === OWN_PROP_THREW
  ) {
    throw new Error('store returned a malformed master row');
  }
  return {
    id,
    model_key: modelKey,
    slug,
    status,
    item_id: typeof itemId === 'string' ? itemId : null,
    metadata: isPlainRecord(metadata) ? metadata : null,
  };
}

function sanitizeItemRow(raw: unknown): ItemRow | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainRecord(raw)) {
    throw new Error('store returned a malformed item row');
  }
  const id = readOwnPropStrict(raw, 'id');
  const itemKey = readOwnPropStrict(raw, 'item_key');
  const slug = readOwnPropStrict(raw, 'slug');
  const status = readOwnPropStrict(raw, 'status');
  const metadata = readOwnPropStrict(raw, 'metadata');
  if (
    !isSafeStringValue(id, 128) ||
    !isSafeStringValue(itemKey, MAX_KEY_LENGTH) ||
    !isSafeStringValue(slug, MAX_SLUG_LENGTH) ||
    !isSafeStringValue(status, 64) ||
    metadata === OWN_PROP_THREW
  ) {
    throw new Error('store returned a malformed item row');
  }
  return {
    id,
    item_key: itemKey,
    slug,
    status,
    metadata: isPlainRecord(metadata) ? metadata : null,
  };
}

export interface RekeyPair {
  readonly oldKey: string;
  readonly newKey: string;
}

/** The 11 approved re-keys: #2278 (8 masters, three of them merges) and #2311 (3 merges). */
export const REKEY_PAIRS_2278_2311: readonly RekeyPair[] = [
  // #2278: Wave 3 follow-ups.
  { oldKey: 'samsung:55m77h:unknown', newKey: 'samsung:ua55m77h:unknown' },
  { oldKey: 'samsung:ua55m77hakxxv:unknown', newKey: 'samsung:ua55m77h:unknown' },
  { oldKey: 'samsung:ua65m77hakxxv:unknown', newKey: 'samsung:ua65m77h:unknown' },
  { oldKey: 'samsung:55u8500h:unknown', newKey: 'samsung:ua55u8500h:unknown' },
  { oldKey: 'samsung:ua55m1ehakxxv:unknown', newKey: 'samsung:ua55m1eh:unknown' },
  { oldKey: 'samsung:qa43q5faakxxv:unknown', newKey: 'samsung:qa43q5fa:unknown' },
  { oldKey: 'philips:ac0650-10:unknown', newKey: 'philips:ac0650:unknown' },
  { oldKey: 'philips:ac3420-10:unknown', newKey: 'philips:ac3420:unknown' },
  // #2311: LG market suffix and Sharp colour list.
  { oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' },
  { oldKey: 'lg:fb1209s5wabwpevn:unknown', newKey: 'lg:fb1209s5w:unknown' },
  { oldKey: 'sharp:fp-j30e-a-b-p:unknown', newKey: 'sharp:fp-j30e-a:unknown' },
];

export const MODEL_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/;
const MAX_PAIRS = 100;

/**
 * Validates a pair list: well-formed keys, no no-op, no repeated old key, no chain.
 *
 * Several pairs may share a new key: that is a set of merges when the key already exists, and
 * only the plan, which reads the database, knows whether it does. So repeated new keys pass
 * here and `planRekey` blocks the ones that do not exist yet (DOS/Rate#3031): the apply never
 * runs on a plan that renames two masters to one key.
 */
export function validateRekeyPairs(pairs: readonly RekeyPair[]): RekeyPair[] {
  if (!safeIsArray(pairs)) throw new Error('no re-key pairs given');
  const extracted = denseArrayElements<unknown>(pairs, MAX_PAIRS + 1);
  if (extracted.length === 0) throw new Error('no re-key pairs given');
  if (extracted.length > MAX_PAIRS) throw new Error(`at most ${MAX_PAIRS} pairs per run`);
  const oldKeys = new Set<string>();
  const newKeys = new Set<string>();
  const validated: RekeyPair[] = [];
  for (const rawPair of extracted) {
    if (!isPlainRecord(rawPair)) {
      throw new Error('not a model_key (brand:model:variant): malformed pair entry');
    }
    const oldKey = readOwnPropStrict(rawPair, 'oldKey');
    const newKey = readOwnPropStrict(rawPair, 'newKey');
    for (const key of [oldKey, newKey]) {
      if (
        key === OWN_PROP_THREW ||
        typeof key !== 'string' ||
        key.length > MAX_KEY_LENGTH ||
        /\p{Cc}/u.test(key) ||
        hasLoneSurrogate(key) ||
        isUnsafeObjectKey(key) ||
        !MODEL_KEY_PATTERN.test(key)
      ) {
        const display = key === OWN_PROP_THREW ? '"(throwing getter)"' : safeJsonStringify(key);
        throw new Error(`not a model_key (brand:model:variant): ${display}`);
      }
    }
    const safeOld = oldKey as string;
    const safeNew = newKey as string;
    if (safeOld === safeNew) throw new Error(`old and new key are the same: ${safeOld}`);
    if (oldKeys.has(safeOld)) throw new Error(`old key repeated: ${safeOld}`);
    oldKeys.add(safeOld);
    newKeys.add(safeNew);
    validated.push({ oldKey: safeOld, newKey: safeNew });
  }
  for (const key of oldKeys) {
    if (newKeys.has(key)) throw new Error(`${key} is both an old and a new key (chained re-key)`);
  }
  return validated;
}

export interface RekeyPlanOptions {
  /** Merging duplicate places: the duplicate's place_details stay on the archived master. */
  readonly allowPlaceDuplicates?: boolean;
}

/** `--citation-repoint archived_slug=survivor_slug` (DOS/Rate#3649). */
export interface CitationRepoint {
  readonly archivedSlug: string;
  readonly survivorSlug: string;
}

export interface RekeyArgs {
  readonly pairs: readonly RekeyPair[];
  /** One-time citation repair for already finished merges; `pairs` is empty then. */
  readonly citationRepoints?: readonly CitationRepoint[];
  /** `--place-duplicates` (DOS/Rate#2533): see `RekeyPlanOptions.allowPlaceDuplicates`. */
  readonly placeDuplicates?: boolean;
  readonly apply: boolean;
  readonly expect?: number;
  /** Folder the pre-apply snapshot goes to (default `purge-backup`). */
  readonly snapshotDir?: string;
  /** Print the reverse plan of this snapshot file; nothing else runs. */
  readonly revert?: string;
}

export const DEFAULT_SNAPSHOT_DIR = 'purge-backup';

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

function parseCitationRepoints(raw: string): CitationRepoint[] {
  const out = raw
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => {
      const pieces = part.split('=');
      if (pieces.length !== 2) {
        throw new Error(
          `--citation-repoint entries look like archived_slug=survivor_slug, got ${JSON.stringify(part)}`
        );
      }
      const [archivedSlug, survivorSlug] = pieces.map(piece => piece.trim()) as [string, string];
      for (const slug of [archivedSlug, survivorSlug]) {
        if (slug.length > MAX_SLUG_LENGTH || !SLUG_PATTERN.test(slug)) {
          throw new Error(`--citation-repoint: ${JSON.stringify(slug)} is not a slug`);
        }
      }
      if (archivedSlug === survivorSlug) {
        throw new Error(`--citation-repoint: ${JSON.stringify(archivedSlug)} points at itself`);
      }
      return { archivedSlug, survivorSlug };
    });
  if (out.length === 0) throw new Error('--citation-repoint needs at least one entry');
  if (out.length > MAX_PAIRS) throw new Error(`at most ${MAX_PAIRS} entries per run`);
  const archived = out.map(entry => entry.archivedSlug);
  if (new Set(archived).size !== archived.length) {
    throw new Error('--citation-repoint: an archived slug is repeated');
  }
  return out;
}

export function parseRekeyArgs(argv: readonly string[]): RekeyArgs {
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
  const safeArgv: string[] = [];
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
    safeArgv.push(item);
  }

  let apply = false;
  let placeDuplicates = false;
  let pairsRaw: string | undefined;
  let repointRaw: string | undefined;
  let expectRaw: string | undefined;
  let snapshotDir: string | undefined;
  let revert: string | undefined;
  for (let i = 0; i < safeArgv.length; i++) {
    const arg = safeArgv[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (arg === '--place-duplicates') {
      if (placeDuplicates) throw new Error('--place-duplicates is repeated');
      placeDuplicates = true;
    } else if (
      arg === '--pairs' ||
      arg === '--citation-repoint' ||
      arg === '--expect' ||
      arg === '--snapshot-dir' ||
      arg === '--revert'
    ) {
      const value = safeArgv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--pairs') {
        if (pairsRaw !== undefined) throw new Error('--pairs is repeated');
        pairsRaw = value;
      } else if (arg === '--citation-repoint') {
        if (repointRaw !== undefined) throw new Error('--citation-repoint is repeated');
        repointRaw = value;
      } else if (arg === '--expect') {
        if (expectRaw !== undefined) throw new Error('--expect is repeated');
        expectRaw = value;
      } else if (arg === '--snapshot-dir') {
        if (snapshotDir !== undefined) throw new Error('--snapshot-dir is repeated');
        snapshotDir = validateSafePathArg(value, '--snapshot-dir');
      } else {
        if (revert !== undefined) throw new Error('--revert is repeated');
        revert = validateSafePathArg(value, '--revert');
      }
      i++;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    const trimmed = expectRaw.trim();
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
      throw new Error(`--expect needs a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = Number(trimmed);
  }
  if (revert !== undefined) {
    if (
      apply ||
      placeDuplicates ||
      expect !== undefined ||
      pairsRaw !== undefined ||
      repointRaw !== undefined ||
      snapshotDir !== undefined
    ) {
      throw new Error('--revert is a dry run on its own: it takes no other flag');
    }
    return { pairs: [], apply: false, revert };
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect <rows>');
  if (snapshotDir !== undefined && !apply) throw new Error('--snapshot-dir only goes with --apply');
  if (repointRaw !== undefined) {
    if (pairsRaw !== undefined || placeDuplicates) {
      throw new Error('--citation-repoint stands alone: it takes no --pairs or --place-duplicates');
    }
    return {
      pairs: [],
      citationRepoints: parseCitationRepoints(repointRaw),
      apply,
      ...(expect !== undefined ? { expect } : {}),
      ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    };
  }
  const pairs =
    pairsRaw === undefined
      ? [...REKEY_PAIRS_2278_2311]
      : pairsRaw
          .split(',')
          .map(part => part.trim())
          .filter(Boolean)
          .map(part => {
            const pieces = part.split('=');
            if (pieces.length !== 2) {
              throw new Error(
                `--pairs entries look like old_key=new_key, got ${JSON.stringify(part)}`
              );
            }
            return { oldKey: pieces[0]!.trim(), newKey: pieces[1]!.trim() };
          });
  return {
    pairs: validateRekeyPairs(pairs),
    apply,
    ...(placeDuplicates ? { placeDuplicates } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Store: the reads and writes the job needs, so the plan runs against any backend.           */
/* ------------------------------------------------------------------------------------------ */

export interface MasterRow {
  readonly id: string;
  readonly model_key: string;
  readonly slug: string;
  readonly status: string;
  readonly item_id: string | null;
  readonly metadata: Record<string, unknown> | null;
}

export interface ItemRow {
  readonly id: string;
  readonly item_key: string;
  readonly slug: string;
  readonly status: string;
  readonly metadata: Record<string, unknown> | null;
}

/** Rows that point at the old master or Item. The first three block a merge. */
export interface RekeyReferences {
  readonly placeDetails: number;
  readonly itemReviews: number;
  readonly itemRelations: number;
  /** Derived data of the archived master; reported, recomputed from the survivor. */
  readonly productPoints: number;
  readonly reviewPoints: number;
}

export interface RekeyStore {
  findMasterByKey(modelKey: string): Promise<MasterRow | null>;
  findItemById(id: string): Promise<ItemRow | null>;
  findItemByKey(itemKey: string): Promise<ItemRow | null>;
  findItemBySlug(slug: string): Promise<ItemRow | null>;
  findMasterBySlug(slug: string): Promise<MasterRow | null>;
  /** Published or not, Items whose `previous_slugs` already hold `slug`. */
  findItemsWithPreviousSlug(slug: string): Promise<ItemRow[]>;
  countListings(masterId: string): Promise<number>;
  /** Listings of the master with `variant_source = 'manual'`: the trigger never moves them. */
  countManualListings(masterId: string): Promise<number>;
  /** Listings with `item_id` = the Item, whatever their `cluster_id` (including NULL). */
  countItemListings(itemId: string): Promise<number>;
  countAlerts(masterId: string): Promise<number>;
  /** The listings of the master (ids with their current `cluster_id` and `item_id`), for the snapshot. */
  listListings(masterId: string): Promise<SnapshotListing[]>;
  /** The price alerts of the master (ids with their current `master_product_id`), for the snapshot. */
  listAlerts(masterId: string): Promise<SnapshotAlert[]>;
  /** Alerts on `fromMasterId` whose `client_fingerprint` already has an alert on `toMasterId`. */
  countAlertCollisions(fromMasterId: string, toMasterId: string): Promise<number>;
  /** Other masters (variants) that hang on the Item. */
  countMastersOfItem(itemId: string, exceptMasterId: string): Promise<number>;
  /** Rows that reference the old master or Item (reported; a merge moves the item_relations). */
  countReferences(masterId: string, itemId: string | null): Promise<RekeyReferences>;
  /** `items.category_id` of the Item (null when it has none or the Item is unknown). */
  findItemCategory(itemId: string): Promise<string | null>;
  /** Every `item_relations` row that has the Item as source or target, as it is now. */
  listItemRelations(itemId: string): Promise<SnapshotRelation[]>;
  /**
   * The `expert_citations` of the master, plus (when `itemId` is given) every other citation
   * on that Item, as they are now (DOS/Rate#3649).
   */
  listExpertCitations(masterId: string, itemId: string | null): Promise<SnapshotCitation[]>;
  /**
   * Each write returns the number of rows it changed (0 when a guard no longer holds).
   * `guard.previousSlugs`: the write only happens while the Item still carries exactly that
   * `previous_slugs` array (the one the plan read).
   */
  updateItem(
    id: string,
    patch: Record<string, unknown>,
    expectedKey: string,
    guard?: { readonly previousSlugs?: readonly string[] }
  ): Promise<number>;
  updateMaster(id: string, patch: Record<string, unknown>, expectedKey: string): Promise<number>;
  moveListings(fromMasterId: string, toMasterId: string, toItemId: string): Promise<number>;
  moveAlerts(fromMasterId: string, toMasterId: string): Promise<number>;
  /**
   * Re-points the listed relations from `fromItemId` to `toItemId` (source and/or target, one
   * guarded UPDATE per row); returns how many rows changed.
   */
  moveItemRelations(
    fromItemId: string,
    toItemId: string,
    relationIds: readonly string[]
  ): Promise<number>;
  /**
   * Sets `status = 'archived'` on the listed relations that still touch `itemId` (never
   * deletes); returns rows changed.
   */
  archiveItemRelations(itemId: string, relationIds: readonly string[]): Promise<number>;
  /**
   * Sets `master_product_id = toMasterId` and `item_id = toItemId` on the listed citations that
   * still sit on `fromMasterId`; returns rows changed (the citation triggers refresh the
   * expert score of both sides).
   */
  moveExpertCitations(
    fromMasterId: string,
    toMasterId: string,
    toItemId: string,
    citationIds: readonly string[]
  ): Promise<number>;
  refreshStats(masterId: string, itemId: string): Promise<void>;
}

/* ------------------------------------------------------------------------------------------ */
/* Plan                                                                                       */
/* ------------------------------------------------------------------------------------------ */

export type RekeyStep =
  | {
      readonly kind: 'item_rename';
      readonly rows: 1;
      readonly itemId: string;
      readonly fromKey: string;
      readonly toKey: string;
      readonly fromSlug: string;
      readonly toSlug: string;
      readonly previousSlugsBefore: readonly string[];
      readonly previousSlugsAfter: readonly string[];
    }
  | {
      readonly kind: 'item_previous_slugs';
      readonly rows: 1;
      readonly itemId: string;
      readonly itemKey: string;
      readonly slug: string;
      readonly previousSlugsBefore: readonly string[];
      readonly previousSlugsAfter: readonly string[];
    }
  | {
      readonly kind: 'master_rename';
      readonly rows: 1;
      readonly masterId: string;
      readonly fromKey: string;
      readonly toKey: string;
      readonly fromSlug: string;
      readonly toSlug: string;
    }
  | {
      readonly kind: 'move_listings';
      readonly rows: number;
      readonly fromMasterId: string;
      readonly toMasterId: string;
      readonly toItemId: string;
    }
  | {
      readonly kind: 'move_alerts';
      readonly rows: number;
      readonly fromMasterId: string;
      readonly toMasterId: string;
    }
  | {
      /** `item_relations` of the old Item re-pointed to the survivor (DOS/Rate#3460). */
      readonly kind: 'move_item_relations';
      readonly rows: number;
      readonly fromItemId: string;
      readonly toItemId: string;
      readonly relationIds: readonly string[];
    }
  | {
      /** Relations that would become a self-relation or a duplicate: archived where they are. */
      readonly kind: 'drop_item_relations';
      readonly rows: number;
      readonly itemId: string;
      readonly relationIds: readonly string[];
    }
  | {
      /** `expert_citations` of the old master carried to the survivor (DOS/Rate#3649). */
      readonly kind: 'move_expert_citations';
      readonly rows: number;
      readonly fromMasterId: string;
      readonly toMasterId: string;
      readonly toItemId: string;
      readonly citationIds: readonly string[];
      /** Citations left on the archived master: the survivor already cites the same source. */
      readonly kept: number;
    }
  | {
      readonly kind: 'archive_master';
      readonly rows: 1;
      readonly masterId: string;
      readonly modelKey: string;
      readonly intoKey: string;
    }
  | {
      readonly kind: 'archive_item';
      readonly rows: 1;
      readonly itemId: string;
      readonly itemKey: string;
    }
  | {
      readonly kind: 'refresh_stats';
      readonly rows: 0;
      readonly masterId: string;
      readonly itemId: string;
    };

export type RekeyPairStatus = 'rename' | 'merge' | 'repair' | 'noop' | 'blocked';

export interface CitationRowPlan {
  readonly id: string;
  readonly source_id: string;
  readonly status: string;
  readonly action: 'move' | 'keep';
}

function citationRowPlans(plan: ExpertCitationPlan): CitationRowPlan[] {
  const row = (c: SnapshotCitation, action: 'move' | 'keep'): CitationRowPlan => ({
    id: c.id,
    source_id: c.source_id,
    status: c.status,
    action,
  });
  return [...plan.move.map(c => row(c, 'move')), ...plan.keep.map(c => row(c, 'keep'))];
}

export interface RekeyPairPlan {
  readonly pair: RekeyPair;
  readonly status: RekeyPairStatus;
  readonly reason?: string;
  /** Listings on the old master, printed even when 0 (a zero-listing master is still re-keyed). */
  readonly listings?: number;
  /** `expert_citations` of the old master: carried to the survivor, left (survivor has the source). */
  readonly citations?: { readonly move: number; readonly keep: number };
  /** The exact citation rows behind `citations`, for the dry run (DOS/Rate#3649). */
  readonly citationRows?: readonly CitationRowPlan[];
  readonly steps: readonly RekeyStep[];
}

export interface RekeyPlan {
  readonly pairs: readonly RekeyPairPlan[];
  /** Rows the plan writes. This is what `--expect` is compared with. */
  readonly rows: number;
  readonly blocked: readonly RekeyPairPlan[];
}

/** Trims leading and trailing `-` characters in linear time without regex backtracking. */
export function trimOuterDashes(value: string): string {
  if (typeof value !== 'string') return '';
  const clean = sanitizeUtf16(value);
  let start = 0;
  let end = clean.length;
  while (start < end && clean.charCodeAt(start) === 45) {
    start++;
  }
  while (end > start && clean.charCodeAt(end - 1) === 45) {
    end--;
  }
  return start === 0 && end === clean.length ? clean : clean.slice(start, end);
}

/** `brand-model` of a key, the slug stem the Item slug follows (as `item_slug_from_master`). */
export function slugStemFromKey(modelKey: string): string {
  if (typeof modelKey !== 'string' || /\p{Cc}/u.test(modelKey) || hasLoneSurrogate(modelKey)) {
    return '';
  }
  const firstColon = modelKey.indexOf(':');
  const brand = firstColon === -1 ? modelKey : modelKey.slice(0, firstColon);
  let model = '';
  if (firstColon !== -1) {
    const secondColon = modelKey.indexOf(':', firstColon + 1);
    model =
      secondColon === -1
        ? modelKey.slice(firstColon + 1)
        : modelKey.slice(firstColon + 1, secondColon);
  }
  return trimOuterDashes(`${brand}-${model}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-'));
}

/** `brand:model` of a key: the Item key (the variant segment is the master's). */
export function itemKeyFromModelKey(modelKey: string): string {
  if (typeof modelKey !== 'string' || /\p{Cc}/u.test(modelKey) || hasLoneSurrogate(modelKey)) {
    return ':';
  }
  const firstColon = modelKey.indexOf(':');
  const brand = firstColon === -1 ? modelKey : modelKey.slice(0, firstColon);
  let model = '';
  if (firstColon !== -1) {
    const secondColon = modelKey.indexOf(':', firstColon + 1);
    model =
      secondColon === -1
        ? modelKey.slice(firstColon + 1)
        : modelKey.slice(firstColon + 1, secondColon);
  }
  return `${brand}:${model}`;
}

function previousSlugsOf(item: ItemRow | null): string[] {
  if (!isPlainRecord(item)) return [];
  const metadata = ownProp(item, 'metadata');
  if (!isPlainRecord(metadata)) return [];
  const raw = ownProp(metadata, 'previous_slugs');
  if (!safeIsArray(raw)) return [];
  return denseArrayElements<unknown>(raw, MAX_PREVIOUS_SLUGS).filter((s): s is string =>
    isSafeStringValue(s, MAX_SLUG_LENGTH)
  );
}

/** Existing entries stay as they are; new ones append once; the current slug never joins. */
export function appendPreviousSlugs(
  existing: readonly string[],
  add: readonly string[],
  currentSlug: string
): string[] {
  const safeCurrent = isSafeStringValue(currentSlug, MAX_SLUG_LENGTH) ? currentSlug : '';
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of denseArrayElements<unknown>(existing, MAX_PREVIOUS_SLUGS)) {
    if (!isSafeStringValue(raw, MAX_SLUG_LENGTH)) continue;
    out.push(raw);
    seen.add(raw);
  }
  for (const raw of denseArrayElements<unknown>(add, MAX_PREVIOUS_SLUGS)) {
    if (out.length >= MAX_PREVIOUS_SLUGS) break;
    if (!isSafeStringValue(raw, MAX_SLUG_LENGTH)) continue;
    if (raw === safeCurrent || seen.has(raw)) continue;
    out.push(raw);
    seen.add(raw);
  }
  return out;
}

const SAME = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

function blocked(pair: RekeyPair, reason: string): RekeyPairPlan {
  return { pair, status: 'blocked', reason, steps: [] };
}

/** A slug that is a live slug of another Item makes its `previous_slugs` entry dead. */
async function liveSlugOwner(
  store: RekeyStore,
  slug: string,
  allowedItemIds: readonly string[]
): Promise<ItemRow | null> {
  const owner = sanitizeItemRow(
    await callStoreMethod<Promise<unknown>>(store, 'findItemBySlug', slug)
  );
  if (!owner || owner.status === 'archived' || allowedItemIds.includes(owner.id)) return null;
  return owner;
}

/**
 * A slug about to join `previous_slugs` must resolve to nothing else: not the live slug of
 * another Item (`liveSlugOwner`), not already in another published Item's `previous_slugs`
 * (two Items would claim the redirect), and not the slug of a published master.
 */
async function slugConflict(
  store: RekeyStore,
  slug: string,
  allowedItemIds: readonly string[],
  allowedMasterIds: readonly string[]
): Promise<string | null> {
  const live = await liveSlugOwner(store, slug, allowedItemIds);
  if (live) return `slug ${slug} is the live slug of Item ${live.item_key}`;
  const rawHolders = await callStoreMethod<Promise<unknown>>(
    store,
    'findItemsWithPreviousSlug',
    slug
  );
  const holders = denseArrayElements<unknown>(rawHolders)
    .map(row => sanitizeItemRow(row))
    .filter(
      (i): i is ItemRow => i !== null && i.status === 'published' && !allowedItemIds.includes(i.id)
    );
  if (holders.length > 0) {
    return `slug ${slug} is already in previous_slugs of published Item ${holders[0]!.item_key}`;
  }
  const master = sanitizeMasterRow(
    await callStoreMethod<Promise<unknown>>(store, 'findMasterBySlug', slug)
  );
  if (master && master.status === 'published' && !allowedMasterIds.includes(master.id)) {
    return `slug ${slug} is the slug of published master ${master.model_key}`;
  }
  return null;
}

/** What a merge does with the `item_relations` of the old Item (DOS/Rate#3460). */
export interface ItemRelationPlan {
  /** Re-pointed to the survivor. */
  readonly move: readonly SnapshotRelation[];
  /** Would become a self-relation or a duplicate of one the survivor has: archived in place. */
  readonly drop: readonly SnapshotRelation[];
  /**
   * Published relations of the old Item whose twin on the survivor is not published: archiving
   * them would leave no published relation, so the merge is blocked instead.
   */
  readonly lost: readonly SnapshotRelation[];
}

function relationKey(
  source: string,
  target: string,
  row: Pick<SnapshotRelation, 'relation_type' | 'role_label' | 'phase_or_scope'>
): string {
  // UNIQUE NULLS NOT DISTINCT (source, target, relation_type, role_label, phase_or_scope).
  return JSON.stringify([source, target, row.relation_type, row.role_label, row.phase_or_scope]);
}

/**
 * Pure. Each relation of the old Item has the old Item replaced by the survivor; one whose
 * endpoints become equal (CHECK no-self) or whose key is already taken by a relation of the
 * survivor (or by an earlier moved one) cannot move and is dropped. A dropped relation that is
 * archived already needs no write and is left out. Order is by id, so the plan is stable.
 */
export function planItemRelationMoves(
  fromItemId: string,
  toItemId: string,
  mine: readonly SnapshotRelation[],
  survivors: readonly SnapshotRelation[]
): ItemRelationPlan {
  const taken = new Map(
    survivors.map(r => [relationKey(r.source_item_id, r.target_item_id, r), r.status] as const)
  );
  const move: SnapshotRelation[] = [];
  const drop: SnapshotRelation[] = [];
  const lost: SnapshotRelation[] = [];
  for (const rel of [...mine].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const source = rel.source_item_id === fromItemId ? toItemId : rel.source_item_id;
    const target = rel.target_item_id === fromItemId ? toItemId : rel.target_item_id;
    const key = relationKey(source, target, rel);
    if (source === target || taken.has(key)) {
      if (rel.status !== 'archived') drop.push(rel);
      if (source !== target && rel.status === 'published' && taken.get(key) !== 'published') {
        lost.push(rel);
      }
      continue;
    }
    taken.set(key, rel.status);
    move.push(rel);
  }
  return { move, drop, lost };
}

function sanitizeRelations(raw: unknown, label: string): SnapshotRelation[] {
  const text = (row: Record<string, unknown>, field: string): string => {
    const v = readOwnPropStrict(row, field);
    if (typeof v !== 'string' || v.length === 0 || hasLoneSurrogate(v)) {
      throw new Error(`${label} returned a malformed relation (${field})`);
    }
    return v;
  };
  const nullable = (row: Record<string, unknown>, field: string): string | null => {
    const v = readOwnPropStrict(row, field);
    if (v === null || v === undefined) return null;
    if (typeof v !== 'string' || hasLoneSurrogate(v)) {
      throw new Error(`${label} returned a malformed relation (${field})`);
    }
    return v;
  };
  return denseArrayElements<unknown>(raw, MAX_DENSE_ARRAY_ITEMS).map(entry => {
    if (!isPlainRecord(entry)) throw new Error(`${label} returned a malformed relation`);
    return {
      id: text(entry, 'id'),
      source_item_id: text(entry, 'source_item_id'),
      target_item_id: text(entry, 'target_item_id'),
      relation_type: text(entry, 'relation_type'),
      role_label: nullable(entry, 'role_label'),
      phase_or_scope: nullable(entry, 'phase_or_scope'),
      status: text(entry, 'status'),
    };
  });
}

/** What a merge does with the `expert_citations` of the old master (DOS/Rate#3649). */
export interface ExpertCitationPlan {
  /** Carried to the survivor. */
  readonly move: readonly SnapshotCitation[];
  /** The survivor already cites the same source: left on the archived master. */
  readonly keep: readonly SnapshotCitation[];
}

/**
 * Pure. Citations are unique per (Item, source) while published, so a citation of the old master
 * whose source the survivor already cites is not moved: the survivor's own wins the tie and the
 * copy stays on the archived master (never deleted). A published citation ties only with a
 * published one of the survivor; a non-published one ties with any citation of that source.
 * `survivors` are the citations already on the surviving Item (and those an earlier pair of the
 * same run plans to move there). Order is published first, then by id, so the plan is stable.
 */
export function planExpertCitationMoves(
  mine: readonly SnapshotCitation[],
  survivors: readonly SnapshotCitation[]
): ExpertCitationPlan {
  const published = new Set(survivors.filter(c => c.status === 'published').map(c => c.source_id));
  const any = new Set(survivors.map(c => c.source_id));
  const move: SnapshotCitation[] = [];
  const keep: SnapshotCitation[] = [];
  const rank = (c: SnapshotCitation) => (c.status === 'published' ? 0 : 1);
  const ordered = [...mine].sort(
    (a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  for (const citation of ordered) {
    const tied =
      citation.status === 'published'
        ? published.has(citation.source_id)
        : any.has(citation.source_id);
    if (tied) {
      keep.push(citation);
      continue;
    }
    move.push(citation);
    any.add(citation.source_id);
    if (citation.status === 'published') published.add(citation.source_id);
  }
  return { move, keep };
}

function sanitizeCitations(raw: unknown, label: string): SnapshotCitation[] {
  const text = (row: Record<string, unknown>, field: string): string => {
    const v = readOwnPropStrict(row, field);
    if (typeof v !== 'string' || v.length === 0 || hasLoneSurrogate(v)) {
      throw new Error(`${label} returned a malformed citation (${field})`);
    }
    return v;
  };
  const nullable = (row: Record<string, unknown>, field: string): string | null => {
    const v = readOwnPropStrict(row, field);
    if (v === null || v === undefined) return null;
    if (typeof v !== 'string' || v.length === 0 || hasLoneSurrogate(v)) {
      throw new Error(`${label} returned a malformed citation (${field})`);
    }
    return v;
  };
  return denseArrayElements<unknown>(raw, MAX_DENSE_ARRAY_ITEMS).map(entry => {
    if (!isPlainRecord(entry)) throw new Error(`${label} returned a malformed citation`);
    return {
      id: text(entry, 'id'),
      master_product_id: nullable(entry, 'master_product_id'),
      item_id: nullable(entry, 'item_id'),
      source_id: text(entry, 'source_id'),
      status: text(entry, 'status'),
    };
  });
}

function sanitizeReferences(raw: unknown): RekeyReferences {
  if (!isPlainRecord(raw)) {
    throw new Error('countReferences returned a malformed object');
  }
  return {
    placeDetails: requireSafeCount(
      readOwnPropStrict(raw, 'placeDetails'),
      'countReferences.placeDetails'
    ),
    itemReviews: requireSafeCount(
      readOwnPropStrict(raw, 'itemReviews'),
      'countReferences.itemReviews'
    ),
    itemRelations: requireSafeCount(
      readOwnPropStrict(raw, 'itemRelations'),
      'countReferences.itemRelations'
    ),
    productPoints: requireSafeCount(
      readOwnPropStrict(raw, 'productPoints'),
      'countReferences.productPoints'
    ),
    reviewPoints: requireSafeCount(
      readOwnPropStrict(raw, 'reviewPoints'),
      'countReferences.reviewPoints'
    ),
  };
}

/**
 * `pending` holds the `previous_slugs` an earlier pair of the same run already plans for an
 * Item, so two pairs that merge into one Item build on each other instead of overwriting.
 * `pendingCitations` does the same for the citations an earlier pair moves onto an Item
 * (DOS/Rate#3649), so two pairs never both carry the same source to one survivor.
 */
export async function planPair(
  store: RekeyStore,
  pair: RekeyPair,
  pending: Map<string, string[]> = new Map(),
  options: RekeyPlanOptions = {},
  pendingCitations: Map<string, SnapshotCitation[]> = new Map()
): Promise<RekeyPairPlan> {
  const [safePair] = validateRekeyPairs([pair]);
  const safePending = pending instanceof Map ? pending : new Map<string, string[]>();
  const safePendingCitations =
    pendingCitations instanceof Map ? pendingCitations : new Map<string, SnapshotCitation[]>();
  const allowPlaceDuplicates =
    isPlainRecord(options) && ownProp(options, 'allowPlaceDuplicates') === true;

  const currentPrevious = (item: ItemRow): string[] =>
    safePending.get(item.id) ?? previousSlugsOf(item);
  const oldStem = slugStemFromKey(safePair!.oldKey);
  const newStem = slugStemFromKey(safePair!.newKey);
  const oldMaster = sanitizeMasterRow(
    await callStoreMethod<Promise<unknown>>(store, 'findMasterByKey', safePair!.oldKey)
  );
  const newMaster = sanitizeMasterRow(
    await callStoreMethod<Promise<unknown>>(store, 'findMasterByKey', safePair!.newKey)
  );

  if (!oldMaster && !newMaster) return blocked(safePair!, 'neither key exists');

  // The old master is gone (renamed or merged earlier): only the Item's previous_slugs may
  // still be missing (a re-key made by another tool), and the derived old slug covers it.
  if (!oldMaster && newMaster) {
    const survivor = newMaster.item_id
      ? sanitizeItemRow(
          await callStoreMethod<Promise<unknown>>(store, 'findItemById', newMaster.item_id)
        )
      : null;
    if (!survivor) return blocked(safePair!, `master ${safePair!.newKey} has no Item`);
    const before = currentPrevious(survivor);
    const after = appendPreviousSlugs(before, [oldStem], survivor.slug);
    if (SAME(before, after)) return { pair: safePair!, status: 'noop', steps: [] };
    if (newMaster.status !== 'published' || survivor.status !== 'published') {
      return blocked(
        safePair!,
        `survivor master and Item ${safePair!.newKey} must both be published`
      );
    }
    const conflict = await slugConflict(store, oldStem, [survivor.id], [newMaster.id]);
    if (conflict) return blocked(safePair!, conflict);
    return {
      pair: safePair!,
      status: 'repair',
      steps: [
        {
          kind: 'item_previous_slugs',
          rows: 1,
          itemId: survivor.id,
          itemKey: survivor.item_key,
          slug: survivor.slug,
          previousSlugsBefore: before,
          previousSlugsAfter: after,
        },
      ],
    };
  }

  const old = oldMaster!;
  const oldItem = old.item_id
    ? sanitizeItemRow(await callStoreMethod<Promise<unknown>>(store, 'findItemById', old.item_id))
    : null;
  const oldListings = requireSafeCount(
    await callStoreMethod<Promise<unknown>>(store, 'countListings', old.id),
    'countListings'
  );

  if (!newMaster) {
    // Rename in place.
    if (!oldItem)
      return blocked(
        safePair!,
        `master ${safePair!.oldKey} has no Item: run the Item backfill first`
      );
    if (!old.slug.startsWith(oldStem)) {
      return blocked(safePair!, `master slug ${old.slug} does not follow its key (${oldStem})`);
    }
    const newMasterSlug = `${newStem}${old.slug.slice(oldStem.length)}`;
    const newItemKey = itemKeyFromModelKey(safePair!.newKey);
    const keepItem = oldItem.item_key === newItemKey;
    const existingItem = keepItem
      ? oldItem
      : sanitizeItemRow(
          await callStoreMethod<Promise<unknown>>(store, 'findItemByKey', newItemKey)
        );
    if (existingItem && existingItem.id !== oldItem.id) {
      return blocked(safePair!, `Item ${newItemKey} already exists: needs a reviewed merge`);
    }
    const newItemSlug = keepItem ? oldItem.slug : newStem;
    const slugOwner = sanitizeItemRow(
      await callStoreMethod<Promise<unknown>>(store, 'findItemBySlug', newItemSlug)
    );
    if (slugOwner && slugOwner.id !== oldItem.id) {
      return blocked(
        safePair!,
        `slug ${newItemSlug} is already the slug of Item ${slugOwner.item_key}`
      );
    }
    const masterSlugOwner = sanitizeMasterRow(
      await callStoreMethod<Promise<unknown>>(store, 'findMasterBySlug', newMasterSlug)
    );
    if (masterSlugOwner && masterSlugOwner.id !== old.id) {
      return blocked(safePair!, `master slug ${newMasterSlug} is already taken`);
    }
    if (!keepItem) {
      // The Item changes key and slug for every master on it: a sibling variant would keep its
      // old model_key under a renamed Item and 404.
      const siblings = requireSafeCount(
        await callStoreMethod<Promise<unknown>>(store, 'countMastersOfItem', oldItem.id, old.id),
        'countMastersOfItem'
      );
      if (siblings > 0) {
        return blocked(
          safePair!,
          `Item ${oldItem.item_key} has ${siblings} other master(s): re-key them together, by hand`
        );
      }
    }
    const before = currentPrevious(oldItem);
    const oldSlugs = [old.slug, oldItem.slug, oldStem].filter(s => s !== newItemSlug);
    for (const slug of oldSlugs) {
      if (before.includes(slug)) continue;
      const conflict = await slugConflict(store, slug, [oldItem.id], [old.id]);
      if (conflict) return blocked(safePair!, conflict);
    }
    const after = appendPreviousSlugs(before, oldSlugs, newItemSlug);
    const steps: RekeyStep[] = [];
    if (!keepItem || newItemSlug !== oldItem.slug || !SAME(before, after)) {
      steps.push({
        kind: 'item_rename',
        rows: 1,
        itemId: oldItem.id,
        fromKey: oldItem.item_key,
        toKey: newItemKey,
        fromSlug: oldItem.slug,
        toSlug: newItemSlug,
        previousSlugsBefore: before,
        previousSlugsAfter: after,
      });
    }
    steps.push({
      kind: 'master_rename',
      rows: 1,
      masterId: old.id,
      fromKey: safePair!.oldKey,
      toKey: safePair!.newKey,
      fromSlug: old.slug,
      toSlug: newMasterSlug,
    });
    return { pair: safePair!, status: 'rename', steps, listings: oldListings };
  }

  // Merge into the master that already holds the new key.
  const survivor = newMaster.item_id
    ? sanitizeItemRow(
        await callStoreMethod<Promise<unknown>>(store, 'findItemById', newMaster.item_id)
      )
    : null;
  if (!survivor) return blocked(safePair!, `master ${safePair!.newKey} has no Item`);
  if (newMaster.status !== 'published' || survivor.status !== 'published') {
    return blocked(
      safePair!,
      `survivor master and Item ${safePair!.newKey} must both be published`
    );
  }
  const listings = oldListings;
  const alerts = requireSafeCount(
    await callStoreMethod<Promise<unknown>>(store, 'countAlerts', old.id),
    'countAlerts'
  );
  const archiveMaster = old.status !== 'archived';
  const archiveItem = Boolean(
    oldItem && oldItem.id !== survivor.id && oldItem.status !== 'archived'
  );
  // DOS/Rate#3649: the old master's expert_citations go to the survivor (deduped by source).
  const oldCitations = sanitizeCitations(
    await callStoreMethod<Promise<unknown>>(
      store,
      'listExpertCitations',
      old.id,
      oldItem && oldItem.id !== survivor.id ? oldItem.id : null
    ),
    'listExpertCitations'
  );
  // An archived master only gives citations to the survivor it was merged into (`rekeyed_into`):
  // pointing it at another master must not strand them again.
  const mergedElsewhere =
    old.status === 'archived' && stringOrNull(old.metadata?.rekeyed_into) !== newMaster.model_key;
  const ownCitations = mergedElsewhere
    ? []
    : oldCitations.filter(c => c.master_product_id === old.id);
  const itemLevelCitations = oldCitations.filter(c => c.master_product_id === null);
  let citationPlan: ExpertCitationPlan = { move: [], keep: [] };
  if (ownCitations.length > 0) {
    const survivorCitations = sanitizeCitations(
      await callStoreMethod<Promise<unknown>>(
        store,
        'listExpertCitations',
        newMaster.id,
        survivor.id
      ),
      'listExpertCitations'
    ).filter(c => c.master_product_id !== old.id);
    citationPlan = planExpertCitationMoves(ownCitations, [
      ...survivorCitations,
      ...(safePendingCitations.get(survivor.id) ?? []),
    ]);
  }
  // A merge that already finished (old rows archived, nothing left to move) only refreshes.
  const pendingMerge =
    archiveMaster || archiveItem || listings > 0 || alerts > 0 || citationPlan.move.length > 0;
  let relationPlan: ItemRelationPlan | null = null;
  if (pendingMerge) {
    if (archiveItem) {
      const siblings = requireSafeCount(
        await callStoreMethod<Promise<unknown>>(store, 'countMastersOfItem', oldItem!.id, old.id),
        'countMastersOfItem'
      );
      if (siblings > 0) {
        return blocked(
          safePair!,
          `Item ${oldItem!.item_key} has ${siblings} other master(s): archiving it would 404 them`
        );
      }
      if (itemLevelCitations.length > 0) {
        return blocked(
          safePair!,
          `Item ${oldItem!.item_key} has ${itemLevelCitations.length} item-level expert citation(s) (no master): archiving it would orphan them`
        );
      }
      // Listings on the Item without a cluster_id are neither moved nor counted: archiving the
      // Item would hide them.
      const onItem = requireSafeCount(
        await callStoreMethod<Promise<unknown>>(store, 'countItemListings', oldItem!.id),
        'countItemListings'
      );
      if (onItem > listings) {
        return blocked(
          safePair!,
          `Item ${oldItem!.item_key} has ${onItem - listings} listing(s) outside the old master (cluster_id empty): archiving it would hide them`
        );
      }
    }
    const manual = requireSafeCount(
      await callStoreMethod<Promise<unknown>>(store, 'countManualListings', old.id),
      'countManualListings'
    );
    if (manual > 0) {
      return blocked(
        safePair!,
        `${manual} listing(s) have variant_source 'manual': the trigger would not move them`
      );
    }
    if (alerts > 0) {
      const collisions = requireSafeCount(
        await callStoreMethod<Promise<unknown>>(
          store,
          'countAlertCollisions',
          old.id,
          newMaster.id
        ),
        'countAlertCollisions'
      );
      if (collisions > 0) {
        return blocked(
          safePair!,
          `${collisions} price alert(s) would collide on (master_product_id, client_fingerprint): resolve them first`
        );
      }
    }
    // Item-level rows already on the surviving Item are not touched by the merge.
    const refs = sanitizeReferences(
      await callStoreMethod<Promise<unknown>>(
        store,
        'countReferences',
        old.id,
        oldItem && oldItem.id !== survivor.id ? oldItem.id : null
      )
    );
    // DOS/Rate#2533: a duplicate place keeps its place_details on the archived master; the merge
    // only goes ahead when the survivor holds its own place_details row.
    let placeDetailsBlock = refs.placeDetails;
    if (allowPlaceDuplicates && refs.placeDetails > 0) {
      const survivorRefs = sanitizeReferences(
        await callStoreMethod<Promise<unknown>>(store, 'countReferences', newMaster.id, null)
      );
      if (survivorRefs.placeDetails === 0) {
        return blocked(
          safePair!,
          'the surviving master has no place_details: not a place duplicate'
        );
      }
      placeDetailsBlock = 0;
    }
    // DOS/Rate#3460: item_relations move to the survivor instead of blocking the merge.
    if (refs.itemRelations > 0 && oldItem) {
      relationPlan = planItemRelationMoves(
        oldItem.id,
        survivor.id,
        sanitizeRelations(
          await callStoreMethod<Promise<unknown>>(store, 'listItemRelations', oldItem.id),
          'listItemRelations'
        ),
        sanitizeRelations(
          await callStoreMethod<Promise<unknown>>(store, 'listItemRelations', survivor.id),
          'listItemRelations'
        )
      );
    }
    // The category trigger on item_relations judges the moved row against the survivor's category:
    // a different category could reject a move in the middle of the apply, so block it here.
    if (relationPlan && relationPlan.move.length > 0 && oldItem) {
      const [fromCategory, toCategory] = [
        await callStoreMethod<Promise<unknown>>(store, 'findItemCategory', oldItem.id),
        await callStoreMethod<Promise<unknown>>(store, 'findItemCategory', survivor.id),
      ];
      if (fromCategory !== toCategory) {
        return blocked(
          safePair!,
          `${relationPlan.move.length} item_relations would move to an Item of another category (the category trigger may reject them): not planned`
        );
      }
    }
    if (relationPlan && relationPlan.lost.length > 0) {
      return blocked(
        safePair!,
        `${relationPlan.lost.length} published item_relations would be archived as a duplicate of a non-published one on the surviving Item (ids ${relationPlan.lost.map(r => r.id).join(', ')}): publish or remove the survivor's copy first`
      );
    }
    const stuck = [
      placeDetailsBlock > 0 ? `${placeDetailsBlock} place_details` : '',
      refs.itemReviews > 0 ? `${refs.itemReviews} Item-direct review(s)` : '',
    ].filter(Boolean);
    if (stuck.length > 0) {
      return blocked(safePair!, `rows that a merge does not move: ${stuck.join(', ')}`);
    }
  }
  const before = currentPrevious(survivor);
  // The old Item's own previous_slugs move to the survivor too, or their URLs would 404.
  const oldSlugs = [
    old.slug,
    oldItem?.slug ?? '',
    oldStem,
    ...(oldItem ? currentPrevious(oldItem) : []),
  ].filter(slug => slug && slug !== survivor.slug);
  const allowedItems = [survivor.id, ...(oldItem ? [oldItem.id] : [])];
  for (const slug of oldSlugs) {
    if (before.includes(slug)) continue;
    const conflict = await slugConflict(store, slug, allowedItems, [old.id, newMaster.id]);
    if (conflict) return blocked(safePair!, conflict);
  }
  const steps: RekeyStep[] = [];
  const after = appendPreviousSlugs(before, oldSlugs, survivor.slug);
  if (!SAME(before, after)) {
    steps.push({
      kind: 'item_previous_slugs',
      rows: 1,
      itemId: survivor.id,
      itemKey: survivor.item_key,
      slug: survivor.slug,
      previousSlugsBefore: before,
      previousSlugsAfter: after,
    });
  }
  if (listings > 0) {
    steps.push({
      kind: 'move_listings',
      rows: listings,
      fromMasterId: old.id,
      toMasterId: newMaster.id,
      toItemId: survivor.id,
    });
  }
  if (alerts > 0) {
    steps.push({
      kind: 'move_alerts',
      rows: alerts,
      fromMasterId: old.id,
      toMasterId: newMaster.id,
    });
  }
  if (relationPlan && oldItem && relationPlan.move.length > 0) {
    steps.push({
      kind: 'move_item_relations',
      rows: relationPlan.move.length,
      fromItemId: oldItem.id,
      toItemId: survivor.id,
      relationIds: relationPlan.move.map(r => r.id),
    });
  }
  if (relationPlan && oldItem && relationPlan.drop.length > 0) {
    steps.push({
      kind: 'drop_item_relations',
      rows: relationPlan.drop.length,
      itemId: oldItem.id,
      relationIds: relationPlan.drop.map(r => r.id),
    });
  }
  if (citationPlan.move.length > 0) {
    steps.push({
      kind: 'move_expert_citations',
      rows: citationPlan.move.length,
      fromMasterId: old.id,
      toMasterId: newMaster.id,
      toItemId: survivor.id,
      citationIds: citationPlan.move.map(c => c.id),
      kept: citationPlan.keep.length,
    });
    safePendingCitations.set(survivor.id, [
      ...(safePendingCitations.get(survivor.id) ?? []),
      ...citationPlan.move,
    ]);
  }
  if (archiveMaster) {
    steps.push({
      kind: 'archive_master',
      rows: 1,
      masterId: old.id,
      modelKey: safePair!.oldKey,
      intoKey: safePair!.newKey,
    });
  }
  if (archiveItem) {
    steps.push({ kind: 'archive_item', rows: 1, itemId: oldItem!.id, itemKey: oldItem!.item_key });
  }
  // Always last, so a run resumed after an outage still refreshes the survivor.
  steps.push({ kind: 'refresh_stats', rows: 0, masterId: newMaster.id, itemId: survivor.id });
  return {
    pair: safePair!,
    status: steps.every(step => step.rows === 0) ? 'noop' : 'merge',
    steps,
    listings: oldListings,
    ...(citationPlan.move.length + citationPlan.keep.length > 0
      ? {
          citations: { move: citationPlan.move.length, keep: citationPlan.keep.length },
          citationRows: citationRowPlans(citationPlan),
        }
      : {}),
  };
}

/**
 * Every pair is planned against the state before the run, so two renames that aim at the same
 * target each look free: a unique-constraint failure partway through an apply at best, duplicate
 * keys at worst (DOS/Rate#3031). Several pairs may share a new key only when that key already
 * exists (then each is a merge). When it does not exist yet, every pair that renames to the same
 * master key, master slug, Item key or Item slug is BLOCKED, not chained: chaining would make
 * the order decide which master keeps the key and plan merges into a master that does not exist
 * yet, and a data write is easier to review as two runs. The reason names the pairs: rename one
 * in a first run, then the rest merge into it in a later run. Blocking all of them keeps the
 * result independent of the order of the pairs.
 */
function blockRenameCollisions(plans: readonly RekeyPairPlan[]): RekeyPairPlan[] {
  // target -> pair index -> the row that takes it: two pairs on one Item (siblings that keep
  // the Item key) both rewrite that Item to the same value, which collides with nothing.
  const claims = new Map<string, Map<number, string>>();
  const claim = (target: string, index: number, row: string): void => {
    const owners = claims.get(target) ?? new Map<number, string>();
    owners.set(index, row);
    claims.set(target, owners);
  };
  plans.forEach((plan, index) => {
    if (plan.status !== 'rename') return;
    for (const step of plan.steps) {
      if (step.kind === 'master_rename') {
        claim(`master key ${step.toKey}`, index, step.masterId);
        claim(`master slug ${step.toSlug}`, index, step.masterId);
      } else if (step.kind === 'item_rename') {
        claim(`Item key ${step.toKey}`, index, step.itemId);
        claim(`Item slug ${step.toSlug}`, index, step.itemId);
      }
    }
  });
  // One reason per set of colliding pairs, naming every target they share.
  const groups = new Map<string, { indexes: number[]; targets: string[] }>();
  for (const [target, owners] of claims) {
    if (new Set(owners.values()).size < 2) continue;
    const indexes = [...owners.keys()].sort((a, b) => a - b);
    const id = indexes.join(',');
    const group = groups.get(id) ?? { indexes, targets: [] };
    group.targets.push(target);
    groups.set(id, group);
  }
  const reasons = new Map<number, string[]>();
  for (const { indexes, targets } of groups.values()) {
    const olds = indexes.map(i => plans[i]!.pair.oldKey).join(', ');
    const reason = `${indexes.length} pairs (${olds}) rename to the same ${targets.join(', ')}, which none of them has yet: rename one in a first run, then merge the rest in a later run`;
    for (const i of indexes) reasons.set(i, [...(reasons.get(i) ?? []), reason]);
  }
  return plans.map((plan, index) => {
    const found = reasons.get(index);
    if (!found) return plan;
    const result = blocked(plan.pair, found.join('; '));
    // Keep the listing count so the dry run still shows what the old master holds.
    return plan.listings === undefined ? result : { ...result, listings: plan.listings };
  });
}

export async function planRekey(
  store: RekeyStore,
  pairs: readonly RekeyPair[],
  options: RekeyPlanOptions = {}
): Promise<RekeyPlan> {
  const independent: RekeyPairPlan[] = [];
  const pending = new Map<string, string[]>();
  const pendingCitations = new Map<string, SnapshotCitation[]>();
  for (const pair of validateRekeyPairs(pairs)) {
    const pairPlan = await planPair(store, pair, pending, options, pendingCitations);
    for (const step of pairPlan.steps) {
      if (step.kind === 'item_rename' || step.kind === 'item_previous_slugs') {
        pending.set(step.itemId, [...step.previousSlugsAfter]);
      }
    }
    independent.push(pairPlan);
  }
  const planned = blockRenameCollisions(independent);
  return {
    pairs: planned,
    rows: planned.reduce((sum, p) => sum + p.steps.reduce((s, step) => s + step.rows, 0), 0),
    blocked: planned.filter(p => p.status === 'blocked'),
  };
}

/**
 * `--citation-repoint` (DOS/Rate#3649): per `archived_slug=survivor_slug`, moves only the archived
 * master's expert citations to the survivor, with the merge's dedupe. Blocked unless the archived
 * master really was merged into that survivor (`rekeyed_into` = the survivor's key) and both
 * sides are in the state a finished merge leaves (archived, published). Writes nothing else.
 */
export async function planCitationRepoints(
  store: RekeyStore,
  repoints: readonly CitationRepoint[]
): Promise<RekeyPlan> {
  const pending = new Map<string, SnapshotCitation[]>();
  const pairs: RekeyPairPlan[] = [];
  for (const { archivedSlug, survivorSlug } of repoints) {
    const asPair = { oldKey: archivedSlug, newKey: survivorSlug };
    const old = sanitizeMasterRow(
      await callStoreMethod<Promise<unknown>>(store, 'findMasterBySlug', archivedSlug)
    );
    const survivor = sanitizeMasterRow(
      await callStoreMethod<Promise<unknown>>(store, 'findMasterBySlug', survivorSlug)
    );
    if (!old) {
      pairs.push(blocked(asPair, `no master has the slug ${archivedSlug}`));
      continue;
    }
    if (!survivor) {
      pairs.push(blocked(asPair, `no master has the slug ${survivorSlug}`));
      continue;
    }
    const pair = { oldKey: old.model_key, newKey: survivor.model_key };
    const reason = ((): string | null => {
      if (old.id === survivor.id) return 'the two slugs are one master';
      if (old.status !== 'archived') return `master ${old.model_key} is not archived`;
      if (stringOrNull(old.metadata?.rekeyed_into) !== survivor.model_key) {
        return `master ${old.model_key} was not merged into ${survivor.model_key} (rekeyed_into does not match)`;
      }
      if (survivor.status !== 'published') return `survivor ${survivor.model_key} is not published`;
      if (!survivor.item_id) return `survivor ${survivor.model_key} has no Item`;
      return null;
    })();
    if (reason) {
      pairs.push(blocked(pair, reason));
      continue;
    }
    const survivorItemId = survivor.item_id!;
    const own = sanitizeCitations(
      await callStoreMethod<Promise<unknown>>(store, 'listExpertCitations', old.id, null),
      'listExpertCitations'
    ).filter(c => c.master_product_id === old.id);
    const survivors = sanitizeCitations(
      await callStoreMethod<Promise<unknown>>(
        store,
        'listExpertCitations',
        survivor.id,
        survivorItemId
      ),
      'listExpertCitations'
    ).filter(c => c.master_product_id !== old.id);
    const citationPlan = planExpertCitationMoves(own, [
      ...survivors,
      ...(pending.get(survivorItemId) ?? []),
    ]);
    const steps: RekeyStep[] =
      citationPlan.move.length > 0
        ? [
            {
              kind: 'move_expert_citations',
              rows: citationPlan.move.length,
              fromMasterId: old.id,
              toMasterId: survivor.id,
              toItemId: survivorItemId,
              citationIds: citationPlan.move.map(c => c.id),
              kept: citationPlan.keep.length,
            },
          ]
        : [];
    pending.set(survivorItemId, [...(pending.get(survivorItemId) ?? []), ...citationPlan.move]);
    pairs.push({
      pair,
      status: steps.length > 0 ? 'repair' : 'noop',
      steps,
      citations: { move: citationPlan.move.length, keep: citationPlan.keep.length },
      citationRows: citationRowPlans(citationPlan),
    });
  }
  return {
    pairs,
    rows: pairs.reduce((sum, p) => sum + p.steps.reduce((s, step) => s + step.rows, 0), 0),
    blocked: pairs.filter(p => p.status === 'blocked'),
  };
}

/** The dry-run text: every planned row change, per pair. */
export function formatRekeyPlan(plan: RekeyPlan): string {
  if (!isPlainRecord(plan)) {
    throw new Error('formatRekeyPlan requires a plain plan object');
  }
  const rawPairs = readOwnPropStrict(plan, 'pairs');
  const rawRows = readOwnPropStrict(plan, 'rows');
  const rawBlocked = readOwnPropStrict(plan, 'blocked');
  if (rawPairs === OWN_PROP_THREW || rawRows === OWN_PROP_THREW || rawBlocked === OWN_PROP_THREW) {
    throw new Error('formatRekeyPlan could not read plan properties');
  }
  const pairs = denseArrayElements<unknown>(rawPairs, MAX_PAIRS).filter(isPlainRecord);
  const blockedList = denseArrayElements<unknown>(rawBlocked, MAX_PAIRS);
  const safeRows =
    typeof rawRows === 'number' && Number.isSafeInteger(rawRows) && rawRows >= 0
      ? Object.is(rawRows, -0)
        ? 0
        : rawRows
      : 0;
  const cleanText = (v: unknown, fallback = ''): string =>
    typeof v === 'string' ? sanitizeUtf16(v).replace(/\p{Cc}+/gu, ' ') : fallback;

  const lines: string[] = [];
  const statusCounts = new Map<string, number>();
  pairs.forEach((p, index) => {
    const rawPair = ownProp(p, 'pair');
    const oldKey = isPlainRecord(rawPair)
      ? cleanText(ownProp(rawPair, 'oldKey'), '(unknown)')
      : '(unknown)';
    const newKey = isPlainRecord(rawPair)
      ? cleanText(ownProp(rawPair, 'newKey'), '(unknown)')
      : '(unknown)';
    const status = cleanText(ownProp(p, 'status'), 'unknown');
    statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
    lines.push(`[${index + 1}/${pairs.length}] ${status.toUpperCase()} ${oldKey} -> ${newKey}`);
    const listings = ownProp(p, 'listings');
    if (typeof listings === 'number' && Number.isSafeInteger(listings) && listings >= 0) {
      lines.push(`  listings on the old master: ${Object.is(listings, -0) ? 0 : listings}`);
    }
    const citations = ownProp(p, 'citations');
    if (isPlainRecord(citations)) {
      const count = (v: unknown): number =>
        typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? (Object.is(v, -0) ? 0 : v) : 0;
      lines.push(
        `  expert_citations on the old master: ${count(ownProp(citations, 'move'))} to move to the survivor, ${count(ownProp(citations, 'keep'))} left on it (the survivor already cites the same source)`
      );
    }
    const citationRows = ownProp(p, 'citationRows');
    if (safeIsArray(citationRows)) {
      for (const row of denseArrayElements<unknown>(citationRows, MAX_DENSE_ARRAY_ITEMS)) {
        if (!isPlainRecord(row)) continue;
        lines.push(
          `    citation ${cleanText(ownProp(row, 'id'))} source ${cleanText(ownProp(row, 'source_id'))} [${cleanText(ownProp(row, 'status'))}]: ${ownProp(row, 'action') === 'move' ? 'move to the survivor' : 'stays (the survivor already cites this source)'}`
        );
      }
    }
    const reason = ownProp(p, 'reason');
    if (typeof reason === 'string' && reason.length > 0) {
      lines.push(`  reason: ${cleanText(reason)}`);
    }
    const steps = denseArrayElements<unknown>(ownProp(p, 'steps')).filter(isPlainRecord);
    for (const step of steps) {
      const kind = ownProp(step, 'kind');
      switch (kind) {
        case 'item_rename':
          lines.push(
            `  items(${cleanText(ownProp(step, 'itemId'))}): item_key ${cleanText(ownProp(step, 'fromKey'))} -> ${cleanText(ownProp(step, 'toKey'))}; slug ${cleanText(ownProp(step, 'fromSlug'))} -> ${cleanText(ownProp(step, 'toSlug'))}`,
            `    previous_slugs ${safeJsonStringify(ownProp(step, 'previousSlugsBefore'))} -> ${safeJsonStringify(ownProp(step, 'previousSlugsAfter'))}`
          );
          break;
        case 'item_previous_slugs':
          lines.push(
            `  items(${cleanText(ownProp(step, 'itemId'))}) ${cleanText(ownProp(step, 'itemKey'))} (slug ${cleanText(ownProp(step, 'slug'))}):`,
            `    previous_slugs ${safeJsonStringify(ownProp(step, 'previousSlugsBefore'))} -> ${safeJsonStringify(ownProp(step, 'previousSlugsAfter'))}`
          );
          break;
        case 'master_rename':
          lines.push(
            `  master_products(${cleanText(ownProp(step, 'masterId'))}): model_key ${cleanText(ownProp(step, 'fromKey'))} -> ${cleanText(ownProp(step, 'toKey'))}; slug ${cleanText(ownProp(step, 'fromSlug'))} -> ${cleanText(ownProp(step, 'toSlug'))}`
          );
          break;
        case 'move_listings': {
          const rows = ownProp(step, 'rows');
          const safeStepRows =
            typeof rows === 'number' && Number.isSafeInteger(rows) && rows >= 0
              ? Object.is(rows, -0)
                ? 0
                : rows
              : 0;
          lines.push(
            `  products: ${safeStepRows} listing(s) cluster_id ${cleanText(ownProp(step, 'fromMasterId'))} -> ${cleanText(ownProp(step, 'toMasterId'))}, item_id -> ${cleanText(ownProp(step, 'toItemId'))}`
          );
          break;
        }
        case 'move_alerts': {
          const rows = ownProp(step, 'rows');
          const safeStepRows =
            typeof rows === 'number' && Number.isSafeInteger(rows) && rows >= 0
              ? Object.is(rows, -0)
                ? 0
                : rows
              : 0;
          lines.push(
            `  price_alerts: ${safeStepRows} alert(s) master_product_id ${cleanText(ownProp(step, 'fromMasterId'))} -> ${cleanText(ownProp(step, 'toMasterId'))}`
          );
          break;
        }
        case 'move_item_relations': {
          const rows = ownProp(step, 'rows');
          const n =
            typeof rows === 'number' && Number.isSafeInteger(rows) && rows >= 0
              ? Object.is(rows, -0)
                ? 0
                : rows
              : 0;
          lines.push(
            `  item_relations: ${n} relation(s) re-pointed from Item ${cleanText(ownProp(step, 'fromItemId'))} to Item ${cleanText(ownProp(step, 'toItemId'))}`
          );
          break;
        }
        case 'drop_item_relations': {
          const rows = ownProp(step, 'rows');
          const n =
            typeof rows === 'number' && Number.isSafeInteger(rows) && rows >= 0
              ? Object.is(rows, -0)
                ? 0
                : rows
              : 0;
          lines.push(
            `  item_relations: ${n} relation(s) of Item ${cleanText(ownProp(step, 'itemId'))} archived (would become a self-relation or a duplicate)`
          );
          break;
        }
        case 'move_expert_citations': {
          const rows = ownProp(step, 'rows');
          const n =
            typeof rows === 'number' && Number.isSafeInteger(rows) && rows >= 0
              ? Object.is(rows, -0)
                ? 0
                : rows
              : 0;
          lines.push(
            `  expert_citations: ${n} citation(s) master_product_id ${cleanText(ownProp(step, 'fromMasterId'))} -> ${cleanText(ownProp(step, 'toMasterId'))}, item_id -> ${cleanText(ownProp(step, 'toItemId'))}`
          );
          break;
        }
        case 'archive_master':
          lines.push(
            `  master_products(${cleanText(ownProp(step, 'masterId'))}) ${cleanText(ownProp(step, 'modelKey'))}: status -> archived`
          );
          break;
        case 'archive_item':
          lines.push(
            `  items(${cleanText(ownProp(step, 'itemId'))}) ${cleanText(ownProp(step, 'itemKey'))}: status -> archived`
          );
          break;
        case 'refresh_stats':
          lines.push(
            `  refresh_master_market_stats(${cleanText(ownProp(step, 'masterId'))}); refresh_item_stats(${cleanText(ownProp(step, 'itemId'))})`
          );
          break;
      }
    }
    if (steps.length === 0 && status !== 'blocked') lines.push('  nothing to do');
  });
  const countStatus = (status: RekeyPairStatus) => statusCounts.get(status) ?? 0;
  lines.push(
    `pairs: ${pairs.length} (rename ${countStatus('rename')}, merge ${countStatus('merge')}, repair ${countStatus('repair')}, noop ${countStatus('noop')}, blocked ${countStatus('blocked')})`
  );
  lines.push(`planned row writes: ${safeRows}; blocked pairs: ${blockedList.length}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Snapshot and revert plan (DOS/Rate#2460)                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface SnapshotListing {
  readonly id: string;
  readonly cluster_id: string | null;
  readonly item_id: string | null;
}

export interface SnapshotAlert {
  readonly id: string;
  readonly master_product_id: string;
}

/** An `item_relations` row as it is before a merge moves or archives it (DOS/Rate#3460). */
export interface SnapshotRelation {
  readonly id: string;
  readonly source_item_id: string;
  readonly target_item_id: string;
  readonly relation_type: string;
  readonly role_label: string | null;
  readonly phase_or_scope: string | null;
  readonly status: string;
}

/** An `expert_citations` row as it is before a merge moves it (DOS/Rate#3649). */
export interface SnapshotCitation {
  readonly id: string;
  readonly master_product_id: string | null;
  readonly item_id: string | null;
  readonly source_id: string;
  readonly status: string;
}

export interface SnapshotMaster {
  readonly id: string;
  readonly model_key: string;
  readonly slug: string;
  readonly status: string;
  readonly item_id: string | null;
  /** The re-key markers as they are before the run (`null`: not set). */
  readonly rekeyed_from: string | null;
  readonly rekeyed_into: string | null;
}

export interface SnapshotItem {
  readonly id: string;
  readonly item_key: string;
  readonly slug: string;
  readonly status: string;
  readonly previous_slugs: readonly string[];
}

export interface RekeyPairSnapshot {
  readonly oldKey: string;
  readonly newKey: string;
  readonly status: RekeyPairStatus;
  readonly masters: readonly SnapshotMaster[];
  readonly items: readonly SnapshotItem[];
  /** Listings a `move_listings` step moves, as they are before the move. */
  readonly listings: readonly SnapshotListing[];
  /** Alerts a `move_alerts` step moves, as they are before the move. */
  readonly alerts: readonly SnapshotAlert[];
  /**
   * Every relation of the old Item as it is before the run, when the pair moves or archives
   * relations (absent in snapshots taken before DOS/Rate#3460).
   */
  readonly relations?: readonly SnapshotRelation[];
  /**
   * The `expert_citations` a `move_expert_citations` step moves, as they are before the move
   * (absent in snapshots taken before DOS/Rate#3649).
   */
  readonly citations?: readonly SnapshotCitation[];
  readonly steps: readonly RekeyStep[];
}

export interface RekeySnapshot {
  readonly version: 1;
  readonly issue: 'DOS/Rate#2460';
  readonly createdAt: string;
  /** The `--expect` of the run: rows the plan writes. */
  readonly plannedRows: number;
  readonly pairs: readonly RekeyPairSnapshot[];
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function snapshotMaster(row: MasterRow): SnapshotMaster {
  return {
    id: row.id,
    model_key: row.model_key,
    slug: row.slug,
    status: row.status,
    item_id: row.item_id,
    rekeyed_from: stringOrNull(row.metadata?.rekeyed_from),
    rekeyed_into: stringOrNull(row.metadata?.rekeyed_into),
  };
}

function snapshotItem(row: ItemRow): SnapshotItem {
  return {
    id: row.id,
    item_key: row.item_key,
    slug: row.slug,
    status: row.status,
    previous_slugs: previousSlugsOf(row),
  };
}

/**
 * Reads the rows the plan is about to change, before the first write. Throws when a row the
 * plan names is gone or its listing/alert ids do not add up to the plan's row counts.
 */
export async function buildRekeySnapshot(
  store: RekeyStore,
  plan: RekeyPlan,
  now: Date = new Date()
): Promise<RekeySnapshot> {
  if (!safeIsValidDate(now)) {
    throw new Error('snapshot timestamp must be a valid Date');
  }
  const pairs: RekeyPairSnapshot[] = [];
  for (const pairPlan of plan.pairs) {
    if (pairPlan.steps.length === 0) continue;
    const masters = new Map<string, SnapshotMaster>();
    const items = new Map<string, SnapshotItem>();
    const itemIds = new Set<string>();
    for (const key of [pairPlan.pair.oldKey, pairPlan.pair.newKey]) {
      const master = await store.findMasterByKey(key);
      if (!master) continue;
      masters.set(master.id, snapshotMaster(master));
      if (master.item_id) itemIds.add(master.item_id);
    }
    let listings: SnapshotListing[] = [];
    let alerts: SnapshotAlert[] = [];
    let relations: SnapshotRelation[] = [];
    let citations: SnapshotCitation[] = [];
    for (const step of pairPlan.steps) {
      if ('itemId' in step) itemIds.add(step.itemId);
      if (step.kind === 'move_listings') {
        itemIds.add(step.toItemId);
        listings = await store.listListings(step.fromMasterId);
        if (listings.length !== step.rows) {
          throw new Error(
            `snapshot: ${listings.length} listing(s) on ${pairPlan.pair.oldKey}, the plan moves ${step.rows}: the rows changed after the plan; re-run to re-plan`
          );
        }
      } else if (step.kind === 'move_item_relations' || step.kind === 'drop_item_relations') {
        const itemId = step.kind === 'move_item_relations' ? step.fromItemId : step.itemId;
        itemIds.add(itemId);
        if (step.kind === 'move_item_relations') itemIds.add(step.toItemId);
        relations = await store.listItemRelations(itemId);
        const known = new Set(relations.map(r => r.id));
        const missing = step.relationIds.filter(id => !known.has(id));
        if (missing.length > 0) {
          throw new Error(
            `snapshot: ${missing.length} item_relations row(s) of ${pairPlan.pair.oldKey} named by the plan are gone: the rows changed after the plan; re-run to re-plan`
          );
        }
      } else if (step.kind === 'move_expert_citations') {
        itemIds.add(step.toItemId);
        const ids = new Set(step.citationIds);
        const all = await store.listExpertCitations(step.fromMasterId, null);
        citations = all.filter(c => ids.has(c.id) && c.master_product_id === step.fromMasterId);
        if (citations.length !== ids.size) {
          throw new Error(
            `snapshot: ${ids.size - citations.length} expert_citations row(s) of ${pairPlan.pair.oldKey} named by the plan are gone: the rows changed after the plan; re-run to re-plan`
          );
        }
      } else if (step.kind === 'move_alerts') {
        alerts = await store.listAlerts(step.fromMasterId);
        if (alerts.length !== step.rows) {
          throw new Error(
            `snapshot: ${alerts.length} alert(s) on ${pairPlan.pair.oldKey}, the plan moves ${step.rows}: the rows changed after the plan; re-run to re-plan`
          );
        }
      }
    }
    for (const id of itemIds) {
      const item = await store.findItemById(id);
      if (!item) throw new Error(`snapshot: Item ${id} named by the plan no longer exists`);
      items.set(item.id, snapshotItem(item));
    }
    pairs.push({
      oldKey: pairPlan.pair.oldKey,
      newKey: pairPlan.pair.newKey,
      status: pairPlan.status,
      masters: [...masters.values()],
      items: [...items.values()],
      listings,
      alerts,
      ...(relations.length > 0 ? { relations } : {}),
      ...(citations.length > 0 ? { citations } : {}),
      steps: pairPlan.steps,
    });
  }
  return {
    version: 1,
    issue: 'DOS/Rate#2460',
    createdAt: now.toISOString(),
    plannedRows: plan.rows,
    pairs,
  };
}

/** `rekey-2026-12-03T10-15-00-123Z.json`: sortable, no characters a shell or a CI artifact dislikes. */
export function snapshotFileName(now: Date = new Date()): string {
  if (!safeIsValidDate(now)) {
    throw new Error('snapshot timestamp must be a valid Date');
  }
  return `rekey-${now.toISOString().replace(/[:.]/g, '-')}.json`;
}

/** Where the snapshot is written; returns the path. Injected so tests run without a disk. */
export type SnapshotWriter = (snapshot: RekeySnapshot) => Promise<string>;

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

/**
 * Reads a snapshot file from disk via symlink-free parent validation, regular-file `lstat` check,
 * `O_RDONLY | O_NOFOLLOW` open, `fstat` regular-file/size check, bounded chunked read, and raw /
 * JSON-escaped lone UTF-16 surrogate rejection before `JSON.parse`.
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
  if (!Number.isSafeInteger(st.size) || st.size < 0) {
    throw new Error(`snapshot file has invalid file size (${st.size} bytes)`);
  }
  if (st.size > MAX_SNAPSHOT_FILE_BYTES) {
    throw new Error(
      `snapshot file exceeds maximum allowed size (${st.size} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
    );
  }
  const text = await readRegularFileUtf8NoFollow(
    resolvedPath,
    MAX_SNAPSHOT_FILE_BYTES,
    'snapshot file',
    openFn
  );
  if (hasLoneSurrogate(text) || hasJsonEscapedLoneSurrogate(text)) {
    throw new Error('snapshot file contains lone UTF-16 surrogates');
  }
  return text;
}

/**
 * Writes `<dir>/rekey-<timestamp>.json` (never overwrites, mode 0o600, symlink-safe,
 * size-bounded), then reads it back via bounded `O_NOFOLLOW` reader and compares:
 * a snapshot that is not on disk and intact is the same as no snapshot.
 */
export function createFileSnapshotWriter(
  dir: string = DEFAULT_SNAPSHOT_DIR,
  deps?: FileSnapshotWriterDeps
): SnapshotWriter {
  const safeDir = validateSafePathArg(dir, '--snapshot-dir');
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
    if (hasLoneSurrogate(text) || hasJsonEscapedLoneSurrogate(text)) {
      throw new Error('snapshot contains lone UTF-16 surrogates');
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
    const realDir = await realpathFn(resolvedDir);
    const resolvedRealFile = path.resolve(realDir, filename);
    if (
      path.dirname(resolvedRealFile) !== realDir ||
      path.basename(resolvedRealFile) !== filename
    ) {
      throw new Error(`snapshot path escapes snapshot directory: ${filename}`);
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
    const realFile = await realpathFn(file);
    if (path.dirname(realFile) !== realDir || path.basename(realFile) !== filename) {
      throw new Error(`snapshot path escapes snapshot directory: ${filename}`);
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

export type RevertStep =
  | { readonly kind: 'revert_item'; readonly rows: 1; readonly text: string }
  | { readonly kind: 'revert_master'; readonly rows: 1; readonly text: string }
  | { readonly kind: 'revert_listings'; readonly rows: number; readonly text: string }
  | { readonly kind: 'revert_alerts'; readonly rows: number; readonly text: string }
  | { readonly kind: 'revert_item_relations'; readonly rows: number; readonly text: string }
  | { readonly kind: 'revert_expert_citations'; readonly rows: number; readonly text: string }
  | { readonly kind: 'refresh_stats'; readonly rows: 0; readonly text: string };

export interface RevertPairPlan {
  readonly oldKey: string;
  readonly newKey: string;
  readonly steps: readonly RevertStep[];
}

export interface RevertPlan {
  readonly pairs: readonly RevertPairPlan[];
  readonly rows: number;
}

const PAIR_STATUSES: readonly string[] = ['rename', 'merge', 'repair', 'noop', 'blocked'];

type FieldKind = 'string' | 'number' | 'strings';

/** Fields (and their types) each step kind carries; an unknown kind is rejected. */
const STEP_FIELDS: Record<RekeyStep['kind'], Record<string, FieldKind>> = {
  item_rename: {
    itemId: 'string',
    fromKey: 'string',
    toKey: 'string',
    fromSlug: 'string',
    toSlug: 'string',
    previousSlugsBefore: 'strings',
    previousSlugsAfter: 'strings',
  },
  item_previous_slugs: {
    itemId: 'string',
    itemKey: 'string',
    slug: 'string',
    previousSlugsBefore: 'strings',
    previousSlugsAfter: 'strings',
  },
  master_rename: {
    masterId: 'string',
    fromKey: 'string',
    toKey: 'string',
    fromSlug: 'string',
    toSlug: 'string',
  },
  move_listings: {
    rows: 'number',
    fromMasterId: 'string',
    toMasterId: 'string',
    toItemId: 'string',
  },
  move_alerts: { rows: 'number', fromMasterId: 'string', toMasterId: 'string' },
  move_item_relations: {
    rows: 'number',
    fromItemId: 'string',
    toItemId: 'string',
    relationIds: 'strings',
  },
  drop_item_relations: { rows: 'number', itemId: 'string', relationIds: 'strings' },
  move_expert_citations: {
    rows: 'number',
    fromMasterId: 'string',
    toMasterId: 'string',
    toItemId: 'string',
    citationIds: 'strings',
    kept: 'number',
  },
  archive_master: { masterId: 'string', modelKey: 'string', intoKey: 'string' },
  archive_item: { itemId: 'string', itemKey: 'string' },
  refresh_stats: { masterId: 'string', itemId: 'string' },
};

function fieldMatches(value: unknown, kind: FieldKind): boolean {
  if (kind === 'string') {
    return typeof value === 'string' && value.length > 0 && !hasLoneSurrogate(value);
  }
  if (kind === 'number') return Number.isSafeInteger(value) && (value as number) >= 0;
  if (!safeIsArray(value)) return false;
  const items = denseArrayElements<unknown>(value, MAX_DENSE_ARRAY_ITEMS);
  return items.every(v => typeof v === 'string' && !hasLoneSurrogate(v));
}

function nullableString(value: unknown): boolean {
  return value === null || (typeof value === 'string' && !hasLoneSurrogate(value));
}

function expectEntries(
  where: string,
  list: unknown,
  check: (entry: Record<string, unknown>) => boolean
): void {
  const entries = denseArrayElements<unknown>(list, MAX_DENSE_ARRAY_ITEMS);
  entries.forEach((entry, index) => {
    const record = asRecord(entry);
    if (!record) {
      throw new Error(`re-key snapshot: ${where}[${index}] is malformed`);
    }
    const unsafeEntryKey = hasUnsafeOwnKey(record);
    if (unsafeEntryKey === OWN_PROP_THREW || unsafeEntryKey) {
      throw new Error(`re-key snapshot: ${where}[${index}] contains an unsafe property key`);
    }
    if (!check(record)) {
      throw new Error(`re-key snapshot: ${where}[${index}] is malformed`);
    }
  });
}

/**
 * A snapshot file back into a typed value. Anything that is not one throws: wrong version,
 * a malformed master, Item, listing or alert entry, an unknown step kind, or a step whose
 * fields are missing or of the wrong type.
 */
export function parseRekeySnapshot(raw: unknown): RekeySnapshot {
  const obj = asRecord(raw);
  if (!obj) {
    throw new Error('not a re-key snapshot (version 1, DOS/Rate#2460)');
  }
  const unsafeRootKey = hasUnsafeOwnKey(obj);
  if (unsafeRootKey === OWN_PROP_THREW || unsafeRootKey) {
    throw new Error('re-key snapshot contains an unsafe property key');
  }
  if (
    readOwnPropStrict(obj, 'version') !== 1 ||
    readOwnPropStrict(obj, 'issue') !== 'DOS/Rate#2460'
  ) {
    throw new Error('not a re-key snapshot (version 1, DOS/Rate#2460)');
  }
  const createdAt = readOwnPropStrict(obj, 'createdAt');
  if (
    typeof createdAt !== 'string' ||
    hasLoneSurrogate(createdAt) ||
    !Number.isFinite(Date.parse(createdAt))
  ) {
    throw new Error('re-key snapshot: createdAt is not a date');
  }
  const plannedRows = readOwnPropStrict(obj, 'plannedRows');
  if (!fieldMatches(plannedRows, 'number')) {
    throw new Error('re-key snapshot: plannedRows is not a whole number');
  }
  const rawPairs = readOwnPropStrict(obj, 'pairs');
  if (!safeIsArray(rawPairs)) throw new Error('re-key snapshot: pairs missing');
  const pairsList = denseArrayElements<unknown>(rawPairs, MAX_DENSE_ARRAY_ITEMS);
  pairsList.forEach((pair, index) => {
    const p = asRecord(pair);
    const at = `pairs[${index}]`;
    if (p) {
      const unsafePairKey = hasUnsafeOwnKey(p);
      if (unsafePairKey === OWN_PROP_THREW || unsafePairKey) {
        throw new Error(`re-key snapshot: ${at} contains an unsafe property key`);
      }
    }
    const oldKey = p ? readOwnPropStrict(p, 'oldKey') : undefined;
    const newKey = p ? readOwnPropStrict(p, 'newKey') : undefined;
    const status = p ? readOwnPropStrict(p, 'status') : undefined;
    const masters = p ? readOwnPropStrict(p, 'masters') : undefined;
    const items = p ? readOwnPropStrict(p, 'items') : undefined;
    const listings = p ? readOwnPropStrict(p, 'listings') : undefined;
    const alerts = p ? readOwnPropStrict(p, 'alerts') : undefined;
    const relations = p ? readOwnPropStrict(p, 'relations') : undefined;
    const citations = p ? readOwnPropStrict(p, 'citations') : undefined;
    const steps = p ? readOwnPropStrict(p, 'steps') : undefined;
    if (
      !p ||
      typeof oldKey !== 'string' ||
      hasLoneSurrogate(oldKey) ||
      typeof newKey !== 'string' ||
      hasLoneSurrogate(newKey) ||
      typeof status !== 'string' ||
      !PAIR_STATUSES.includes(status) ||
      !safeIsArray(masters) ||
      !safeIsArray(items) ||
      !safeIsArray(listings) ||
      !safeIsArray(alerts) ||
      (relations !== undefined && !safeIsArray(relations)) ||
      (citations !== undefined && !safeIsArray(citations)) ||
      !safeIsArray(steps)
    ) {
      throw new Error(`re-key snapshot: ${at} is malformed`);
    }
    expectEntries(
      `${at}.masters`,
      masters,
      m =>
        ['id', 'model_key', 'slug', 'status'].every(k => {
          const v = readOwnPropStrict(m, k);
          return typeof v === 'string' && !hasLoneSurrogate(v);
        }) &&
        nullableString(readOwnPropStrict(m, 'item_id')) &&
        nullableString(readOwnPropStrict(m, 'rekeyed_from')) &&
        nullableString(readOwnPropStrict(m, 'rekeyed_into'))
    );
    expectEntries(
      `${at}.items`,
      items,
      i =>
        ['id', 'item_key', 'slug', 'status'].every(k => {
          const v = readOwnPropStrict(i, k);
          return typeof v === 'string' && !hasLoneSurrogate(v);
        }) && fieldMatches(readOwnPropStrict(i, 'previous_slugs'), 'strings')
    );
    expectEntries(`${at}.listings`, listings, l => {
      const id = readOwnPropStrict(l, 'id');
      return (
        typeof id === 'string' &&
        !hasLoneSurrogate(id) &&
        nullableString(readOwnPropStrict(l, 'cluster_id')) &&
        nullableString(readOwnPropStrict(l, 'item_id'))
      );
    });
    expectEntries(`${at}.alerts`, alerts, a => {
      const id = readOwnPropStrict(a, 'id');
      const mpId = readOwnPropStrict(a, 'master_product_id');
      return (
        typeof id === 'string' &&
        !hasLoneSurrogate(id) &&
        typeof mpId === 'string' &&
        !hasLoneSurrogate(mpId)
      );
    });
    if (relations !== undefined) {
      expectEntries(
        `${at}.relations`,
        relations,
        r =>
          ['id', 'source_item_id', 'target_item_id', 'relation_type', 'status'].every(k => {
            const v = readOwnPropStrict(r, k);
            return typeof v === 'string' && v.length > 0 && !hasLoneSurrogate(v);
          }) &&
          nullableString(readOwnPropStrict(r, 'role_label')) &&
          nullableString(readOwnPropStrict(r, 'phase_or_scope'))
      );
    }
    if (citations !== undefined) {
      expectEntries(
        `${at}.citations`,
        citations,
        c =>
          ['id', 'source_id', 'status'].every(k => {
            const v = readOwnPropStrict(c, k);
            return typeof v === 'string' && v.length > 0 && !hasLoneSurrogate(v);
          }) &&
          nullableString(readOwnPropStrict(c, 'master_product_id')) &&
          nullableString(readOwnPropStrict(c, 'item_id'))
      );
    }
    denseArrayElements<unknown>(steps, MAX_DENSE_ARRAY_ITEMS).forEach((step, stepIndex) => {
      const record = asRecord(step);
      if (record) {
        const unsafeStepKey = hasUnsafeOwnKey(record);
        if (unsafeStepKey === OWN_PROP_THREW || unsafeStepKey) {
          throw new Error(
            `re-key snapshot: ${at}.steps[${stepIndex}] contains an unsafe property key`
          );
        }
      }
      const kind = record ? readOwnPropStrict(record, 'kind') : undefined;
      if (typeof kind !== 'string' || !Object.hasOwn(STEP_FIELDS, kind)) {
        throw new Error(
          `re-key snapshot: ${at}.steps[${stepIndex}] has an unknown kind ${kind === OWN_PROP_THREW ? '"(throwing getter)"' : JSON.stringify(kind)}`
        );
      }
      const fields = STEP_FIELDS[kind as RekeyStep['kind']];
      for (const [field, type] of Object.entries(fields)) {
        if (!fieldMatches(readOwnPropStrict(record!, field), type)) {
          throw new Error(
            `re-key snapshot: ${at}.steps[${stepIndex}] (${kind}) has a bad ${field}`
          );
        }
      }
      const rows = readOwnPropStrict(record!, 'rows');
      if (!Number.isSafeInteger(rows) || (rows as number) < 0) {
        throw new Error(`re-key snapshot: ${at}.steps[${stepIndex}] (${kind}) has a bad rows`);
      }
    });
  });
  return obj as unknown as RekeySnapshot;
}

/**
 * The reverse of a snapshot's steps: pairs and steps in the opposite order, each restoring the
 * values the snapshot holds. Pure: it prints what a revert would write and writes nothing.
 */
export function buildRevertPlan(snapshot: RekeySnapshot): RevertPlan {
  const pairs: RevertPairPlan[] = [];
  for (const pair of [...snapshot.pairs].reverse()) {
    const masterById = new Map(pair.masters.map(m => [m.id, m]));
    const itemById = new Map(pair.items.map(i => [i.id, i]));
    const steps: RevertStep[] = [];
    for (const step of [...pair.steps].reverse()) {
      switch (step.kind) {
        case 'refresh_stats':
          steps.push({
            kind: 'refresh_stats',
            rows: 0,
            text: `refresh_master_market_stats(${step.masterId}); refresh_item_stats(${step.itemId}); also refresh the old master's ${pair.oldKey} stats after its listings are back`,
          });
          break;
        case 'archive_item': {
          const before = itemById.get(step.itemId);
          steps.push({
            kind: 'revert_item',
            rows: 1,
            text: `items(${step.itemId}) ${step.itemKey}: status archived -> ${before?.status ?? '(not in snapshot)'}`,
          });
          break;
        }
        case 'archive_master': {
          const before = masterById.get(step.masterId);
          steps.push({
            kind: 'revert_master',
            rows: 1,
            text: `master_products(${step.masterId}) ${step.modelKey}: status archived -> ${before?.status ?? '(not in snapshot)'}; metadata.rekeyed_into ${before?.rekeyed_into === null || before === undefined ? 'removed' : `-> ${before.rekeyed_into}`}`,
          });
          break;
        }
        case 'move_item_relations': {
          const ids = new Set(step.relationIds);
          const before = (pair.relations ?? [])
            .filter(r => ids.has(r.id))
            .map(r => ({
              id: r.id,
              source_item_id: r.source_item_id,
              target_item_id: r.target_item_id,
            }));
          if (before.length !== ids.size) {
            throw new Error(
              `revert: the snapshot lacks ${ids.size - before.length} of the item_relations rows its steps name`
            );
          }
          steps.push({
            kind: 'revert_item_relations',
            rows: step.relationIds.length,
            text: `item_relations: ${step.relationIds.length} relation(s) back to their snapshot source/target (Item ${step.toItemId} -> ${step.fromItemId}): ${JSON.stringify(before)}`,
          });
          break;
        }
        case 'drop_item_relations': {
          const ids = new Set(step.relationIds);
          const before = (pair.relations ?? [])
            .filter(r => ids.has(r.id))
            .map(r => ({ id: r.id, status: r.status }));
          if (before.length !== ids.size) {
            throw new Error(
              `revert: the snapshot lacks ${ids.size - before.length} of the item_relations rows its steps name`
            );
          }
          steps.push({
            kind: 'revert_item_relations',
            rows: step.relationIds.length,
            text: `item_relations: ${step.relationIds.length} relation(s) status archived -> their snapshot status: ${JSON.stringify(before)}`,
          });
          break;
        }
        case 'move_expert_citations': {
          const ids = new Set(step.citationIds);
          const before = (pair.citations ?? [])
            .filter(c => ids.has(c.id))
            .map(c => ({ id: c.id, master_product_id: c.master_product_id, item_id: c.item_id }));
          if (before.length !== ids.size) {
            throw new Error(
              `revert: the snapshot lacks ${ids.size - before.length} of the expert_citations rows its steps name`
            );
          }
          steps.push({
            kind: 'revert_expert_citations',
            rows: step.citationIds.length,
            text: `expert_citations: ${step.citationIds.length} citation(s) back to their snapshot master_product_id/item_id (master ${step.toMasterId} -> ${step.fromMasterId}): ${JSON.stringify(before)}`,
          });
          break;
        }
        case 'move_alerts':
          steps.push({
            kind: 'revert_alerts',
            rows: pair.alerts.length,
            text: `price_alerts: ${pair.alerts.length} alert(s) master_product_id ${step.toMasterId} -> ${step.fromMasterId}, ids ${JSON.stringify(pair.alerts.map(a => a.id))}`,
          });
          break;
        case 'move_listings':
          steps.push({
            kind: 'revert_listings',
            rows: pair.listings.length,
            text: `products: ${pair.listings.length} listing(s) back to their snapshot cluster_id/item_id: ${JSON.stringify(pair.listings)}`,
          });
          break;
        case 'master_rename':
          steps.push({
            kind: 'revert_master',
            rows: 1,
            text: `master_products(${step.masterId}): model_key ${step.toKey} -> ${step.fromKey}; slug ${step.toSlug} -> ${step.fromSlug}; metadata.rekeyed_from ${masterById.get(step.masterId)?.rekeyed_from == null ? 'removed' : `-> ${masterById.get(step.masterId)!.rekeyed_from}`}`,
          });
          break;
        case 'item_previous_slugs':
          steps.push({
            kind: 'revert_item',
            rows: 1,
            text: `items(${step.itemId}) ${step.itemKey}: previous_slugs ${JSON.stringify(step.previousSlugsAfter)} -> ${JSON.stringify(step.previousSlugsBefore)}`,
          });
          break;
        case 'item_rename':
          steps.push({
            kind: 'revert_item',
            rows: 1,
            text: `items(${step.itemId}): item_key ${step.toKey} -> ${step.fromKey}; slug ${step.toSlug} -> ${step.fromSlug}; previous_slugs ${JSON.stringify(step.previousSlugsAfter)} -> ${JSON.stringify(step.previousSlugsBefore)}`,
          });
          break;
      }
    }
    pairs.push({ oldKey: pair.oldKey, newKey: pair.newKey, steps });
  }
  return {
    pairs,
    rows: pairs.reduce((sum, p) => sum + p.steps.reduce((s, step) => s + step.rows, 0), 0),
  };
}

export function formatRevertPlan(plan: RevertPlan, snapshot?: RekeySnapshot): string {
  const lines: string[] = [];
  if (snapshot) {
    lines.push(
      `revert plan for the snapshot taken ${snapshot.createdAt} (${snapshot.plannedRows} planned row write(s))`
    );
  }
  plan.pairs.forEach((p, index) => {
    lines.push(`[${index + 1}/${plan.pairs.length}] REVERT ${p.oldKey} -> ${p.newKey}`);
    for (const step of p.steps) lines.push(`  ${step.text}`);
  });
  lines.push(`pairs: ${plan.pairs.length}; rows a revert would write: ${plan.rows}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Apply                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface RekeyResult {
  readonly dryRun: boolean;
  readonly plan: RekeyPlan;
  readonly written: number;
  /** Where the pre-apply snapshot is (an apply that writes rows always has one). */
  readonly snapshotPath?: string;
}

export interface RekeyDeps {
  /** Required by an apply that writes rows: no snapshot, no write. */
  readonly writeSnapshot?: SnapshotWriter;
  /** Told the snapshot path right after it is written, before the first row write. */
  readonly announce?: (line: string) => void;
}

function checkRows(step: RekeyStep, changed: number): void {
  if (changed !== step.rows) {
    throw new Error(
      `${step.kind} changed ${changed} row(s), not ${step.rows}: the rows changed after the plan; re-run to re-plan`
    );
  }
}

async function applyStep(store: RekeyStore, pair: RekeyPair, step: RekeyStep): Promise<number> {
  const nowIso = new Date().toISOString();
  switch (step.kind) {
    case 'item_rename': {
      const changed = await store.updateItem(
        step.itemId,
        {
          item_key: step.toKey,
          slug: step.toSlug,
          metadataMerge: { previous_slugs: step.previousSlugsAfter },
          updated_at: nowIso,
        },
        step.fromKey,
        { previousSlugs: step.previousSlugsBefore }
      );
      checkRows(step, changed);
      return changed;
    }
    case 'item_previous_slugs': {
      const changed = await store.updateItem(
        step.itemId,
        { metadataMerge: { previous_slugs: step.previousSlugsAfter }, updated_at: nowIso },
        step.itemKey,
        { previousSlugs: step.previousSlugsBefore }
      );
      checkRows(step, changed);
      return changed;
    }
    case 'master_rename': {
      const changed = await store.updateMaster(
        step.masterId,
        {
          model_key: step.toKey,
          slug: step.toSlug,
          metadataMerge: { rekeyed_from: step.fromKey },
          updated_at: nowIso,
        },
        step.fromKey
      );
      checkRows(step, changed);
      return changed;
    }
    case 'move_listings': {
      const changed = await store.moveListings(step.fromMasterId, step.toMasterId, step.toItemId);
      checkRows(step, changed);
      // RETURNING also counts a row a trigger put back: nothing may stay on the old master.
      const left = await store.countListings(step.fromMasterId);
      if (left > 0) {
        throw new Error(
          `${left} listing(s) stayed on the old master after the move (a trigger put them back): stopping before the archive`
        );
      }
      return changed;
    }
    case 'move_alerts': {
      const changed = await store.moveAlerts(step.fromMasterId, step.toMasterId);
      checkRows(step, changed);
      return changed;
    }
    case 'move_item_relations': {
      const changed = await store.moveItemRelations(
        step.fromItemId,
        step.toItemId,
        step.relationIds
      );
      checkRows(step, changed);
      return changed;
    }
    case 'drop_item_relations': {
      const changed = await store.archiveItemRelations(step.itemId, step.relationIds);
      checkRows(step, changed);
      return changed;
    }
    case 'move_expert_citations': {
      const changed = await store.moveExpertCitations(
        step.fromMasterId,
        step.toMasterId,
        step.toItemId,
        step.citationIds
      );
      checkRows(step, changed);
      return changed;
    }
    case 'archive_master': {
      const changed = await store.updateMaster(
        step.masterId,
        {
          status: 'archived',
          metadataMerge: { rekeyed_into: step.intoKey },
          updated_at: nowIso,
        },
        step.modelKey
      );
      checkRows(step, changed);
      return changed;
    }
    case 'archive_item': {
      const changed = await store.updateItem(
        step.itemId,
        { status: 'archived', updated_at: nowIso },
        step.itemKey
      );
      checkRows(step, changed);
      return changed;
    }
    case 'refresh_stats':
      await store.refreshStats(step.masterId, step.itemId);
      logger.info('rekey.refreshed', `${pair.newKey}: stats refreshed`);
      return 0;
  }
}

/**
 * Plans and, with `apply`, writes. `--expect` is checked against the plan before any write
 * (a dry run with `expect` fails on mismatch too); a blocked pair aborts before any write.
 */
export async function runRekey(
  store: RekeyStore,
  args: RekeyArgs,
  deps: RekeyDeps = {}
): Promise<RekeyResult> {
  const plan = args.citationRepoints
    ? await planCitationRepoints(store, args.citationRepoints)
    : await planRekey(store, args.pairs, {
        allowPlaceDuplicates: args.placeDuplicates === true,
      });
  if (args.expect !== undefined && args.expect !== plan.rows) {
    throw new Error(
      `--expect ${args.expect} does not match the plan (${plan.rows} row write(s)): nothing written`
    );
  }
  if (args.apply && args.expect === undefined) {
    throw new Error('apply needs expect (the number of rows the plan writes): nothing written');
  }
  if (!args.apply) return { dryRun: true, plan, written: 0 };
  if (plan.blocked.length > 0) {
    throw new Error(
      `${plan.blocked.length} pair(s) blocked, nothing written: ${plan.blocked
        .map(b => `${b.pair.oldKey} (${b.reason})`)
        .join('; ')}`
    );
  }
  // The snapshot comes before the first write; when it cannot be written, nothing is.
  let snapshotPath: string | undefined;
  if (plan.rows > 0) {
    if (!deps.writeSnapshot) {
      throw new Error('apply needs a snapshot writer (DOS/Rate#2460): nothing written');
    }
    try {
      snapshotPath = await deps.writeSnapshot(await buildRekeySnapshot(store, plan));
    } catch (err) {
      throw new Error(
        `snapshot could not be written, nothing changed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    logger.info('rekey.snapshot', `snapshot written: ${snapshotPath}`);
    deps.announce?.(`snapshot: ${snapshotPath}`);
  }
  let written = 0;
  for (const pairPlan of plan.pairs) {
    for (const step of pairPlan.steps) {
      written += await applyStep(store, pairPlan.pair, step);
      logger.info('rekey.step', `${pairPlan.pair.oldKey}: ${step.kind}`, { rows: step.rows });
    }
  }
  return { dryRun: false, plan, written, ...(snapshotPath ? { snapshotPath } : {}) };
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

const MASTER_COLUMNS = 'id, model_key, slug, status, item_id, metadata';
const ITEM_COLUMNS = 'id, item_key, slug, status, metadata';
const REKEY_PAGE_SIZE = 1_000;
export const MAX_REKEY_PAGES = 1_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return isPlainRecord(value) ? value : null;
}

function readOwnPropAnyStrict(record: object, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function hasThrowingOwnProp(record: Record<string, unknown>): boolean {
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(record);
  } catch {
    return true;
  }
  for (let i = 0; i < keys.length; i += 1) {
    if (readOwnPropAnyStrict(record, keys[i]!) === OWN_PROP_THREW) {
      return true;
    }
  }
  return false;
}

/**
 * A PostgREST error as text. A HEAD request (the `count` reads) gets no body on a 400, so
 * `message` can be empty: the status, code, details and hint say what failed (DOS/Rate#2511).
 */
export function describeDbError(error: {
  message?: string | null;
  code?: string | null;
  details?: string | null;
  hint?: string | null;
  status?: number | null;
}): string {
  if (typeof error !== 'object' || error === null || safeIsArray(error)) {
    return 'no error detail returned by the API';
  }
  const msg = ownProp(error, 'message');
  const status = ownProp(error, 'status');
  const code = ownProp(error, 'code');
  const details = ownProp(error, 'details');
  const hint = ownProp(error, 'hint');
  const parts = [
    typeof msg === 'string' ? sanitizeUtf16(msg).trim() : '',
    typeof status === 'number' && Number.isFinite(status) && status > 0 ? `HTTP ${status}` : '',
    typeof code === 'string' && code.trim() ? `code ${sanitizeUtf16(code).trim()}` : '',
    typeof details === 'string' && details.trim()
      ? `details: ${sanitizeUtf16(details).trim()}`
      : '',
    typeof hint === 'string' && hint.trim() ? `hint: ${sanitizeUtf16(hint).trim()}` : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join('; ') : 'no error detail returned by the API';
}

function formatRekeyDbError(rawError: unknown, envelopeStatus: number | undefined): string {
  const validStatus =
    typeof envelopeStatus === 'number' && Number.isInteger(envelopeStatus) && envelopeStatus > 0
      ? envelopeStatus
      : undefined;
  if (rawError === OWN_PROP_THREW) {
    return 'PostgREST response error getter threw';
  }
  if (typeof rawError === 'string') {
    const clean = sanitizeUtf16(rawError)
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    if (clean) return clean;
    return validStatus !== undefined
      ? `HTTP ${validStatus}`
      : 'no error detail returned by the API';
  }
  if (typeof rawError === 'object' && rawError !== null && !safeIsArray(rawError)) {
    const rawStatus = ownProp(rawError, 'status');
    const hasOwnValidStatus =
      typeof rawStatus === 'number' && Number.isFinite(rawStatus) && rawStatus > 0;
    const described = describeDbError({
      message: ownProp(rawError, 'message') as string | null | undefined,
      code: ownProp(rawError, 'code') as string | null | undefined,
      details: ownProp(rawError, 'details') as string | null | undefined,
      hint: ownProp(rawError, 'hint') as string | null | undefined,
      status: hasOwnValidStatus
        ? rawStatus
        : validStatus !== undefined &&
            (validStatus < 200 || validStatus >= 300 || validStatus === 205)
          ? validStatus
          : undefined,
    });
    if (described !== 'no error detail returned by the API') {
      return described;
    }
    try {
      if (rawError instanceof Error && typeof rawError.message === 'string') {
        const clean = sanitizeUtf16(rawError.message)
          .replace(/\p{Cc}+/gu, ' ')
          .trim()
          .slice(0, 500);
        if (clean) return clean;
      }
    } catch {
      // Ignore throwing getter on custom Error subclasses.
    }
    return validStatus !== undefined ? `HTTP ${validStatus}` : described;
  }
  return validStatus !== undefined ? `HTTP ${validStatus}` : 'no error detail returned by the API';
}

type RekeyPostgrestStatusResult =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string; readonly rawStatus?: number };

function validateRekeyPostgrestStatus(
  envelope: Record<string, unknown>,
  allowNoContent: boolean
): RekeyPostgrestStatusResult {
  const hasStatus = hasOwnStrict(envelope, 'status');
  if (hasStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) return { ok: true, status: undefined };
  const status = readOwnPropAnyStrict(envelope, 'status');
  if (status === undefined) return { ok: true, status: undefined };
  if (status === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (typeof status !== 'number' || !Number.isInteger(status) || Object.is(status, -0)) {
    const described = Object.is(status, -0)
      ? '-0'
      : typeof status === 'number'
        ? String(status)
        : typeof status;
    return { ok: false, problem: `PostgREST returned invalid HTTP status (${described})` };
  }
  if (status < 200 || status >= 300 || status === 205 || (status === 204 && !allowNoContent)) {
    return {
      ok: false,
      problem: `PostgREST returned HTTP status ${status}`,
      rawStatus: status > 0 ? status : undefined,
    };
  }
  return { ok: true, status };
}

function validateRekeyPostgrestEnvelope(
  raw: unknown,
  action: string,
  options: { readonly allowNoContent: boolean; readonly requireData: boolean }
): {
  readonly envelope: Record<string, unknown>;
  readonly data: unknown;
  readonly status: number | undefined;
} {
  if (!isPlainRecord(raw)) {
    throw new Error(`${action}: PostgREST returned a malformed response envelope`);
  }
  const hasData = hasOwnStrict(raw, 'data');
  const hasError = hasOwnStrict(raw, 'error');
  if (hasData === OWN_PROP_THREW || hasError === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST returned an unreadable response envelope`);
  }
  const rawError = hasError ? readOwnPropAnyStrict(raw, 'error') : undefined;
  const statusResult = validateRekeyPostgrestStatus(raw, options.allowNoContent);
  if (rawError !== null && rawError !== undefined) {
    const envelopeStatus =
      statusResult.ok && statusResult.status !== undefined
        ? statusResult.status
        : !statusResult.ok
          ? statusResult.rawStatus
          : undefined;
    throw new Error(`${action}: ${formatRekeyDbError(rawError, envelopeStatus)}`);
  }
  if (!statusResult.ok) {
    throw new Error(`${action}: ${statusResult.problem}`);
  }
  if (!hasData && !hasError) {
    throw new Error(`${action}: PostgREST returned an empty response envelope`);
  }
  const data = hasData ? readOwnPropAnyStrict(raw, 'data') : undefined;
  if (data === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST response data getter threw`);
  }
  if (statusResult.status === 204 && data !== null && data !== undefined) {
    throw new Error(`${action}: PostgREST returned HTTP status 204 with unexpected data`);
  }
  if (options.requireData && (!hasData || data === undefined)) {
    throw new Error(`${action}: PostgREST returned a response without data`);
  }
  return { envelope: raw, data: data ?? null, status: statusResult.status };
}

/**
 * Validates a PostgREST array-returning SELECT / `.update(...).select('id')` envelope
 * (DOS/Rate#5204): fails closed on non-plain envelopes, throwing getters, non-null errors,
 * invalid/outage HTTP statuses (including 0, 1xx, 204, 205, 3xx, 4xx, 5xx), non-array `data`,
 * and sparse/malformed/throwing row elements.
 */
function readRekeyPostgrestArray(raw: unknown, action: string): Record<string, unknown>[] {
  const { data } = validateRekeyPostgrestEnvelope(raw, action, {
    allowNoContent: false,
    requireData: true,
  });
  if (!safeIsArray(data)) {
    throw new Error(`${action}: PostgREST returned non-array data`);
  }
  let len: unknown;
  try {
    len = data.length;
  } catch {
    throw new Error(`${action}: PostgREST returned unreadable array data`);
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error(`${action}: PostgREST returned unreadable array data`);
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(data, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    if (!present) {
      throw new Error(`${action}: PostgREST returned a malformed row at index ${i}`);
    }
    const row = readOwnPropAnyStrict(data, indexKey);
    if (row === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    if (!isPlainRecord(row)) {
      throw new Error(`${action}: PostgREST returned a malformed row at index ${i}`);
    }
    if (hasThrowingOwnProp(row)) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    rows.push(row);
  }
  return rows;
}

/**
 * Validates a PostgREST `{ count: 'exact', head: true }` response envelope (DOS/Rate#5204):
 * rejects outages, 204/205/0/1xx/3xx/4xx/5xx statuses, and missing/null/non-integer/negative
 * counts instead of coercing them to 0.
 */
function readRekeyPostgrestCount(raw: unknown, action: string): number {
  const { envelope } = validateRekeyPostgrestEnvelope(raw, action, {
    allowNoContent: false,
    requireData: false,
  });
  const hasCount = hasOwnStrict(envelope, 'count');
  if (hasCount === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST response count getter threw`);
  }
  if (!hasCount) {
    throw new Error(`${action}: PostgREST returned an invalid count`);
  }
  const count = readOwnPropAnyStrict(envelope, 'count');
  if (count === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST response count getter threw`);
  }
  if (
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    Object.is(count, -0)
  ) {
    throw new Error(`${action}: PostgREST returned an invalid count`);
  }
  return count;
}

/**
 * Validates a void PostgREST RPC envelope (DOS/Rate#5204): allows 200/204 (and omitted status on
 * unit-test mocks) while failing closed on non-plain envelopes, throwing getters, errors,
 * 204-with-data, and 0/1xx/205/3xx/4xx/5xx/malformed statuses.
 */
function readRekeyPostgrestRpc(raw: unknown, action: string): void {
  validateRekeyPostgrestEnvelope(raw, action, {
    allowNoContent: true,
    requireData: false,
  });
}

export function createSupabaseRekeyStore(supabase: RateSupabaseClient): RekeyStore {
  const one = async <T>(
    table: string,
    columns: string,
    column: string,
    value: string
  ): Promise<T | null> => {
    const raw = await supabase.from(table).select(columns).eq(column, value).limit(2);
    const rows = readRekeyPostgrestArray(raw, `read ${table} by ${column}`) as unknown as T[];
    if (rows.length > 1) throw new Error(`${table} has more than one row with ${column} ${value}`);
    return rows[0] ?? null;
  };
  const normalizeMaster = (row: MasterRow | null): MasterRow | null =>
    row ? { ...row, metadata: asRecord(row.metadata) } : null;
  const normalizeItem = (row: ItemRow | null): ItemRow | null =>
    row ? { ...row, metadata: asRecord(row.metadata) } : null;
  const countWhere = async (
    table: string,
    filters: ReadonlyArray<readonly [string, string]>
  ): Promise<number> => {
    let query = supabase.from(table).select('*', { count: 'exact', head: true });
    for (const [column, value] of filters) query = query.eq(column, value);
    const raw = await query;
    return readRekeyPostgrestCount(raw, `count ${table}`);
  };
  const countAny = async (
    table: string,
    columns: readonly string[],
    id: string
  ): Promise<number> => {
    const raw = await supabase
      .from(table)
      .select('*', { count: 'exact', head: true })
      .or(columns.map(column => `${column}.eq.${id}`).join(','));
    return readRekeyPostgrestCount(raw, `count ${table}`);
  };
  /** Every value of `column` for the master's alerts, paged past the 1000-row API cap. */
  const alertFingerprints = async (masterId: string): Promise<string[]> => {
    const out: string[] = [];
    for (let page = 0; page < MAX_REKEY_PAGES; page += 1) {
      const from = page * REKEY_PAGE_SIZE;
      const raw = await supabase
        .from('price_alerts')
        .select('client_fingerprint')
        .eq('master_product_id', masterId)
        .order('id')
        .range(from, from + REKEY_PAGE_SIZE - 1);
      const rows = readRekeyPostgrestArray(raw, 'read price_alerts');
      for (const row of rows) {
        const fingerprint = ownProp(row, 'client_fingerprint');
        if (typeof fingerprint === 'string' && fingerprint.length > 0) {
          out.push(fingerprint);
        }
      }
      if (rows.length < REKEY_PAGE_SIZE) return out;
    }
    throw new Error(`read price_alerts: pagination exceeded ${MAX_REKEY_PAGES} pages`);
  };
  // Counts select `*`, never a column name: place_details has no `id` (its key is master_id),
  // and a HEAD request to a missing column fails with an empty 400 (DOS/Rate#2511).
  const count = async (table: string, column: string, id: string): Promise<number> => {
    const raw = await supabase
      .from(table)
      .select('*', { count: 'exact', head: true })
      .eq(column, id);
    return readRekeyPostgrestCount(raw, `count ${table}`);
  };
  const patchRow = async (
    table: 'items' | 'master_products',
    id: string,
    patch: Record<string, unknown>,
    keyColumn: 'item_key' | 'model_key',
    expectedKey: string,
    guard?: { readonly previousSlugs?: readonly string[] }
  ): Promise<number> => {
    const row = await one<(ItemRow | MasterRow) & { updated_at: string | null }>(
      table,
      `${table === 'items' ? ITEM_COLUMNS : MASTER_COLUMNS}, updated_at`,
      'id',
      id
    );
    if (!row) return 0;
    if (guard?.previousSlugs) {
      // The plan read these previous_slugs; if another writer changed them since, stop.
      const live = asRecord(row.metadata)?.previous_slugs;
      const liveSlugs = Array.isArray(live) ? live.filter(v => typeof v === 'string') : [];
      if (!SAME(liveSlugs as string[], guard.previousSlugs as string[])) return 0;
    }
    // `metadataMerge` keys join the row's current metadata; nothing in it is dropped.
    const { metadataMerge, ...columns } = patch;
    const payload: Record<string, unknown> = { ...columns };
    if (metadataMerge) {
      payload.metadata = {
        ...(asRecord(row.metadata) ?? {}),
        ...(metadataMerge as Record<string, unknown>),
      };
    }
    // Optimistic guard: the row must still carry the key the plan read and must not have been
    // written since this read (updated_at), so a concurrent metadata change is never clobbered.
    let query = supabase.from(table).update(payload).eq('id', id).eq(keyColumn, expectedKey);
    query =
      row.updated_at === null
        ? query.is('updated_at', null)
        : query.eq('updated_at', row.updated_at);
    const raw = await query.select('id');
    const rows = readRekeyPostgrestArray(raw, `update ${table} ${id}`);
    return rows.length;
  };

  return {
    async findMasterByKey(modelKey) {
      return normalizeMaster(
        await one<MasterRow>('master_products', MASTER_COLUMNS, 'model_key', modelKey)
      );
    },
    async findMasterBySlug(slug) {
      return normalizeMaster(await one<MasterRow>('master_products', MASTER_COLUMNS, 'slug', slug));
    },
    async findItemById(id) {
      return normalizeItem(await one<ItemRow>('items', ITEM_COLUMNS, 'id', id));
    },
    async findItemByKey(itemKey) {
      return normalizeItem(await one<ItemRow>('items', ITEM_COLUMNS, 'item_key', itemKey));
    },
    async findItemBySlug(slug) {
      return normalizeItem(await one<ItemRow>('items', ITEM_COLUMNS, 'slug', slug));
    },
    async findItemCategory(itemId) {
      const raw = await supabase.from('items').select('category_id').eq('id', itemId).limit(1);
      const rows = readRekeyPostgrestArray(raw, 'read items.category_id');
      const row = rows[0];
      const categoryId = row ? ownProp(row, 'category_id') : undefined;
      return typeof categoryId === 'string' ? categoryId : null;
    },
    async findItemsWithPreviousSlug(slug) {
      const raw = await supabase
        .from('items')
        .select(ITEM_COLUMNS)
        .contains('metadata', { previous_slugs: [slug] });
      const rows = readRekeyPostgrestArray(
        raw,
        'read items by previous_slugs'
      ) as unknown as ItemRow[];
      return rows.map(row => normalizeItem(row)!);
    },
    countListings: id => count('products', 'cluster_id', id),
    countManualListings: id =>
      countWhere('products', [
        ['cluster_id', id],
        ['variant_source', 'manual'],
      ]),
    countItemListings: id => count('products', 'item_id', id),
    countAlerts: id => count('price_alerts', 'master_product_id', id),
    async listListings(masterId) {
      const out: SnapshotListing[] = [];
      for (let page = 0; page < MAX_REKEY_PAGES; page += 1) {
        const from = page * REKEY_PAGE_SIZE;
        const raw = await supabase
          .from('products')
          .select('id, cluster_id, item_id')
          .eq('cluster_id', masterId)
          .order('id')
          .range(from, from + REKEY_PAGE_SIZE - 1);
        const rows = readRekeyPostgrestArray(raw, 'read products') as unknown as SnapshotListing[];
        for (const row of rows) {
          out.push({ id: row.id, cluster_id: row.cluster_id, item_id: row.item_id });
        }
        if (rows.length < REKEY_PAGE_SIZE) return out;
      }
      throw new Error(`read products: pagination exceeded ${MAX_REKEY_PAGES} pages`);
    },
    async listAlerts(masterId) {
      const out: SnapshotAlert[] = [];
      for (let page = 0; page < MAX_REKEY_PAGES; page += 1) {
        const from = page * REKEY_PAGE_SIZE;
        const raw = await supabase
          .from('price_alerts')
          .select('id, master_product_id')
          .eq('master_product_id', masterId)
          .order('id')
          .range(from, from + REKEY_PAGE_SIZE - 1);
        const rows = readRekeyPostgrestArray(
          raw,
          'read price_alerts'
        ) as unknown as SnapshotAlert[];
        for (const row of rows) out.push({ id: row.id, master_product_id: row.master_product_id });
        if (rows.length < REKEY_PAGE_SIZE) return out;
      }
      throw new Error(`read price_alerts: pagination exceeded ${MAX_REKEY_PAGES} pages`);
    },
    async countAlertCollisions(fromMasterId, toMasterId) {
      const [from, to] = await Promise.all([
        alertFingerprints(fromMasterId),
        alertFingerprints(toMasterId),
      ]);
      const taken = new Set(to);
      return from.filter(fingerprint => taken.has(fingerprint)).length;
    },
    async countMastersOfItem(itemId, exceptMasterId) {
      const raw = await supabase
        .from('master_products')
        .select('*', { count: 'exact', head: true })
        .eq('item_id', itemId)
        .neq('id', exceptMasterId);
      return readRekeyPostgrestCount(raw, 'count master_products of item');
    },
    async countReferences(masterId, itemId) {
      const [placeDetails, productPoints, reviewPoints] = await Promise.all([
        count('place_details', 'master_id', masterId),
        count('product_points', 'master_id', masterId),
        count('review_points', 'cluster_id', masterId),
      ]);
      let itemReviews = 0;
      let itemRelations = 0;
      if (itemId) {
        const raw = await supabase
          .from('reviews')
          .select('*', { count: 'exact', head: true })
          .eq('item_id', itemId)
          .is('product_id', null);
        itemReviews = readRekeyPostgrestCount(raw, 'count reviews');
        itemRelations = await countAny(
          'item_relations',
          ['source_item_id', 'target_item_id'],
          itemId
        );
      }
      return { placeDetails, itemReviews, itemRelations, productPoints, reviewPoints };
    },
    async listItemRelations(itemId) {
      const out: SnapshotRelation[] = [];
      for (let page = 0; page < MAX_REKEY_PAGES; page += 1) {
        const from = page * REKEY_PAGE_SIZE;
        const raw = await supabase
          .from('item_relations')
          .select(
            'id, source_item_id, target_item_id, relation_type, role_label, phase_or_scope, status'
          )
          .or(`source_item_id.eq.${itemId},target_item_id.eq.${itemId}`)
          .order('id')
          .range(from, from + REKEY_PAGE_SIZE - 1);
        const rows = readRekeyPostgrestArray(
          raw,
          'read item_relations'
        ) as unknown as SnapshotRelation[];
        for (const row of rows) out.push({ ...row });
        if (rows.length < REKEY_PAGE_SIZE) return out;
      }
      throw new Error(`read item_relations: pagination exceeded ${MAX_REKEY_PAGES} pages`);
    },
    async listExpertCitations(masterId, itemId) {
      const out: SnapshotCitation[] = [];
      for (let page = 0; page < MAX_REKEY_PAGES; page += 1) {
        const from = page * REKEY_PAGE_SIZE;
        const query = supabase
          .from('expert_citations')
          .select('id, master_product_id, item_id, source_id, status');
        const raw = await (
          itemId
            ? query.or(`master_product_id.eq.${masterId},item_id.eq.${itemId}`)
            : query.eq('master_product_id', masterId)
        )
          .order('id')
          .range(from, from + REKEY_PAGE_SIZE - 1);
        const rows = readRekeyPostgrestArray(
          raw,
          'read expert_citations'
        ) as unknown as SnapshotCitation[];
        for (const row of rows) out.push({ ...row });
        if (rows.length < REKEY_PAGE_SIZE) return out;
      }
      throw new Error(`read expert_citations: pagination exceeded ${MAX_REKEY_PAGES} pages`);
    },
    async moveExpertCitations(fromMasterId, toMasterId, toItemId, citationIds) {
      let changed = 0;
      for (let i = 0; i < citationIds.length; i += 100) {
        // Guarded by the master the plan read: a citation another writer moved is not touched. A
        // unique-index collision (same Item and source, both published) fails the whole statement.
        const raw = await supabase
          .from('expert_citations')
          .update({ master_product_id: toMasterId, item_id: toItemId })
          .in('id', citationIds.slice(i, i + 100))
          .eq('master_product_id', fromMasterId)
          .select('id');
        let rows: Record<string, unknown>[];
        try {
          rows = readRekeyPostgrestArray(raw, 'move expert_citations');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Earlier batches are committed: say how many, so the run can be finished or reverted.
          throw new Error(
            `${msg}${changed > 0 ? ` (${changed} citation(s) in earlier batches were already moved; the snapshot lists all planned rows)` : ''}`
          );
        }
        changed += rows.length;
      }
      return changed;
    },
    async moveItemRelations(fromItemId, toItemId, relationIds) {
      let changed = 0;
      for (const id of relationIds) {
        const rawFound = await supabase
          .from('item_relations')
          .select('id, source_item_id, target_item_id')
          .eq('id', id)
          .limit(2);
        const rows = readRekeyPostgrestArray(rawFound, 'read item_relations') as unknown as {
          id: string;
          source_item_id: string;
          target_item_id: string;
        }[];
        if (rows.length !== 1) continue;
        const row = rows[0]!;
        const source = row.source_item_id === fromItemId ? toItemId : row.source_item_id;
        const target = row.target_item_id === fromItemId ? toItemId : row.target_item_id;
        if (source === row.source_item_id && target === row.target_item_id) continue;
        // Guarded by the endpoints read just now: a row another writer changed meanwhile is not touched.
        const rawUpdated = await supabase
          .from('item_relations')
          .update({ source_item_id: source, target_item_id: target })
          .eq('id', id)
          .eq('source_item_id', row.source_item_id)
          .eq('target_item_id', row.target_item_id)
          .select('id');
        const updated = readRekeyPostgrestArray(rawUpdated, 'move item_relations');
        changed += updated.length;
      }
      return changed;
    },
    async archiveItemRelations(itemId, relationIds) {
      let changed = 0;
      for (let i = 0; i < relationIds.length; i += 100) {
        const raw = await supabase
          .from('item_relations')
          .update({ status: 'archived' })
          .in('id', relationIds.slice(i, i + 100))
          .or(`source_item_id.eq.${itemId},target_item_id.eq.${itemId}`)
          .neq('status', 'archived')
          .select('id');
        const rows = readRekeyPostgrestArray(raw, 'archive item_relations');
        changed += rows.length;
      }
      return changed;
    },
    updateItem: (id, patch, expectedKey, guard) =>
      patchRow('items', id, patch, 'item_key', expectedKey, guard),
    updateMaster: (id, patch, expectedKey) =>
      patchRow('master_products', id, patch, 'model_key', expectedKey),
    async moveListings(fromMasterId, toMasterId, toItemId) {
      const raw = await supabase
        .from('products')
        .update({ cluster_id: toMasterId, item_id: toItemId, updated_at: new Date().toISOString() })
        .eq('cluster_id', fromMasterId)
        .select('id');
      const rows = readRekeyPostgrestArray(raw, 'move listings');
      return rows.length;
    },
    async moveAlerts(fromMasterId, toMasterId) {
      const raw = await supabase
        .from('price_alerts')
        .update({ master_product_id: toMasterId, updated_at: new Date().toISOString() })
        .eq('master_product_id', fromMasterId)
        .select('id');
      const rows = readRekeyPostgrestArray(raw, 'move alerts');
      return rows.length;
    },
    async refreshStats(masterId, itemId) {
      const market = await supabase.rpc('refresh_master_market_stats', { p_master_id: masterId });
      readRekeyPostgrestRpc(market, 'refresh_master_market_stats');
      const item = await supabase.rpc('refresh_item_stats', { p_item_id: itemId });
      readRekeyPostgrestRpc(item, 'refresh_item_stats');
    },
  };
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
  const { url } = resolveBackfillSupabaseTarget(trimmedUrl);
  const { createClient } = await import('@supabase/supabase-js');
  return scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
}

/** The job against the database the environment names. */
export async function rekeyPreviousSlugs(args: RekeyArgs): Promise<RekeyResult> {
  if (!isPlainEnvelope(args)) {
    throw new Error('rekeyPreviousSlugs requires a plain args object');
  }
  const unsafeArgsKey = hasUnsafeOwnKey(args);
  if (unsafeArgsKey === OWN_PROP_THREW || unsafeArgsKey) {
    throw new Error('rekeyPreviousSlugs args contains an unsafe property key');
  }
  const rawApply = readOwnPropStrict(args, 'apply');
  if (rawApply === OWN_PROP_THREW || typeof rawApply !== 'boolean') {
    throw new Error('rekeyPreviousSlugs requires args.apply');
  }
  const rawPlaceDuplicates = readOwnPropStrict(args, 'placeDuplicates');
  if (
    rawPlaceDuplicates === OWN_PROP_THREW ||
    (rawPlaceDuplicates !== undefined && typeof rawPlaceDuplicates !== 'boolean')
  ) {
    throw new Error('rekeyPreviousSlugs requires args.placeDuplicates to be a boolean');
  }
  const rawExpect = readOwnPropStrict(args, 'expect');
  if (rawExpect === OWN_PROP_THREW) {
    throw new Error('rekeyPreviousSlugs received unreadable args.expect');
  }
  if (
    rawExpect !== undefined &&
    (typeof rawExpect !== 'number' ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0 ||
      Object.is(rawExpect, -0))
  ) {
    throw new Error('rekeyPreviousSlugs requires args.expect to be a non-negative safe integer');
  }
  const rawSnapshotDir = readOwnPropStrict(args, 'snapshotDir');
  if (rawSnapshotDir === OWN_PROP_THREW) {
    throw new Error('rekeyPreviousSlugs received unreadable args.snapshotDir');
  }
  const safeSnapshotDir =
    rawSnapshotDir !== undefined
      ? validateSafePathArg(rawSnapshotDir, '--snapshot-dir')
      : DEFAULT_SNAPSHOT_DIR;
  const rawRevert = readOwnPropStrict(args, 'revert');
  if (rawRevert === OWN_PROP_THREW) {
    throw new Error('rekeyPreviousSlugs received unreadable args.revert');
  }
  const safeRevert =
    rawRevert !== undefined ? validateSafePathArg(rawRevert, '--revert') : undefined;
  const rawCitationRepoints = readOwnPropStrict(args, 'citationRepoints');
  if (rawCitationRepoints === OWN_PROP_THREW) {
    throw new Error('rekeyPreviousSlugs received unreadable args.citationRepoints');
  }
  if (rawCitationRepoints !== undefined && !safeIsArray(rawCitationRepoints)) {
    throw new Error('rekeyPreviousSlugs requires args.citationRepoints to be an array');
  }
  const rawPairs = readOwnPropStrict(args, 'pairs');
  if (rawPairs === OWN_PROP_THREW) {
    throw new Error('rekeyPreviousSlugs received unreadable args.pairs');
  }
  // A citation repair names slugs, not pairs (parseRekeyArgs left `pairs` empty).
  const validatedPairs = rawCitationRepoints
    ? ([] as readonly RekeyPair[])
    : validateRekeyPairs(rawPairs as readonly RekeyPair[]);
  const safeArgs: RekeyArgs = {
    pairs: validatedPairs,
    ...(rawCitationRepoints !== undefined
      ? { citationRepoints: rawCitationRepoints as readonly CitationRepoint[] }
      : {}),
    ...(rawPlaceDuplicates === true ? { placeDuplicates: true } : {}),
    apply: rawApply,
    ...(rawExpect !== undefined ? { expect: rawExpect } : {}),
    ...(rawSnapshotDir !== undefined ? { snapshotDir: safeSnapshotDir } : {}),
    ...(safeRevert !== undefined ? { revert: safeRevert } : {}),
  };
  const writeSnapshot = createFileSnapshotWriter(safeSnapshotDir);
  const store = createSupabaseRekeyStore(await createRateSupabaseClientFromEnv());
  return runRekey(store, safeArgs, {
    writeSnapshot,
    announce: line => process.stdout.write(`${line}\n`),
  });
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
    const args = parseRekeyArgs(rawArgv.slice(2));
    if (args.revert !== undefined) {
      const rawText = await readSnapshotFileBounded(args.revert);
      const snapshot = parseRekeySnapshot(JSON.parse(rawText));
      process.stdout.write(`${formatRevertPlan(buildRevertPlan(snapshot), snapshot)}\n`);
      process.stdout.write(
        'dry run: nothing written (a real revert is a separate, approved step)\n'
      );
      return;
    }
    const result = await rekeyPreviousSlugs(args);
    process.stdout.write(`${formatRekeyPlan(result.plan)}\n`);
    process.stdout.write(
      `${result.dryRun ? 'dry run: nothing written (add --apply --expect <rows> to write)' : `applied: ${result.written} row(s) written`}\n`
    );
  })().catch((err: unknown) => {
    logger.error('rekey.fatal', `Re-key run failed: ${safeErrorMessage(err)}`);
    process.exit(1);
  });
}
