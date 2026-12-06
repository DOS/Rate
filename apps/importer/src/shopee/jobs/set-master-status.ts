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

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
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

function denseArrayElements<T = unknown>(value: unknown, maxItems = MAX_DENSE_ARRAY_ITEMS): T[] {
  if (!Array.isArray(value)) return [];
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const limit = Number.isInteger(rawLength) && rawLength > 0 ? Math.min(rawLength, maxItems) : 0;
  const out: T[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) out.push(value[i] as T);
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
    Array.isArray(obj) ||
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

async function awaitQueryResult(value: unknown): Promise<unknown> {
  if (value instanceof Promise) return await value;
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) return value;
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null || rawError === false) return null;
  if (rawError === OWN_PROP_THREW) return 'unknown error';
  const clean = (s: string): string =>
    s
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500) || 'unknown error';
  if (typeof rawError === 'string') return clean(rawError);
  if (typeof rawError !== 'object' || Array.isArray(rawError)) return 'unknown error';
  const msg = ownProp(rawError, 'message');
  return typeof msg === 'string' ? clean(msg) : 'unknown error';
}

function readSupabaseResponse(raw: unknown): { data: unknown; errorMessage: string | null } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { data: null, errorMessage: null };
  }
  const errorMessage = readSupabaseErrorMessage(readOwnPropStrict(raw, 'error'));
  const data = ownProp(raw, 'data');
  return { data: data === undefined ? null : data, errorMessage };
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
  if (!Array.isArray(argv)) throw new Error('CLI arguments must be an array.');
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
    const raw = await awaitQueryResult(q3);
    const { data, errorMessage } = readSupabaseResponse(raw);
    if (errorMessage !== null) throw new Error(`Failed to read ${label}: ${errorMessage}`);
    for (const row of denseArrayElements<unknown>(data)) {
      if (isPlainRecord(row)) out.push(row);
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
  const { data, errorMessage } = readSupabaseResponse(await awaitQueryResult(q));
  if (errorMessage !== null) throw new Error(errorMessage);
  return denseArrayElements<unknown>(data).length;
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
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Object.prototype.hasOwnProperty.call(process.argv, 1)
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
    const rawArgv =
      typeof process !== 'undefined' && Array.isArray(process.argv) ? process.argv : [];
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
