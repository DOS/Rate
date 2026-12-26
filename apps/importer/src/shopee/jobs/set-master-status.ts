/**
 * Sets the status (and, for a place, the province) of named masters, behind guards (DOS/Rate#3027,
 * the reviewed step of DOS/Rate#2973 part B).
 *
 * Given `--slugs` and `--status draft|archived`, the job takes each master out of publication:
 * `master_products.status` and, with `--province <code>`, the
 * `place_details.province_code` of the same place. It writes nothing else and deletes nothing.
 * A master without an Item is skipped (the same trigger would create one). The master's Item is not written by the job: the database trigger `trg_master_products_sync_item`
 * derives `items.status` from every master that shares the Item, so an Item that another published
 * master still backs stays published. The dry run shows how many other published masters share
 * each Item, and the apply logs the Item status it finds after each master write.
 *
 * - Dry run is the default: one line per slug with the current master and Item status, the current
 *   province and the new values. A slug that does not exist, is not in the expected status
 *   (`--expect-status`, default `published`), or (with `--province`) has no `place_details` row is
 *   listed as skipped with the reason and never written.
 * - `--apply --expect <n>`: n is the number of masters the plan changes; the job stops before any
 *   write unless it matches. Every update repeats the expected-status condition, so a row that
 *   changed since the read stops the run instead of being overwritten.
 * - Before the first write the job writes a JSON snapshot (`<dir>/set-master-status-<timestamp>.json`,
 *   default dir `purge-backup`, `--snapshot-dir` overrides) with the current values and the values to
 *   restore, reads it back and compares it; when it cannot be written and verified nothing is changed.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/set-master-status.ts --slugs a,b --status draft [--province hcm]
 *   pnpm exec tsx src/shopee/jobs/set-master-status.ts --slugs a,b --status draft [--province hcm] --apply --expect <n>
 *       [--snapshot-dir <dir>]
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('SetMasterStatusJob');
const MAX_SLUGS = 100;
const IN_CHUNK = 50;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CLI_ARG_LENGTH = 4096;
const DEFAULT_SNAPSHOT_DIR = 'purge-backup';
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const objectHasOwn = Object.hasOwn;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,199}$/;
const STATUS_PATTERN = /^[a-z_]{3,20}$/;
const PROVINCE_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;
const TARGET_STATUSES = ['draft', 'archived'] as const;
export type TargetStatus = (typeof TARGET_STATUSES)[number];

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
    return !objectHasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value);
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

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string' || /\p{Cc}/u.test(value)) return null;
  return value;
}

function readEnvString(env: unknown, key: string): string {
  if (typeof env !== 'object' || env === null) return '';
  const value = ownProp(env, key);
  return typeof value === 'string' ? value : '';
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
      if (objectHasOwn(cur, methodName)) {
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

type SupabaseArrayResponse =
  | { readonly rows: Record<string, unknown>[]; readonly errorMessage: null }
  | { readonly rows: null; readonly errorMessage: string };

function readSupabaseResponse(raw: unknown): SupabaseArrayResponse {
  if (!isPlainEnvelope(raw)) {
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

  if (!safeIsArray(rawData)) {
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
  if (rawLength > MAX_DENSE_ARRAY_ITEMS) {
    return {
      rows: null,
      errorMessage: `PostgREST returned array data exceeding maximum length (${MAX_DENSE_ARRAY_ITEMS})`,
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

/* -------------------------------------------------------------------------- */
/* Arguments                                                                   */
/* -------------------------------------------------------------------------- */

export interface SetStatusArgs {
  readonly slugs: readonly string[];
  readonly status: TargetStatus;
  readonly province?: string;
  /** The status every named master must have now; any other is skipped. */
  readonly expectStatus: string;
  readonly apply: boolean;
  readonly expect?: number;
  readonly snapshotDir?: string;
}

export function parseSetStatusArgs(argv: readonly string[]): SetStatusArgs {
  if (!safeIsArray(argv)) throw new Error('CLI arguments must be an array.');
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > 64) {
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

  let apply = false;
  let slugsRaw: string | undefined;
  let statusRaw: string | undefined;
  let provinceRaw: string | undefined;
  let expectStatusRaw: string | undefined;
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
    } else if (arg === '--slugs') {
      if (slugsRaw !== undefined) throw new Error('--slugs is repeated');
      slugsRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--status') {
      if (statusRaw !== undefined) throw new Error('--status is repeated');
      statusRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--province') {
      if (provinceRaw !== undefined) throw new Error('--province is repeated');
      provinceRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--expect-status') {
      if (expectStatusRaw !== undefined) throw new Error('--expect-status is repeated');
      expectStatusRaw = takeValue(arg, i);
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

  if (slugsRaw === undefined) throw new Error('--slugs is required');
  const slugs = slugsRaw.split(',').map(s => s.trim());
  if (slugs.length === 0 || slugs.length > MAX_SLUGS) {
    throw new Error(`--slugs takes 1 to ${MAX_SLUGS} slugs`);
  }
  for (const slug of slugs) {
    if (!SLUG_PATTERN.test(slug))
      throw new Error(`--slugs has an invalid slug ${JSON.stringify(slug)}`);
  }
  if (new Set(slugs).size !== slugs.length) throw new Error('--slugs has a repeated slug');

  if (statusRaw === undefined) throw new Error('--status is required');
  if (!(TARGET_STATUSES as readonly string[]).includes(statusRaw)) {
    throw new Error(
      `--status must be one of ${TARGET_STATUSES.join(', ')}, got ${JSON.stringify(statusRaw)}`
    );
  }
  const status = statusRaw as TargetStatus;

  const expectStatus = expectStatusRaw ?? 'published';
  if (!STATUS_PATTERN.test(expectStatus)) {
    throw new Error(`--expect-status is not a status: ${JSON.stringify(expectStatus)}`);
  }
  if (expectStatus === status)
    throw new Error('--expect-status equals --status: nothing to change');

  if (provinceRaw !== undefined && !PROVINCE_PATTERN.test(provinceRaw)) {
    throw new Error(`--province is not a province code: ${JSON.stringify(provinceRaw)}`);
  }
  if (provinceRaw === 'vn') {
    throw new Error('--province vn is the unresolved placeholder, not a province to set');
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
  if (snapshotDir !== undefined && snapshotDir.trim() === '')
    throw new Error('--snapshot-dir is empty');

  return {
    slugs,
    status,
    ...(provinceRaw !== undefined ? { province: provinceRaw } : {}),
    expectStatus,
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Plan                                                                        */
/* -------------------------------------------------------------------------- */

export interface StatusPlanRow {
  readonly slug: string;
  readonly masterId: string;
  readonly itemId: string | null;
  readonly masterStatus: string;
  /** The Item's status; null when the master has no Item row. */
  readonly itemStatus: string | null;
  /** Other masters (not in this plan) that share the Item and are published; they keep it published. */
  readonly itemOtherPublished: number;
  /** Current `place_details.province_code`; null when the master has no place_details row. */
  readonly provinceCode: string | null;
  readonly newStatus: TargetStatus;
  /** The province to write; null when none is requested or it is already that value. */
  readonly newProvince: string | null;
}

export interface StatusSkip {
  readonly slug: string;
  readonly reason: string;
}

export interface StatusPlan {
  readonly rows: StatusPlanRow[];
  readonly skipped: StatusSkip[];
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
    const q1 = callClientMethod(supabase, 'from', table);
    const q2 = callClientMethod(q1, 'select', select);
    const q3 = callClientMethod(q2, 'in', column, chunk);
    const { raw } = await awaitQueryResult(q3);
    const { rows, errorMessage } = readSupabaseResponse(raw);
    if (errorMessage !== null) throw new Error(`Failed to read ${label}: ${errorMessage}`);
    for (const row of rows) {
      out.push(row);
    }
  }
  return out;
}

/** Reads the named masters, their Items and (with a province) their place rows. Reads only. */
export async function planStatusChanges(
  supabase: RateSupabaseClient,
  args: SetStatusArgs
): Promise<StatusPlan> {
  // A typo would be written to every place in the run: only a code some place already uses is
  // accepted, and the plan lists the current province of each place next to it.
  if (args.province !== undefined) {
    const known = await readChunked(
      supabase,
      'place_details (province check)',
      'place_details',
      'master_id, province_code',
      'province_code',
      [args.province]
    );
    if (known.length === 0) {
      throw new Error(
        `--province ${args.province} is not used by any place_details row: check the code (nothing written)`
      );
    }
  }

  const masters = await readChunked(
    supabase,
    'master_products',
    'master_products',
    'id, slug, status, item_id',
    'slug',
    args.slugs
  );
  const bySlug = new Map<string, Record<string, unknown>[]>();
  for (const m of masters) {
    const slug = readOwnString(m, 'slug');
    if (slug === null) continue;
    const list = bySlug.get(slug) ?? [];
    list.push(m);
    bySlug.set(slug, list);
  }

  const itemIds = [
    ...new Set(
      masters
        .map(m => readOwnString(m, 'item_id'))
        .filter((id): id is string => id !== null && id !== '')
    ),
  ];
  const itemStatus = new Map<string, string>();
  if (itemIds.length > 0) {
    for (const it of await readChunked(supabase, 'items', 'items', 'id, status', 'id', itemIds)) {
      const id = readOwnString(it, 'id');
      const status = readOwnString(it, 'status');
      if (id !== null && status !== null) itemStatus.set(id, status);
    }
  }

  // Published masters per Item: the Item follows all of them (DB trigger).
  const publishedByItem = new Map<string, string[]>();
  if (itemIds.length > 0) {
    for (const sib of await readChunked(
      supabase,
      'master_products (items shared)',
      'master_products',
      'id, item_id, status',
      'item_id',
      itemIds
    )) {
      const id = readOwnString(sib, 'id');
      const itemId = readOwnString(sib, 'item_id');
      if (id === null || itemId === null) continue;
      if (readOwnString(sib, 'status') === 'published') {
        publishedByItem.set(itemId, [...(publishedByItem.get(itemId) ?? []), id]);
      }
    }
  }

  const province = new Map<string, string>();
  const masterIds = masters
    .map(m => readOwnString(m, 'id'))
    .filter((id): id is string => id !== null && id !== '');
  if (masterIds.length > 0) {
    for (const d of await readChunked(
      supabase,
      'place_details',
      'place_details',
      'master_id, province_code',
      'master_id',
      masterIds
    )) {
      const id = readOwnString(d, 'master_id');
      const code = readOwnString(d, 'province_code');
      if (id !== null && code !== null) province.set(id, code);
    }
  }

  const rows: StatusPlanRow[] = [];
  const skipped: StatusSkip[] = [];
  for (const slug of args.slugs) {
    const found = bySlug.get(slug) ?? [];
    if (found.length === 0) {
      skipped.push({ slug, reason: 'no master with this slug' });
      continue;
    }
    if (found.length > 1) {
      skipped.push({ slug, reason: `${found.length} masters share this slug` });
      continue;
    }
    const m = found[0]!;
    const masterId = readOwnString(m, 'id');
    const masterStatus = readOwnString(m, 'status');
    if (masterId === null || masterId === '' || masterStatus === null) {
      skipped.push({ slug, reason: 'the master row is unreadable' });
      continue;
    }
    if (masterStatus !== args.expectStatus) {
      skipped.push({
        slug,
        reason: `status is ${masterStatus}, expected ${args.expectStatus}`,
      });
      continue;
    }
    const rawItemId = readOwnString(m, 'item_id');
    if (rawItemId === null || rawItemId === '') {
      // The status trigger would insert a new Item for a master without one.
      skipped.push({
        slug,
        reason: 'no Item (item_id is null): the status trigger would create one',
      });
      continue;
    }
    const provinceCode = province.get(masterId) ?? null;
    let newProvince: string | null = null;
    if (args.province !== undefined) {
      if (provinceCode === null) {
        skipped.push({ slug, reason: 'no place_details row, so no province to set' });
        continue;
      }
      newProvince = provinceCode === args.province ? null : args.province;
    }
    const itemId = readOwnString(m, 'item_id');
    rows.push({
      slug,
      masterId,
      itemId: itemId !== null && itemId !== '' ? itemId : null,
      masterStatus,
      itemStatus: itemId !== null && itemId !== '' ? (itemStatus.get(itemId) ?? null) : null,
      itemOtherPublished: 0,
      provinceCode,
      newStatus: args.status,
      newProvince,
    });
  }
  // Published masters on the same Item that this run does not change keep the Item published.
  const changing = new Set(rows.map(r => r.masterId));
  return {
    rows: rows.map(r => ({
      ...r,
      itemOtherPublished:
        r.itemId === null
          ? 0
          : (publishedByItem.get(r.itemId) ?? []).filter(id => !changing.has(id)).length,
    })),
    skipped,
  };
}

/* -------------------------------------------------------------------------- */
/* Snapshot                                                                    */
/* -------------------------------------------------------------------------- */

export interface StatusSnapshotRow {
  readonly slug: string;
  readonly masterId: string;
  readonly itemId: string | null;
  readonly masterStatus: string;
  readonly itemStatus: string | null;
  readonly provinceCode: string | null;
  /** What a rollback writes back: the master status and province before this run. The Item is
   *  not written by the job (the DB trigger moves it), so it has no restore value. */
  readonly restore: {
    readonly masterStatus: string;
    readonly provinceCode: string | null;
  };
}

export interface StatusSnapshot {
  readonly job: 'set-master-status';
  readonly createdAt: string;
  readonly newStatus: TargetStatus;
  readonly newProvince: string | null;
  readonly expectStatus: string;
  readonly rows: readonly StatusSnapshotRow[];
}

export type SnapshotWriter = (snapshot: StatusSnapshot) => Promise<string>;

export function buildStatusSnapshot(
  plan: StatusPlan,
  args: SetStatusArgs,
  now: Date = new Date()
): StatusSnapshot {
  return {
    job: 'set-master-status',
    createdAt: now.toISOString(),
    newStatus: args.status,
    newProvince: args.province ?? null,
    expectStatus: args.expectStatus,
    rows: plan.rows.map(r => ({
      slug: r.slug,
      masterId: r.masterId,
      itemId: r.itemId,
      masterStatus: r.masterStatus,
      itemStatus: r.itemStatus,
      provinceCode: r.provinceCode,
      restore: {
        masterStatus: r.masterStatus,
        provinceCode: r.provinceCode,
      },
    })),
  };
}

export function snapshotFileName(now: Date): string {
  return `set-master-status-${now.toISOString().replace(/[:.]/g, '-')}.json`;
}

/**
 * Writes `<dir>/set-master-status-<timestamp>.json` (never overwrites), then reads it back and
 * compares: a snapshot that is not on disk and intact is the same as no snapshot.
 */
export function createFileSnapshotWriter(dir: string = DEFAULT_SNAPSHOT_DIR): SnapshotWriter {
  return async snapshot => {
    const file = path.resolve(dir, snapshotFileName(new Date(snapshot.createdAt)));
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text, { flag: 'wx', encoding: 'utf8' });
    const back = await readFile(file, 'utf8');
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

/* -------------------------------------------------------------------------- */
/* Run                                                                         */
/* -------------------------------------------------------------------------- */

export interface SetStatusResult {
  readonly plan: StatusPlan;
  readonly written: number;
  readonly snapshotPath: string | null;
}

async function updateRows(
  supabase: unknown,
  table: string,
  values: Record<string, unknown>,
  conditions: ReadonlyArray<readonly [string, string]>,
  returning: string
): Promise<number> {
  let q: unknown = callClientMethod(callClientMethod(supabase, 'from', table), 'update', values);
  for (const [column, value] of conditions) q = callClientMethod(q, 'eq', column, value);
  q = callClientMethod(q, 'select', returning);
  const { raw } = await awaitQueryResult(q);
  const { rows, errorMessage } = readSupabaseResponse(raw);
  if (errorMessage !== null) throw new Error(errorMessage);
  return rows.length;
}

export async function setMasterStatusWith(
  supabase: RateSupabaseClient,
  args: SetStatusArgs,
  writeSnapshot: SnapshotWriter = createFileSnapshotWriter(args.snapshotDir)
): Promise<SetStatusResult> {
  if (!isPlainRecord(args)) throw new Error('setMasterStatusWith requires a plain args object');
  if (typeof args.apply !== 'boolean') throw new Error('setMasterStatusWith requires args.apply');
  if (typeof writeSnapshot !== 'function')
    throw new Error('setMasterStatusWith requires a snapshot writer');

  const plan = await planStatusChanges(supabase, args);
  for (const r of plan.rows) {
    const province = `, province ${r.provinceCode ?? 'none'}${
      args.province === undefined ? '' : ` -> ${r.newProvince ?? 'unchanged'}`
    }`;
    const shared =
      r.itemOtherPublished > 0
        ? `, ${r.itemOtherPublished} other published master(s) share the Item, so it stays published`
        : '';
    logger.info(
      'status.plan',
      `${r.slug}: master ${r.masterStatus} -> ${r.newStatus}, item ${r.itemStatus ?? 'none'} follows via trigger${shared}${province}`,
      { masterId: r.masterId }
    );
  }
  for (const s of plan.skipped) {
    logger.error('status.skip', `${s.slug}: skipped, ${s.reason}`, { slug: s.slug });
  }
  const matches = args.expect === undefined ? undefined : plan.rows.length === args.expect;
  logger.info(
    'status.summary',
    `Plan [mode=${args.apply ? 'APPLY' : 'DRY-RUN'}]: ${plan.rows.length} of ${args.slugs.length} master(s) change to ${args.status}, ${plan.skipped.length} skipped${args.expect === undefined ? '' : `, expected ${args.expect}${matches ? '' : ' (MISMATCH)'}`}`,
    { rows: plan.rows.length, skipped: plan.skipped.length, expect: args.expect }
  );
  if (matches === false) {
    throw new Error(
      `--expect ${String(args.expect)} does not match the plan (${plan.rows.length} master(s)): nothing written`
    );
  }
  if (!args.apply || plan.rows.length === 0) return { plan, written: 0, snapshotPath: null };

  const snapshotPath = await writeSnapshot(buildStatusSnapshot(plan, args));
  logger.info('status.snapshot', `Snapshot written: ${snapshotPath}`);

  let written = 0;
  for (const r of plan.rows) {
    const before = `${written} written before it`;
    let masterRows: number;
    try {
      masterRows = await updateRows(
        supabase,
        'master_products',
        { status: r.newStatus },
        [
          ['id', r.masterId],
          ['status', args.expectStatus],
        ],
        'id'
      );
    } catch (err) {
      throw new Error(
        `Updating master ${r.slug} failed: ${err instanceof Error ? err.message : String(err)} (${before})`
      );
    }
    if (masterRows !== 1) {
      throw new Error(
        `Master ${r.slug} changed since the read (${masterRows} row(s) updated, expected 1): stopped (${before})`
      );
    }
    // The Item is not written here: the database trigger derives it from every master that
    // shares it. Read it back so the log says what it became (never fails the run).
    if (r.itemId !== null) {
      try {
        const [item] = await readChunked(supabase, 'items', 'items', 'id, status', 'id', [
          r.itemId,
        ]);
        logger.info(
          'status.item',
          `${r.slug}: item is now ${readOwnString(item, 'status') ?? 'unreadable'}`,
          { itemId: r.itemId }
        );
      } catch (err) {
        logger.warn(
          'status.item',
          `${r.slug}: item status could not be read back: ${err instanceof Error ? err.message : String(err)}`,
          { itemId: r.itemId }
        );
      }
    }
    if (r.newProvince !== null && r.provinceCode !== null) {
      let placeRows: number;
      try {
        placeRows = await updateRows(
          supabase,
          'place_details',
          { province_code: r.newProvince },
          [
            ['master_id', r.masterId],
            ['province_code', r.provinceCode],
          ],
          'master_id'
        );
      } catch (err) {
        throw new Error(
          `Updating province of ${r.slug} failed: ${err instanceof Error ? err.message : String(err)} (master written, ${before})`
        );
      }
      if (placeRows !== 1) {
        throw new Error(
          `Province of ${r.slug} changed since the read (${placeRows} row(s) updated, expected 1): stopped (master written, ${before})`
        );
      }
    }
    written += 1;
    logger.info('status.written', `${r.slug}: now ${r.newStatus}`, { masterId: r.masterId });
  }
  return { plan, written, snapshotPath };
}

async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<RateSupabaseClient> {
  const rawUrl =
    readEnvString(env, 'SUPABASE_URL') || readEnvString(env, 'NEXT_PUBLIC_SUPABASE_URL');
  const key = (
    readEnvString(env, 'SUPABASE_SECRET_KEY') || readEnvString(env, 'SUPABASE_KEY')
  ).trim();
  if (!rawUrl.trim() || !key || /\p{Cc}/u.test(key)) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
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
    const args = parseSetStatusArgs(rawArgv.slice(2));
    await setMasterStatusWith(await createRateSupabaseClientFromEnv(process.env), args);
  })().catch((err: unknown) => {
    logger.error(
      'status.fatal',
      `Set master status failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
