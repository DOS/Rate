/**
 * Strips the locale prefix from own-site URLs stored in two tables (DOS/Rate#3114, tooling for
 * DOS/Rate#2392). rate.vn keeps one URL per page and the locale in a cookie, so a stored
 * `https://rate.vn/vi/chains/starbucks` should read `https://rate.vn/chains/starbucks`. Rate
 * Services runs no ad-hoc SQL; every Production write goes through a guarded job like this one.
 *
 * What it reads: `expert_citations.source_url` (unique) and `item_relations.source_url`. A row
 * is affected only when its URL starts with `http://` or `https://`, then exactly the host
 * `rate.vn` or `www.rate.vn`, then a leading path segment that is `/vi`, `/en` or `/cs`
 * (lower case, ending at `/`, `?`, `#` or the end). Only that one segment goes: `/vi/x?y#z`
 * becomes `/x?y#z`, `/cs#z` becomes `/#z`, scheme, host, query and fragment stay as they are.
 * Any other host (`rate.vn.example.com`, `rate.vn@host`, another site) and any other path is
 * never read as affected and never written.
 *
 * - Dry run is the default: one line per affected row (table, id, column, old, new) and a total.
 *   A row whose new URL would break the table's unique key (an `expert_citations` row whose new
 *   `source_url` another row already holds, or that another planned row also produces) is
 *   BLOCKED with the reason and never written.
 * - `--apply --expect <n>`: n is the number of rows the plan changes; the job stops before any
 *   write unless it matches and nothing is blocked. Every update repeats `id` and the old URL as
 *   conditions, so a row that changed since the read is skipped and reported (never overwritten);
 *   the run then fails after the other rows with the skipped ids listed.
 * - Before the first write a JSON snapshot (`strip-locale-url-prefix-<timestamp>.json` in
 *   `--snapshot-dir`, default `purge-backup`, never overwritten, read back and compared) holds
 *   every planned row with its old and new URL. When it cannot be written and verified nothing
 *   is changed.
 * - `--revert <snapshot>` prints the reverse plan (nothing written). `--revert <snapshot> --apply
 *   --expect <n>` restores the old URLs, each row only while it still holds the new URL, with the
 *   same unique-key check. A snapshot whose new URL is not exactly the old URL with its prefix
 *   stripped is refused, so an edited snapshot cannot write an arbitrary URL.
 *
 * It writes one column of one row per statement (the URL column), nothing else, and creates or
 * deletes no row. Database triggers still run on that update: updated_at moves, and
 * expert_citations_before_write re-checks item_id against the master product (an inconsistent
 * row raises and the run stops, reporting how far it got).
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts --apply --expect <n> [--plan-hash <sha256-hex>] [--snapshot-dir <dir>]
 *   ... --only <table:id,...>   Plans only these rows (the dry run prints the list to paste); a row that does not exist fails. Not with --revert.
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts --revert <snapshot.json>
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts --revert <snapshot.json> --apply --expect <n> [--plan-hash <sha256-hex>]
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import { assertOnlyKnown, normalizeOnlyList, onlyHint, parseOnlyList } from '../only-filter.js';
import { assertPlanHashMatch, computePlanHash, parsePlanHash } from '../plan-hash.js';
import type { RateSupabaseClient } from '../types.js';
import {
  DEFAULT_SNAPSHOT_DIR,
  createRateSupabaseClientFromEnv,
  describeDbError,
} from './rekey-previous-slugs.js';

const logger = createImporterLogger('StripLocaleUrlPrefixJob');
const MAX_CLI_ARG_LENGTH = 65_536;
const MAX_CLI_ARGV_LENGTH = 1024;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_SNAPSHOT_CREATED_AT_LENGTH = 128;
export const MAX_SNAPSHOT_FILE_BYTES = 16 * 1024 * 1024;
const PAGE_SIZE = 500;
/** Rows read per table; more than this and the job stops instead of planning on a partial read. */
const MAX_ROWS_PER_TABLE = 20_000;
/** Hard upper bound on PostgREST pages per table (MAX_ROWS_PER_TABLE plus a terminating page). */
export const MAX_STRIP_PAGES = Math.ceil(MAX_ROWS_PER_TABLE / PAGE_SIZE) + 1;
const MAX_SNAPSHOT_ROWS = 5_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const OWN_PROP_THREW = Symbol('strip-locale-own-prop-threw');
const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return false;
    }
    return !Object.hasOwn(value, '__proto__');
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

function readOwnPropStrict(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc) return OWN_PROP_THREW;
    if (
      (Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return OWN_PROP_THREW;
    }
    return (record as Record<string, unknown>)[key];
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
    const value = readOwnPropStrict(row, key);
    if (value === OWN_PROP_THREW) {
      return null;
    }
    copy[key] = value;
  }
  return copy;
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

export function validateSafePathArg(value: unknown, flagName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${flagName} must be a non-empty path`);
  }
  if (
    value.trim() === '' ||
    value.length > MAX_PATH_ARG_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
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

function readDenseStrings(raw: unknown, label: string, maxLength: number): string[] {
  if (!safeIsArray(raw)) {
    throw new Error(`${label} must be an array of strings`);
  }
  let rawLength: unknown;
  try {
    rawLength = raw.length;
  } catch {
    throw new Error(`${label} length could not be read`);
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    rawLength > maxLength
  ) {
    throw new Error(`${label} length is invalid or exceeds bounds`);
  }
  const out: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(raw, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(`${label}[${i}] could not be read`);
    }
    if (!present) {
      throw new Error(`${label} must not contain sparse holes (index ${i})`);
    }
    const item = readOwnPropStrict(raw, indexKey);
    if (item === OWN_PROP_THREW) {
      throw new Error(`${label}[${i}] could not be read`);
    }
    if (typeof item !== 'string') {
      throw new Error(`${label}[${i}] must be a string`);
    }
    out.push(item);
  }
  return out;
}

function resolveStoreMethod(store: object, methodName: string): boolean {
  try {
    let cur: object | null = store;
    while (cur && cur !== Object.prototype) {
      if (Object.hasOwn(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (!desc) return false;
        if (
          (Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set')) &&
          typeof desc.get !== 'function'
        ) {
          return false;
        }
        return typeof (store as Record<string, unknown>)[methodName] === 'function';
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return false;
  } catch {
    return false;
  }
}

function validateStripStore(
  store: unknown,
  requiredMethods: readonly (keyof StripStore)[],
  caller: string
): StripStore {
  if (typeof store !== 'object' || store === null || safeIsArray(store)) {
    throw new Error(`${caller}: store must be an object`);
  }
  try {
    Object.getPrototypeOf(store);
  } catch {
    throw new Error(`${caller}: store is unreadable`);
  }
  for (const method of requiredMethods) {
    if (!resolveStoreMethod(store, method)) {
      throw new Error(`${caller}: store.${method} must be a function`);
    }
  }
  return store as StripStore;
}

function safeIsValidDate(value: unknown): value is Date {
  try {
    return value instanceof Date && Number.isFinite(value.getTime());
  } catch {
    return false;
  }
}

/** The columns the job may read and write: an allow list, never taken from input. */
export const URL_TARGETS = [
  { table: 'expert_citations', column: 'source_url', uniqueUrl: true },
  { table: 'item_relations', column: 'source_url', uniqueUrl: false },
] as const;
export type UrlTarget = (typeof URL_TARGETS)[number];
export type UrlTable = UrlTarget['table'];

/* ------------------------------------------------------------------------------------------ */
/* The URL rule                                                                               */
/* ------------------------------------------------------------------------------------------ */

const OWN_URL = /^(https?:\/\/(?:www\.)?rate\.vn)\/([a-z]{2})(?=[/?#]|$)([\s\S]*)$/i;
const LOCALES: ReadonlySet<string> = new Set(['vi', 'en', 'cs']);

/**
 * The URL without its leading locale segment, or null when it is not an own-site URL with one.
 * The host is matched in full (`rate.vn.evil.com` and `rate.vn@evil.com` never match: a `/` must
 * follow the host) and the locale must be exactly `vi`, `en` or `cs`.
 */
export function stripLocalePrefix(url: string): string | null {
  if (typeof url !== 'string' || /\p{Cc}/u.test(url) || hasLoneSurrogate(url)) {
    return null;
  }
  const match = OWN_URL.exec(url);
  if (!match || !LOCALES.has(match[2]!)) return null;
  const rest = match[3]!;
  return `${match[1]}${rest.startsWith('/') ? rest : `/${rest}`}`;
}

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface StripArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly planHash?: string;
  /**
   * Plans only these rows, each named `<table>:<id>` (`expert_citations:…`, `item_relations:…`)
   * exactly as the dry run printed them; these rows carry no model_key. Not with `--revert`.
   */
  readonly only?: readonly string[];
  readonly snapshotDir?: string;
  readonly revert?: string;
}

export function parseStripArgs(argv: readonly string[]): StripArgs {
  const args = readDenseStrings(argv, 'argv', MAX_CLI_ARGV_LENGTH);
  let apply = false;
  const values = new Map<string, string>();
  const valued = new Set(['--expect', '--plan-hash', '--snapshot-dir', '--revert', '--only']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (valued.has(arg)) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (value.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
        throw new Error(
          `${arg} has a value that is too long or holds a control character or lone surrogate`
        );
      }
      if (values.has(arg)) throw new Error(`${arg} is repeated`);
      values.set(arg, value);
      i++;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }
  const expectRaw = values.get('--expect');
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw) || !Number.isSafeInteger(Number(expectRaw))) {
      throw new Error(`--expect needs a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = Number(expectRaw);
  }
  const planHashRaw = values.get('--plan-hash');
  const planHash = planHashRaw === undefined ? undefined : parsePlanHash(planHashRaw);
  const snapshotDirRaw = values.get('--snapshot-dir');
  const snapshotDir =
    snapshotDirRaw === undefined
      ? undefined
      : validateSafePathArg(snapshotDirRaw, '--snapshot-dir');
  const revertRaw = values.get('--revert');
  const revert = revertRaw === undefined ? undefined : validateSafePathArg(revertRaw, '--revert');
  if (apply && expect === undefined) throw new Error('--apply needs --expect <rows>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  if (!apply && planHash !== undefined) throw new Error('--plan-hash only goes with --apply');
  const onlyRaw = values.get('--only');
  if (onlyRaw !== undefined && revert !== undefined) {
    throw new Error('--only and --revert cannot be used together');
  }
  const only =
    onlyRaw === undefined ? undefined : parseOnlyList(onlyRaw, 'row keys (<table>:<id>)');
  if (revert !== undefined && snapshotDir !== undefined) {
    throw new Error('--revert reads a snapshot: it takes no --snapshot-dir');
  }
  if (!apply && snapshotDir !== undefined) throw new Error('--snapshot-dir only goes with --apply');
  return {
    apply,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(planHash !== undefined ? { planHash } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    ...(revert !== undefined ? { revert } : {}),
  };
}

function validateOnlyEntries(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  const dense = readDenseStrings(raw, 'only', MAX_ROWS_PER_TABLE);
  for (let i = 0; i < dense.length; i += 1) {
    if (hasLoneSurrogate(dense[i]!)) {
      throw new Error('--only needs a comma-separated list of row keys (<table>:<id>)');
    }
  }
  return normalizeOnlyList(dense, 'row keys (<table>:<id>)');
}

function validateStripArgs(args: unknown, caller: string): StripArgs {
  if (!isPlainRecord(args)) {
    throw new Error(`${caller}: args must be a plain object`);
  }
  const rawApply = readOwnPropStrict(args, 'apply');
  if (rawApply === OWN_PROP_THREW || typeof rawApply !== 'boolean') {
    throw new Error(`${caller}: args.apply must be a boolean`);
  }
  const rawExpect = readOwnPropStrict(args, 'expect');
  if (rawExpect === OWN_PROP_THREW) {
    throw new Error(`${caller}: args.expect could not be read`);
  }
  let expect: number | undefined;
  if (rawExpect !== undefined) {
    if (
      typeof rawExpect !== 'number' ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0 ||
      Object.is(rawExpect, -0)
    ) {
      throw new Error(`${caller}: args.expect must be a non-negative safe integer`);
    }
    expect = rawExpect;
  }
  const rawPlanHash = readOwnPropStrict(args, 'planHash');
  if (rawPlanHash === OWN_PROP_THREW) {
    throw new Error(`${caller}: args.planHash could not be read`);
  }
  const planHash = rawPlanHash === undefined ? undefined : parsePlanHash(rawPlanHash);
  const rawOnly = readOwnPropStrict(args, 'only');
  if (rawOnly === OWN_PROP_THREW) {
    throw new Error(`${caller}: args.only could not be read`);
  }
  const only = validateOnlyEntries(rawOnly);
  const rawSnapshotDir = readOwnPropStrict(args, 'snapshotDir');
  if (rawSnapshotDir === OWN_PROP_THREW) {
    throw new Error(`${caller}: args.snapshotDir could not be read`);
  }
  const snapshotDir =
    rawSnapshotDir === undefined
      ? undefined
      : validateSafePathArg(rawSnapshotDir, 'args.snapshotDir');
  const rawRevert = readOwnPropStrict(args, 'revert');
  if (rawRevert === OWN_PROP_THREW) {
    throw new Error(`${caller}: args.revert could not be read`);
  }
  const revert =
    rawRevert === undefined ? undefined : validateSafePathArg(rawRevert, 'args.revert');
  return {
    apply: rawApply,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(planHash !== undefined ? { planHash } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    ...(revert !== undefined ? { revert } : {}),
  };
}

function validateStripDeps(deps: unknown, caller: string): StripDeps {
  if (deps === undefined) return {};
  if (!isPlainRecord(deps)) {
    throw new Error(`${caller}: deps must be a plain object`);
  }
  const rawWriteSnapshot = readOwnPropStrict(deps, 'writeSnapshot');
  if (rawWriteSnapshot === OWN_PROP_THREW) {
    throw new Error(`${caller}: deps.writeSnapshot could not be read`);
  }
  if (rawWriteSnapshot !== undefined && typeof rawWriteSnapshot !== 'function') {
    throw new Error(`${caller}: deps.writeSnapshot must be a function`);
  }
  const rawAnnounce = readOwnPropStrict(deps, 'announce');
  if (rawAnnounce === OWN_PROP_THREW) {
    throw new Error(`${caller}: deps.announce could not be read`);
  }
  if (rawAnnounce !== undefined && typeof rawAnnounce !== 'function') {
    throw new Error(`${caller}: deps.announce must be a function`);
  }
  return {
    ...(rawWriteSnapshot !== undefined
      ? { writeSnapshot: rawWriteSnapshot as StripSnapshotWriter }
      : {}),
    ...(rawAnnounce !== undefined ? { announce: rawAnnounce as (line: string) => void } : {}),
  };
}

function validateCandidateRows(raw: unknown, target: UrlTarget): UrlRow[] {
  if (!safeIsArray(raw)) {
    throw new Error(`planStrip: store.listCandidateRows(${target.table}) returned non-array data`);
  }
  let len: unknown;
  try {
    len = raw.length;
  } catch {
    throw new Error(
      `planStrip: store.listCandidateRows(${target.table}) returned unreadable array data`
    );
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error(
      `planStrip: store.listCandidateRows(${target.table}) returned unreadable array data`
    );
  }
  if (len > MAX_ROWS_PER_TABLE) {
    throw new Error(
      `${target.table} has more than ${MAX_ROWS_PER_TABLE} rows mentioning rate.vn: refusing to plan on a partial read`
    );
  }
  const out: UrlRow[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(raw, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned an unreadable row at index ${i}`
      );
    }
    if (!present) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned a sparse hole at index ${i}`
      );
    }
    const row = readOwnPropStrict(raw, indexKey);
    if (row === OWN_PROP_THREW || !isPlainRecord(row)) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned a malformed row at index ${i}`
      );
    }
    const rowTable = readOwnPropStrict(row, 'table');
    if (rowTable === OWN_PROP_THREW || (rowTable !== undefined && rowTable !== target.table)) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned mismatched table at index ${i}`
      );
    }
    const id = readOwnPropStrict(row, 'id');
    if (
      id === OWN_PROP_THREW ||
      typeof id !== 'string' ||
      id.trim() === '' ||
      /\p{Cc}/u.test(id) ||
      hasLoneSurrogate(id)
    ) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned an invalid id at index ${i}`
      );
    }
    const url = readOwnPropStrict(row, 'url');
    if (url === OWN_PROP_THREW || typeof url !== 'string') {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned a non-string url at index ${i}`
      );
    }
    if (seenIds.has(id)) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned duplicate row id ${id}`
      );
    }
    seenIds.add(id);
    out.push({ table: target.table, id, url });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Store                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface UrlRow {
  readonly table: UrlTable;
  readonly id: string;
  readonly url: string;
}

export interface StripStore {
  /** Every row of the table whose URL mentions rate.vn, by id; more than the cap throws. */
  listCandidateRows(target: UrlTarget): Promise<UrlRow[]>;
  /** The id of a row of the table whose URL is exactly `url`, or null. */
  findIdByUrl(target: UrlTarget, url: string): Promise<string | null>;
  /** The current URL of one row, or null when the row does not exist or has no URL. */
  readUrl(target: UrlTarget, id: string): Promise<string | null>;
  /** Sets the URL while the row still holds `oldUrl`; true when exactly that row changed. */
  updateUrl(target: UrlTarget, id: string, oldUrl: string, newUrl: string): Promise<boolean>;
}

const TARGET_BY_TABLE: ReadonlyMap<string, UrlTarget> = new Map(URL_TARGETS.map(t => [t.table, t]));

/* ------------------------------------------------------------------------------------------ */
/* Plan                                                                                       */
/* ------------------------------------------------------------------------------------------ */

export interface StripRowPlan {
  readonly table: UrlTable;
  readonly column: string;
  readonly id: string;
  readonly oldUrl: string;
  readonly newUrl: string;
  readonly blocked?: string;
}

export interface StripPlan {
  readonly rows: readonly StripRowPlan[];
  readonly changes: readonly StripRowPlan[];
  readonly blocked: readonly StripRowPlan[];
}

/** The name a row goes by in `--only`. */
export const rowKey = (table: string, id: string): string => `${table}:${id}`;

export async function planStrip(store: StripStore, only?: readonly string[]): Promise<StripPlan> {
  const validStore = validateStripStore(store, ['listCandidateRows', 'findIdByUrl'], 'planStrip');
  const normalizedOnly = validateOnlyEntries(only);
  const rows: StripRowPlan[] = [];
  const onlySet = normalizedOnly === undefined ? undefined : new Set(normalizedOnly);
  const seen = new Set<string>();
  for (const target of URL_TARGETS) {
    const candidates = validateCandidateRows(await validStore.listCandidateRows(target), target);
    for (const row of candidates) seen.add(rowKey(target.table, row.id));
    const mine: StripRowPlan[] = [];
    for (const row of candidates) {
      const newUrl = stripLocalePrefix(row.url);
      if (newUrl === null) continue;
      mine.push({
        table: target.table,
        column: target.column,
        id: row.id,
        oldUrl: row.url,
        newUrl,
      });
    }
    // A unique URL column: the new URL must be free, and no two planned rows may produce it.
    const producedBy = new Map<string, number>();
    for (const row of mine) producedBy.set(row.newUrl, (producedBy.get(row.newUrl) ?? 0) + 1);
    for (const row of mine) {
      // Pinned run: rows outside the approved set are not planned. The collision count above
      // still sees every affected row, so a pinned row that clashes with an unpinned one blocks.
      if (onlySet !== undefined && !onlySet.has(rowKey(target.table, row.id))) continue;
      let blocked: string | undefined;
      if (target.uniqueUrl) {
        if ((producedBy.get(row.newUrl) ?? 0) > 1) {
          blocked = `another planned row of ${target.table} produces the same new URL`;
        } else {
          const holder = await validStore.findIdByUrl(target, row.newUrl);
          if (
            holder !== null &&
            (typeof holder !== 'string' ||
              holder.trim() === '' ||
              /\p{Cc}/u.test(holder) ||
              hasLoneSurrogate(holder))
          ) {
            throw new Error(
              `planStrip: store.findIdByUrl(${target.table}) returned an invalid row id`
            );
          }
          if (holder !== null && holder !== row.id) {
            blocked = `${target.table}.${target.column} is unique and row ${holder} already holds the new URL`;
          }
        }
      }
      rows.push(blocked ? { ...row, blocked } : row);
    }
  }
  if (normalizedOnly !== undefined) {
    assertOnlyKnown(normalizedOnly, seen, 'row of expert_citations or item_relations');
  }
  return {
    rows,
    changes: rows.filter(r => !r.blocked),
    blocked: rows.filter(r => r.blocked),
  };
}

function printable(value: string): string {
  return JSON.stringify(value);
}

export function stripPlanHash(plan: StripPlan): string {
  return computePlanHash(
    'strip-locale-url-prefix:apply',
    plan.changes.map(r => ({
      id: rowKey(r.table, r.id),
      action: `strip:${r.column}`,
      value: { oldUrl: r.oldUrl, newUrl: r.newUrl },
    }))
  );
}

export function formatStripPlan(plan: StripPlan): string {
  const lines = [`${plan.rows.length} own-site URL row(s) carry a locale prefix:`];
  for (const r of plan.rows) {
    lines.push(
      `${r.blocked ? 'BLOCKED' : 'strip  '} ${r.table} ${r.id} ${r.column}: ${printable(r.oldUrl)} -> ${printable(r.newUrl)}${r.blocked ? ` (${r.blocked})` : ''}`
    );
  }
  const perTable = URL_TARGETS.map(
    t => `${t.table}: ${plan.rows.filter(r => r.table === t.table).length}`
  ).join(', ');
  lines.push(
    `total: ${plan.changes.length} to change, ${plan.blocked.length} blocked (${perTable})`
  );
  lines.push(`plan_hash=${stripPlanHash(plan)}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Snapshot                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface StripSnapshotRow {
  readonly table: UrlTable;
  readonly column: string;
  readonly id: string;
  readonly old_url: string;
  readonly new_url: string;
}

export interface StripSnapshot {
  readonly kind: 'strip-locale-url-prefix';
  readonly createdAt: string;
  readonly rows: readonly StripSnapshotRow[];
}

export function buildStripSnapshot(plan: StripPlan, now: Date = new Date()): StripSnapshot {
  if (!safeIsValidDate(now)) {
    throw new Error('snapshot timestamp must be a valid Date');
  }
  if (!isPlainRecord(plan)) {
    throw new Error('buildStripSnapshot requires a valid plan');
  }
  const rawChanges = readOwnPropStrict(plan, 'changes');
  if (rawChanges === OWN_PROP_THREW || !safeIsArray(rawChanges)) {
    throw new Error('buildStripSnapshot requires a valid plan');
  }
  const rows: StripSnapshotRow[] = [];
  for (let i = 0; i < rawChanges.length; i += 1) {
    const r = rawChanges[i] as StripRowPlan;
    rows.push({
      table: r.table,
      column: r.column,
      id: r.id,
      old_url: r.oldUrl,
      new_url: r.newUrl,
    });
  }
  return {
    kind: 'strip-locale-url-prefix',
    createdAt: now.toISOString(),
    rows,
  };
}

export type StripSnapshotWriter = (snapshot: StripSnapshot) => Promise<string>;

export interface StripSnapshotWriterDeps {
  readonly mkdirFn?: typeof mkdir;
  readonly writeFileFn?: typeof writeFile;
  readonly readFileFn?: typeof readFile;
  readonly lstatFn?: typeof lstat;
  readonly realpathFn?: typeof realpath;
}

function readOptionalFn<T extends (...args: never[]) => unknown>(
  deps: Record<string, unknown>,
  key: string
): T | undefined {
  const val = readOwnPropStrict(deps, key);
  if (val === OWN_PROP_THREW) {
    throw new Error(`createStripSnapshotWriter deps.${key} could not be read`);
  }
  if (val === undefined) return undefined;
  if (typeof val !== 'function') {
    throw new Error(`createStripSnapshotWriter deps.${key} must be a function`);
  }
  return val as T;
}

export function createStripSnapshotWriter(
  dir: string = DEFAULT_SNAPSHOT_DIR,
  deps?: StripSnapshotWriterDeps
): StripSnapshotWriter {
  const safeDir = validateSafePathArg(dir, 'snapshotDir');
  const resolvedDir = path.resolve(safeDir);
  let mkdirFn = mkdir;
  let writeFileFn = writeFile;
  let readFileFn: typeof readFile | undefined;
  let lstatFn = lstat;
  let realpathFn = realpath;
  if (deps !== undefined) {
    if (!isPlainRecord(deps)) {
      throw new Error('createStripSnapshotWriter deps must be a plain object');
    }
    mkdirFn = readOptionalFn<typeof mkdir>(deps, 'mkdirFn') ?? mkdir;
    writeFileFn = readOptionalFn<typeof writeFile>(deps, 'writeFileFn') ?? writeFile;
    readFileFn = readOptionalFn<typeof readFile>(deps, 'readFileFn');
    lstatFn = readOptionalFn<typeof lstat>(deps, 'lstatFn') ?? lstat;
    realpathFn = readOptionalFn<typeof realpath>(deps, 'realpathFn') ?? realpath;
  }

  return async snapshot => {
    if (!isPlainRecord(snapshot)) {
      throw new Error('snapshot must be a plain object');
    }
    const rawCreatedAt = readOwnPropStrict(snapshot, 'createdAt');
    if (rawCreatedAt === OWN_PROP_THREW) {
      throw new Error('snapshot createdAt getter threw');
    }
    const createdAt = validateSnapshotCreatedAt(rawCreatedAt);
    const filename = `strip-locale-url-prefix-${createdAt.replace(/[:.]/g, '-')}.json`;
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
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > MAX_SNAPSHOT_FILE_BYTES) {
      throw new Error(
        `snapshot exceeds maximum allowed size (${byteLength} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
      );
    }
    await assertNoSymlinkPath(resolvedDir, lstatFn, realpathFn, 'snapshot directory');
    await mkdirFn(resolvedDir, { recursive: true });
    const dirStat = await lstatFn(resolvedDir);
    const allowedRootSymlink =
      dirStat.isSymbolicLink() && (await isAllowedSystemRootSymlink(resolvedDir, 0, realpathFn));
    if (!allowedRootSymlink && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
      throw new Error('snapshot directory must be a real directory, not a symbolic link');
    }
    await writeFileFn(file, text, { flag: 'wx', encoding: 'utf8' });
    const fileStat = await lstatFn(file);
    if (fileStat.isSymbolicLink()) {
      throw new Error(`snapshot ${file} must not be a symbolic link`);
    }
    if (!fileStat.isFile()) {
      throw new Error(`snapshot ${file} is not a regular file`);
    }
    const back = readFileFn
      ? await readFileFn(file, 'utf8')
      : await readRegularFileUtf8NoFollow(file, MAX_SNAPSHOT_FILE_BYTES, 'snapshot');
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

/** Reads and validates a snapshot file from disk, rejecting unsafe paths, symlinks, non-regular files, and oversized files. */
export async function loadStripSnapshotFile(filePath: string): Promise<StripSnapshot> {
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
  if (!Number.isSafeInteger(st.size) || st.size > MAX_SNAPSHOT_FILE_BYTES) {
    throw new Error(
      `snapshot file exceeds maximum allowed size (${st.size} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
    );
  }
  const text = await readRegularFileUtf8NoFollow(
    resolvedPath,
    MAX_SNAPSHOT_FILE_BYTES,
    'snapshot file'
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`snapshot file is not valid JSON: ${safeErrorMessage(err)}`);
  }
  return parseStripSnapshot(parsed);
}

/** Validates a snapshot read from disk; throws on anything that is not exactly what the job wrote. */
export function parseStripSnapshot(raw: unknown): StripSnapshot {
  const fail = (why: string): never => {
    throw new Error(`not a strip-locale-url-prefix snapshot: ${why}`);
  };
  if (!isPlainRecord(raw)) return fail('not an object');
  const unsafeRootKey = hasUnsafeOwnKey(raw);
  if (unsafeRootKey === OWN_PROP_THREW || unsafeRootKey) {
    return fail('contains unsafe property key');
  }
  const rawKind = readOwnPropStrict(raw, 'kind');
  if (rawKind === OWN_PROP_THREW || rawKind !== 'strip-locale-url-prefix') {
    return fail('wrong kind');
  }
  const rawCreatedAt = readOwnPropStrict(raw, 'createdAt');
  if (rawCreatedAt === OWN_PROP_THREW) return fail('bad createdAt');
  let createdAt: string;
  try {
    createdAt = validateSnapshotCreatedAt(rawCreatedAt);
  } catch (err) {
    return fail(`bad createdAt: ${safeErrorMessage(err)}`);
  }
  const rawRows = readOwnPropStrict(raw, 'rows');
  if (rawRows === OWN_PROP_THREW || !safeIsArray(rawRows)) return fail('rows is not a list');
  let rowCount: unknown;
  try {
    rowCount = rawRows.length;
  } catch {
    return fail('rows length is unreadable');
  }
  if (typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || rowCount < 0) {
    return fail('rows length is invalid');
  }
  if (rowCount > MAX_SNAPSHOT_ROWS) return fail('too many rows');
  const seen = new Set<string>();
  const rows: StripSnapshotRow[] = [];
  for (let i = 0; i < rowCount; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(rawRows, indexKey);
    if (present === OWN_PROP_THREW) return fail(`row ${i} is unreadable`);
    if (!present) return fail(`row ${i} is missing`);
    const item = readOwnPropStrict(rawRows, indexKey);
    if (item === OWN_PROP_THREW) return fail(`row ${i} is unreadable`);
    if (!isPlainRecord(item)) return fail(`row ${i} is not an object`);
    const unsafeRowKey = hasUnsafeOwnKey(item);
    if (unsafeRowKey === OWN_PROP_THREW || unsafeRowKey) {
      return fail(`row ${i} contains unsafe property key`);
    }
    const rawTable = readOwnPropStrict(item, 'table');
    if (rawTable === OWN_PROP_THREW) return fail(`row ${i} table is unreadable`);
    const target = typeof rawTable === 'string' ? TARGET_BY_TABLE.get(rawTable) : undefined;
    if (!target) return fail(`row ${i} names a table the job does not write`);
    const rawColumn = readOwnPropStrict(item, 'column');
    if (rawColumn === OWN_PROP_THREW || rawColumn !== target.column) {
      return fail(`row ${i} names a column the job does not write`);
    }
    const rawId = readOwnPropStrict(item, 'id');
    if (rawId === OWN_PROP_THREW || typeof rawId !== 'string' || !UUID_PATTERN.test(rawId)) {
      return fail(`row ${i} has a bad id`);
    }
    const rawOldUrl = readOwnPropStrict(item, 'old_url');
    const rawNewUrl = readOwnPropStrict(item, 'new_url');
    if (
      rawOldUrl === OWN_PROP_THREW ||
      rawNewUrl === OWN_PROP_THREW ||
      typeof rawOldUrl !== 'string' ||
      typeof rawNewUrl !== 'string'
    ) {
      return fail(`row ${i} has a non-text URL`);
    }
    if (
      /\p{Cc}/u.test(rawOldUrl) ||
      hasLoneSurrogate(rawOldUrl) ||
      /\p{Cc}/u.test(rawNewUrl) ||
      hasLoneSurrogate(rawNewUrl)
    ) {
      return fail(`row ${i} has an invalid URL`);
    }
    // The new URL must be exactly the old one without its locale segment: an edited snapshot
    // cannot make a revert (or anything) write another URL.
    if (stripLocalePrefix(rawOldUrl) !== rawNewUrl) {
      return fail(`row ${i} new_url is not old_url without its locale prefix`);
    }
    const id = rawId.toLowerCase();
    const key = `${target.table}:${id}`;
    if (seen.has(key)) return fail(`row ${i} repeats ${key}`);
    seen.add(key);
    rows.push({
      table: target.table,
      column: target.column,
      id,
      old_url: rawOldUrl,
      new_url: rawNewUrl,
    });
  }
  return { kind: 'strip-locale-url-prefix', createdAt, rows };
}

/* ------------------------------------------------------------------------------------------ */
/* Run                                                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface StripDeps {
  readonly writeSnapshot?: StripSnapshotWriter;
  /** Told the plan and the snapshot path before the first write. */
  readonly announce?: (line: string) => void;
}

export interface StripResult {
  readonly dryRun: boolean;
  readonly plan: StripPlan;
  readonly written: number;
  readonly snapshotPath?: string;
}

export async function runStrip(
  store: StripStore,
  args: StripArgs,
  deps: StripDeps = {}
): Promise<StripResult> {
  const validArgs = validateStripArgs(args, 'runStrip');
  const validDeps = validateStripDeps(deps, 'runStrip');
  const validStore = validateStripStore(
    store,
    validArgs.apply
      ? ['listCandidateRows', 'findIdByUrl', 'updateUrl']
      : ['listCandidateRows', 'findIdByUrl'],
    'runStrip'
  );
  const plan = await planStrip(validStore, validArgs.only);
  if (!validArgs.apply) return { dryRun: true, plan, written: 0 };
  if (validArgs.expect === undefined) {
    throw new Error('apply needs expect (the number of rows the plan changes): nothing written');
  }
  validDeps.announce?.(formatStripPlan(plan));
  if (validArgs.expect !== plan.changes.length) {
    throw new Error(
      `--expect ${validArgs.expect} does not match the plan (${plan.changes.length} row(s)): nothing written`
    );
  }
  assertPlanHashMatch(validArgs.planHash, stripPlanHash(plan));
  if (plan.blocked.length > 0) {
    throw new Error(
      `${plan.blocked.length} row(s) blocked, nothing written: ${plan.blocked
        .map(b => `${b.table} ${b.id} (${b.blocked})`)
        .join('; ')}`
    );
  }
  if (plan.changes.length > MAX_SNAPSHOT_ROWS) {
    throw new Error(
      `${plan.changes.length} rows exceed the ${MAX_SNAPSHOT_ROWS} a snapshot can hold (revert would refuse it): nothing written`
    );
  }
  let snapshotPath: string | undefined;
  if (plan.changes.length > 0) {
    if (!validDeps.writeSnapshot) throw new Error('apply needs a snapshot writer: nothing written');
    try {
      snapshotPath = await validDeps.writeSnapshot(buildStripSnapshot(plan));
    } catch (err) {
      throw new Error(`snapshot could not be written, nothing changed: ${safeErrorMessage(err)}`);
    }
    logger.info('strip.snapshot', `snapshot written: ${snapshotPath}`);
    validDeps.announce?.(`snapshot: ${snapshotPath}`);
  }
  let written = 0;
  const changedSince: string[] = [];
  let failureMessage: string | undefined;
  for (const row of plan.changes) {
    const target = TARGET_BY_TABLE.get(row.table)!;
    try {
      const updated = await validStore.updateUrl(target, row.id, row.oldUrl, row.newUrl);
      if (typeof updated !== 'boolean') {
        throw new Error(`store.updateUrl(${target.table}) returned a non-boolean result`);
      }
      if (updated) {
        written += 1;
      } else {
        changedSince.push(`${row.table} ${row.id}`);
      }
    } catch (err) {
      failureMessage = safeErrorMessage(err);
      break;
    }
  }
  const problems = [
    ...(failureMessage !== undefined ? [failureMessage] : []),
    ...(changedSince.length > 0
      ? [
          `${changedSince.length} row(s) changed after the plan and were skipped: ${changedSince.join(', ')}`,
        ]
      : []),
  ];
  if (problems.length > 0) {
    throw new Error(
      `${problems.join(' | ')} (changed so far: ${written}; snapshot ${snapshotPath ?? 'none'}; re-run to re-plan)`
    );
  }
  logger.info('strip.applied', `${written} row(s) stripped`);
  return { dryRun: false, plan, written, ...(snapshotPath ? { snapshotPath } : {}) };
}

/* ------------------------------------------------------------------------------------------ */
/* Revert                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export type RevertVerdict = 'revert' | 'skipped' | 'blocked';

export interface RevertRowPlan {
  readonly row: StripSnapshotRow;
  readonly verdict: RevertVerdict;
  readonly reason?: string;
}

export interface RevertPlan {
  readonly rows: readonly RevertRowPlan[];
  readonly reverts: readonly RevertRowPlan[];
}

/** What a revert would do now: a row goes back only while it still holds the new URL. */
export async function planRevert(store: StripStore, snapshot: StripSnapshot): Promise<RevertPlan> {
  const validStore = validateStripStore(store, ['readUrl', 'findIdByUrl'], 'planRevert');
  const validSnapshot = parseStripSnapshot(snapshot);
  const rows: RevertRowPlan[] = [];
  for (const row of validSnapshot.rows) {
    const target = TARGET_BY_TABLE.get(row.table)!;
    const current = await validStore.readUrl(target, row.id);
    if (current !== null && typeof current !== 'string') {
      throw new Error(`planRevert: store.readUrl(${target.table}) returned a non-string url`);
    }
    if (current === null) {
      rows.push({ row, verdict: 'skipped', reason: 'the row no longer exists' });
    } else if (current === row.old_url) {
      rows.push({ row, verdict: 'skipped', reason: 'already holds the old URL' });
    } else if (current !== row.new_url) {
      rows.push({ row, verdict: 'skipped', reason: 'the URL changed since the strip' });
    } else if (target.uniqueUrl) {
      const holder = await validStore.findIdByUrl(target, row.old_url);
      if (
        holder !== null &&
        (typeof holder !== 'string' ||
          holder.trim() === '' ||
          /\p{Cc}/u.test(holder) ||
          hasLoneSurrogate(holder))
      ) {
        throw new Error(
          `planRevert: store.findIdByUrl(${target.table}) returned an invalid row id`
        );
      }
      rows.push(
        holder !== null && holder !== row.id
          ? {
              row,
              verdict: 'blocked',
              reason: `${target.table}.${target.column} is unique and row ${holder} holds the old URL`,
            }
          : { row, verdict: 'revert' }
      );
    } else {
      rows.push({ row, verdict: 'revert' });
    }
  }
  return { rows, reverts: rows.filter(r => r.verdict === 'revert') };
}

export function stripRevertPlanHash(plan: RevertPlan): string {
  return computePlanHash(
    'strip-locale-url-prefix:revert',
    plan.reverts.map(r => ({
      id: rowKey(r.row.table, r.row.id),
      action: `revert:${r.row.column}`,
      value: { oldUrl: r.row.new_url, newUrl: r.row.old_url },
    }))
  );
}

export function formatRevertPlan(plan: RevertPlan): string {
  const lines = [`revert plan for ${plan.rows.length} row(s):`];
  for (const r of plan.rows) {
    lines.push(
      `${r.verdict.padEnd(7)} ${r.row.table} ${r.row.id} ${r.row.column}: ${printable(r.row.new_url)} -> ${printable(r.row.old_url)}${r.reason ? ` (${r.reason})` : ''}`
    );
  }
  lines.push(`total: ${plan.reverts.length} to restore`);
  lines.push(`plan_hash=${stripRevertPlanHash(plan)}`);
  return lines.join('\n');
}

export async function runRevert(
  store: StripStore,
  snapshot: StripSnapshot,
  args: StripArgs,
  deps: Pick<StripDeps, 'announce'> = {}
): Promise<{ dryRun: boolean; plan: RevertPlan; written: number }> {
  const validArgs = validateStripArgs(args, 'runRevert');
  const validDeps = validateStripDeps(deps, 'runRevert');
  const validStore = validateStripStore(
    store,
    validArgs.apply ? ['readUrl', 'findIdByUrl', 'updateUrl'] : ['readUrl', 'findIdByUrl'],
    'runRevert'
  );
  const validSnapshot = parseStripSnapshot(snapshot);
  const plan = await planRevert(validStore, validSnapshot);
  if (!validArgs.apply) return { dryRun: true, plan, written: 0 };
  if (validArgs.expect === undefined) {
    throw new Error('revert apply needs expect (the number of rows to restore): nothing written');
  }
  validDeps.announce?.(formatRevertPlan(plan));
  if (validArgs.expect !== plan.reverts.length) {
    throw new Error(
      `--expect ${validArgs.expect} does not match the revert plan (${plan.reverts.length} row(s)): nothing written`
    );
  }
  assertPlanHashMatch(validArgs.planHash, stripRevertPlanHash(plan));
  const blocked = plan.rows.filter(r => r.verdict === 'blocked');
  if (blocked.length > 0) {
    throw new Error(
      `${blocked.length} row(s) blocked, nothing written: ${blocked
        .map(b => `${b.row.table} ${b.row.id} (${b.reason})`)
        .join('; ')}`
    );
  }
  let written = 0;
  const changedSince: string[] = [];
  let failureMessage: string | undefined;
  for (const { row } of plan.reverts) {
    const target = TARGET_BY_TABLE.get(row.table)!;
    try {
      const updated = await validStore.updateUrl(target, row.id, row.new_url, row.old_url);
      if (typeof updated !== 'boolean') {
        throw new Error(`store.updateUrl(${target.table}) returned a non-boolean result`);
      }
      if (updated) {
        written += 1;
      } else {
        changedSince.push(`${row.table} ${row.id}`);
      }
    } catch (err) {
      failureMessage = safeErrorMessage(err);
      break;
    }
  }
  const problems = [
    ...(failureMessage !== undefined ? [failureMessage] : []),
    ...(changedSince.length > 0
      ? [
          `${changedSince.length} row(s) changed after the plan and were skipped: ${changedSince.join(', ')}`,
        ]
      : []),
  ];
  if (problems.length > 0) {
    throw new Error(`${problems.join(' | ')} (restored so far: ${written}; re-run to re-plan)`);
  }
  logger.info('strip.reverted', `${written} row(s) restored`);
  return { dryRun: false, plan, written };
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

function formatStripDbError(rawError: unknown): string {
  if (rawError === OWN_PROP_THREW) {
    return 'PostgREST response error getter threw';
  }
  if (typeof rawError === 'string') {
    const clean = rawError
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return clean || 'no error detail returned by the API';
  }
  if (typeof rawError === 'object' && rawError !== null && !safeIsArray(rawError)) {
    try {
      const described = describeDbError(rawError as Parameters<typeof describeDbError>[0]);
      if (described !== 'no error detail returned by the API') {
        return described;
      }
      if (rawError instanceof Error && typeof rawError.message === 'string') {
        const clean = rawError.message
          .replace(/\p{Cc}+/gu, ' ')
          .trim()
          .slice(0, 500);
        if (clean) return clean;
      }
      return described;
    } catch {
      return 'no error detail returned by the API';
    }
  }
  return 'no error detail returned by the API';
}

type StripPostgrestStatusResult =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validateStripPostgrestStatus(
  envelope: Record<string, unknown>
): StripPostgrestStatusResult {
  const hasStatus = hasOwnStrict(envelope, 'status');
  if (hasStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) return { ok: true, status: undefined };
  const status = readOwnPropStrict(envelope, 'status');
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
  if (status === 0 || status < 200 || status === 204 || status === 205 || status >= 300) {
    return { ok: false, problem: `PostgREST returned HTTP status ${status}` };
  }
  return { ok: true, status };
}

function validateStripPostgrestEnvelope(
  raw: unknown,
  action: string
): { readonly data: unknown; readonly status: number | undefined } {
  if (!isPlainRecord(raw)) {
    throw new Error(`${action}: PostgREST returned a malformed response envelope`);
  }
  const hasData = hasOwnStrict(raw, 'data');
  const hasError = hasOwnStrict(raw, 'error');
  if (hasData === OWN_PROP_THREW || hasError === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST returned an unreadable response envelope`);
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError !== null && rawError !== undefined) {
    throw new Error(`${action}: ${formatStripDbError(rawError)}`);
  }
  const statusResult = validateStripPostgrestStatus(raw);
  if (!statusResult.ok) {
    throw new Error(`${action}: ${statusResult.problem}`);
  }
  if (!hasData && !hasError) {
    throw new Error(`${action}: PostgREST returned an empty response envelope`);
  }
  const data = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (data === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST response data getter threw`);
  }
  if (!hasData || data === undefined) {
    throw new Error(`${action}: PostgREST returned a response without data`);
  }
  return { data, status: statusResult.status };
}

/**
 * Validates a PostgREST array-returning envelope (DOS/Rate#5247): fails closed on non-plain
 * envelopes, throwing getters / revoked proxies, own `__proto__`, missing data/error, non-null
 * errors, invalid/0/1xx/204/205/3xx/4xx/5xx HTTP statuses, non-array or sparse `data`, and
 * malformed/throwing rows.
 */
function readStripPostgrestArray(raw: unknown, action: string): Record<string, unknown>[] {
  const { data } = validateStripPostgrestEnvelope(raw, action);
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
    const row = readOwnPropStrict(data, indexKey);
    if (row === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    if (!isPlainRecord(row)) {
      throw new Error(`${action}: PostgREST returned a malformed row at index ${i}`);
    }
    const safeRow = snapshotPlainRow(row);
    if (!safeRow) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    rows.push(safeRow);
  }
  return rows;
}

function readRequiredId(
  row: Record<string, unknown>,
  field: string,
  action: string,
  index: number
): string {
  const value = readOwnPropStrict(row, field);
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      `${action}: PostgREST returned a malformed row at index ${index} (missing ${field})`
    );
  }
  return value;
}

export function createSupabaseStripStore(supabase: RateSupabaseClient): StripStore {
  return {
    async listCandidateRows(target) {
      const action = `read ${target.table}`;
      const out: UrlRow[] = [];
      const seenIds = new Set<string>();
      let after: string | null = null;
      for (let pageIndex = 0; ; pageIndex += 1) {
        if (pageIndex >= MAX_STRIP_PAGES) {
          throw new Error(
            `${action}: exceeded maximum pagination limit (${MAX_STRIP_PAGES} pages)`
          );
        }
        let query = supabase
          .from(target.table)
          .select(`id, ${target.column}`)
          .ilike(target.column, '%rate.vn%')
          .order('id')
          .limit(PAGE_SIZE);
        if (after !== null) query = query.gt('id', after);
        const raw = await query;
        const page = readStripPostgrestArray(raw, action);
        if (page.length > PAGE_SIZE) {
          throw new Error(
            `${action}: PostgREST returned oversized page (${page.length} rows, max ${PAGE_SIZE})`
          );
        }
        for (let i = 0; i < page.length; i += 1) {
          const row = page[i]!;
          const id = readRequiredId(row, 'id', action, i);
          const url = readOwnPropStrict(row, target.column);
          if (typeof url !== 'string') {
            throw new Error(
              `${action}: PostgREST returned a malformed row at index ${i} (invalid ${target.column})`
            );
          }
          if (after !== null && id <= after) {
            throw new Error(
              `${action}: PostgREST pagination stalled with non-advancing cursor id ${id} (after ${after})`
            );
          }
          if (seenIds.has(id)) {
            throw new Error(
              `${action}: PostgREST returned duplicate row id ${id} on page ${pageIndex}`
            );
          }
          seenIds.add(id);
          out.push({ table: target.table, id, url });
        }
        if (out.length > MAX_ROWS_PER_TABLE) {
          throw new Error(
            `${target.table} has more than ${MAX_ROWS_PER_TABLE} rows mentioning rate.vn: refusing to plan on a partial read`
          );
        }
        if (page.length < PAGE_SIZE) return out;
        const nextAfter = out[out.length - 1]!.id;
        if (after !== null && nextAfter <= after) {
          throw new Error(
            `${action}: PostgREST pagination stalled with non-advancing cursor id ${nextAfter} (after ${after})`
          );
        }
        after = nextAfter;
      }
    },
    async findIdByUrl(target, url) {
      const action = `read ${target.table}`;
      const raw = await supabase.from(target.table).select('id').eq(target.column, url).limit(2);
      const rows = readStripPostgrestArray(raw, action);
      if (rows.length > 1) {
        throw new Error(`${target.table} has more than one row with the URL ${printable(url)}`);
      }
      if (rows.length === 0) {
        return null;
      }
      return readRequiredId(rows[0]!, 'id', action, 0);
    },
    async readUrl(target, id) {
      const action = `read ${target.table}`;
      const raw = await supabase.from(target.table).select(target.column).eq('id', id).limit(1);
      const rows = readStripPostgrestArray(raw, action);
      if (rows.length > 1) {
        throw new Error(`${action}: PostgREST returned ${rows.length} rows for single id ${id}`);
      }
      if (rows.length === 0) {
        return null;
      }
      const row = rows[0]!;
      const hasUrl = hasOwnStrict(row, target.column);
      if (hasUrl === OWN_PROP_THREW || !hasUrl) {
        throw new Error(
          `${action}: PostgREST returned a malformed row at index 0 (missing ${target.column})`
        );
      }
      const url = readOwnPropStrict(row, target.column);
      if (url === null) {
        return null;
      }
      if (typeof url !== 'string') {
        throw new Error(
          `${action}: PostgREST returned a malformed row at index 0 (invalid ${target.column})`
        );
      }
      return url;
    },
    async updateUrl(target, id, oldUrl, newUrl) {
      const action = `update ${target.table} ${id}`;
      const raw = await supabase
        .from(target.table)
        .update({ [target.column]: newUrl })
        .eq('id', id)
        .eq(target.column, oldUrl)
        .select('id');
      const rows = readStripPostgrestArray(raw, action);
      if (rows.length === 0) {
        return false;
      }
      if (rows.length > 1) {
        throw new Error(`${action}: PostgREST updated ${rows.length} rows for single id ${id}`);
      }
      const actualId = readRequiredId(rows[0]!, 'id', action, 0);
      if (actualId !== id) {
        throw new Error(
          `${action}: PostgREST updated unexpected row id ${actualId} (expected ${id})`
        );
      }
      return true;
    },
  };
}

/** The job against the database the environment names. */
export async function stripLocaleUrlPrefix(args: StripArgs): Promise<StripResult> {
  const validArgs = validateStripArgs(args, 'stripLocaleUrlPrefix');
  const writeSnapshot = createStripSnapshotWriter(validArgs.snapshotDir ?? DEFAULT_SNAPSHOT_DIR);
  const store = createSupabaseStripStore(await createRateSupabaseClientFromEnv());
  return runStrip(store, validArgs, {
    writeSnapshot,
    announce: line => process.stdout.write(`${line}\n`),
  });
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
    const args = parseStripArgs(process.argv.slice(2));
    if (args.revert) {
      const snapshot = await loadStripSnapshotFile(args.revert);
      const store = createSupabaseStripStore(await createRateSupabaseClientFromEnv());
      const result = await runRevert(store, snapshot, args, {
        announce: line => process.stdout.write(`${line}\n`),
      });
      if (result.dryRun) {
        process.stdout.write(
          `${formatRevertPlan(result.plan)}\ndry run: nothing written; to restore: --revert ${args.revert} --apply --expect ${result.plan.reverts.length} --plan-hash ${stripRevertPlanHash(result.plan)}\n`
        );
      } else {
        process.stdout.write(`restored: ${result.written} row(s)\n`);
      }
      return;
    }
    const result = await stripLocaleUrlPrefix(args);
    if (result.dryRun) {
      process.stdout.write(`${formatStripPlan(result.plan)}\n`);
      process.stdout.write(
        result.plan.blocked.length > 0
          ? `dry run: nothing written; ${result.plan.blocked.length} row(s) are blocked: fix them before an apply\n`
          : `dry run: nothing written; to apply: --apply --expect ${result.plan.changes.length} --plan-hash ${stripPlanHash(result.plan)}\n`
      );
      const pin = onlyHint(result.plan.changes.map(c => rowKey(c.table, c.id)));
      if (pin !== null) process.stdout.write(`to pin this plan: ${pin}\n`);
    } else {
      process.stdout.write(`applied: ${result.written} row(s) stripped\n`);
    }
  })().catch((err: unknown) => {
    logger.error('strip.fatal', `Strip run failed: ${safeErrorMessage(err)}`);
    process.exit(1);
  });
}
