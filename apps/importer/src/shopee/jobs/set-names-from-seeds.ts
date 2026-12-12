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
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { FLAGSHIP_DEVICES_TO_SEED } from '../flagship-seed-data.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { cleanPlaceDisplayName, stripSellerClaim } from '../display-name-cleanup.js';
import { createImporterLogger } from '../logger.js';
import { onlyHint } from '../only-filter.js';
import { findRenamedKeys } from '../renamed-keys.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('SetNamesFromSeedsJob');
const MAX_KEYS = 20;
const MAX_NAME_LENGTH = 200;
const IN_CHUNK = 50;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CLI_ARG_LENGTH = 65_536;
const DEFAULT_SNAPSHOT_DIR = 'purge-backup';
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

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
  if (revertRaw !== undefined && revertRaw.trim() === '') throw new Error('--revert is empty');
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
  if (snapshotDir !== undefined && snapshotDir.trim() === '')
    throw new Error('--snapshot-dir is empty');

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
    'model_key, name, entity_type',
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

/** Reads the named masters, their Items and the names already taken. Reads only. */
export async function planNames(
  supabase: RateSupabaseClient,
  args: SetNamesArgs,
  seedNames: ReadonlyMap<string, string> = seedNamesByKey()
): Promise<NamePlan> {
  const writes: NameWrite[] = [];
  const skipped: NameSkip[] = [];
  const notes: string[] = [];

  const known: string[] = [];
  for (const key of new Set(args.keys)) {
    if (seedNames.has(key)) known.push(key);
    else
      skipped.push({
        key,
        reason: args.cleanNames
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
const MAX_ID_LENGTH = 100;

/** Reads a snapshot this job wrote. Anything that is not exactly that shape is refused. */
export function parseNameSnapshot(text: string): NameWrite[] {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_SNAPSHOT_CHARS) {
    throw new Error('the snapshot is empty or too large');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('the snapshot is not valid JSON');
  }
  if (!isPlainRecord(parsed) || readOwnString(parsed, 'job') !== 'set-names-from-seeds') {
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
    if (from.length > MAX_NAME_LENGTH || to.length > MAX_NAME_LENGTH) {
      throw new Error(`${where} has a name over ${MAX_NAME_LENGTH} characters`);
    }
    const restore = ownProp(raw, 'restore');
    if (!isPlainRecord(restore) || readOwnString(restore, 'name') !== from) {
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
  return {
    job: 'set-names-from-seeds',
    createdAt: now.toISOString(),
    rows: plan.writes.map(w => ({ ...w, restore: { name: w.from } })),
  };
}

export function snapshotFileName(now: Date): string {
  return `set-names-from-seeds-${now.toISOString().replace(/[:.]/g, '-')}.json`;
}

/**
 * Writes `<dir>/set-names-from-seeds-<timestamp>.json` (never overwrites), then reads it back and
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
  returning: string
): Promise<number> {
  let q: unknown = callClientMethod(callClientMethod(supabase, 'from', table), 'update', values);
  for (const [column, value] of conditions) q = callClientMethod(q, 'eq', column, value);
  q = callClientMethod(q, 'select', returning);
  const { data, errorMessage } = readSupabaseResponse(await awaitQueryResult(q));
  if (errorMessage !== null) throw new Error(errorMessage);
  return denseArrayElements<unknown>(data).length;
}

export async function setNamesFromSeedsWith(
  supabase: RateSupabaseClient,
  args: SetNamesArgs,
  writeSnapshot: SnapshotWriter = createFileSnapshotWriter(args.snapshotDir),
  seedNames: ReadonlyMap<string, string> = seedNamesByKey(),
  readSnapshotFile: (file: string) => Promise<string> = file => readFile(file, 'utf8')
): Promise<SetNamesResult> {
  if (!isPlainRecord(args)) throw new Error('setNamesFromSeedsWith requires a plain args object');
  if (typeof args.apply !== 'boolean') throw new Error('setNamesFromSeedsWith requires args.apply');
  if (typeof writeSnapshot !== 'function')
    throw new Error('setNamesFromSeedsWith requires a snapshot writer');

  let plan: NamePlan;
  if (args.revert !== undefined) {
    let text: string;
    try {
      text = await readSnapshotFile(path.resolve(args.revert));
    } catch (err) {
      throw new Error(
        `Cannot read the snapshot ${args.revert}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    plan = await planRevert(supabase, parseNameSnapshot(text));
  } else {
    plan = await planNames(
      supabase,
      args,
      args.cleanNames ? await cleanedNamesByKey(supabase, args.keys) : seedNames
    );
  }
  if (args.strictKeys === true && args.revert === undefined) {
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
  if (args.revert === undefined) {
    const pin = onlyHint([...new Set(plan.writes.map(w => w.key))]);
    if (pin !== null) logger.info('names.only', `To pin this plan: ${pin}`);
  }
  for (const s of plan.skipped) {
    logger.info('names.skip', `${s.key}: skipped, ${s.reason}`, { key: s.key });
  }
  const matches = args.expect === undefined ? undefined : plan.writes.length === args.expect;
  logger.info(
    'names.summary',
    `Plan [mode=${args.apply ? 'APPLY' : 'DRY-RUN'}${args.revert === undefined ? '' : ', REVERT'}]: ${plan.writes.length} row(s) renamed${args.revert === undefined ? ` for ${args.keys.length} key(s)` : ''}, ${plan.skipped.length} skipped${args.expect === undefined ? '' : `, expected ${args.expect}${matches ? '' : ' (MISMATCH)'}`}`,
    { rows: plan.writes.length, skipped: plan.skipped.length, expect: args.expect }
  );
  if (matches === false) {
    throw new Error(
      `--expect ${String(args.expect)} does not match the plan (${plan.writes.length} row(s)): nothing written`
    );
  }
  if (!args.apply || plan.writes.length === 0) return { plan, written: 0, snapshotPath: null };

  const snapshotPath = await writeSnapshot(buildNameSnapshot(plan));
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
        'id'
      );
    } catch (err) {
      throw new Error(
        `Renaming ${w.table} ${w.key} failed: ${err instanceof Error ? err.message : String(err)} (${before})`
      );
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
  const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
  logger.info('names.target', `Database host: ${host}`);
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
    const args = parseSetNamesArgs(rawArgv.slice(2));
    await setNamesFromSeedsWith(await createRateSupabaseClientFromEnv(process.env), args);
  })().catch((err: unknown) => {
    logger.error(
      'names.fatal',
      `Set names from seeds failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
