/**
 * Moves listings to the master their title keys to today (DOS/Rate#3074). When the normalizer
 * learns to key a variant apart (watch connectivity and case size, pack, formula stage), the
 * listings already on the old master keep their `cluster_id` and `item_id`; the re-key job
 * moves whole masters, not single listings. Used for DOS/Rate#3026 (Galaxy Watch8/9) and
 * DOS/Rate#2535 (Apple Watch Series 12, NAN stage 4).
 *
 * Input: old master model keys (`--from a,b`), optionally narrowed to listing ids
 * (`--listing id,id`). For every listing of an old master the job asks today's
 * `ProductNormalizer` for the key of its title and finds the master that holds that key:
 *
 * - stays: the title keys to the old master's own key.
 * - move: a master with the new key exists, is published (`--allow-draft` also takes a draft),
 *   is not archived and has an Item. The listing gets that master's `cluster_id` and `item_id`.
 * - blocked: a `variant_source = 'manual'` listing (never moved), a title with no usable key, a
 *   key no master holds (the job never creates a master), an archived or unpublished target,
 *   a target without an Item.
 *
 * Dry run is the default and writes nothing. `--apply` needs `--expect <n>`, n being the number
 * of listings the plan moves; the job stops before the first write when the plan differs, and
 * when a listing is blocked unless `--only-movable` is passed. The write is guarded by the old
 * master (`cluster_id = old`), so a listing that moved meanwhile is not touched and the run
 * stops. Before the first write the job writes a JSON snapshot (`split-<timestamp>.json` in
 * `--snapshot-dir`, default `purge-backup`) and reads it back; no snapshot, no write.
 * `--revert <snapshot>` prints the reverse plan and writes nothing. After the move the stats of
 * the old and the new master and Item are refreshed. Idempotent: a second apply plans nothing.
 * Never creates or deletes a row and never moves price alerts.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key>[,<key>] [--listing <id>,...]
 *       [--allow-draft]
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key> ... --apply --expect <n>
 *       [--only-movable] [--snapshot-dir <dir>]
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --revert <snapshot.json>
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { RateSupabaseClient } from '../types.js';
import { normalizedKeyOf } from './item-inventory-report.js';
import {
  DEFAULT_SNAPSHOT_DIR,
  MODEL_KEY_PATTERN,
  createRateSupabaseClientFromEnv,
  describeDbError,
} from './rekey-previous-slugs.js';

const logger = createImporterLogger('SplitListingsJob');

export interface SplitArgs {
  readonly from: readonly string[];
  readonly listings?: readonly string[];
  readonly allowDraft: boolean;
  readonly onlyMovable: boolean;
  readonly apply: boolean;
  readonly expect?: number;
  readonly snapshotDir?: string;
  readonly revert?: string;
}

const ID_PATTERN = /^[0-9a-zA-Z_-]{1,64}$/;

function splitList(raw: string, what: string): string[] {
  const parts = raw
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error(`${what} needs at least one value`);
  if (new Set(parts).size !== parts.length) throw new Error(`${what} repeats a value`);
  return parts;
}

export function parseSplitArgs(argv: readonly string[]): SplitArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const valued = new Set(['--from', '--listing', '--expect', '--snapshot-dir', '--revert']);
  const plain = new Set(['--apply', '--allow-draft', '--only-movable']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (plain.has(arg)) {
      if (flags.has(arg)) throw new Error(`${arg} is repeated`);
      flags.add(arg);
    } else if (valued.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (values.has(arg)) throw new Error(`${arg} is repeated`);
      values.set(arg, value);
      i++;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }
  const apply = flags.has('--apply');
  const revert = values.get('--revert');
  if (revert !== undefined) {
    if (apply || values.size > 1 || flags.size > 0) {
      throw new Error('--revert is a dry run on its own: it takes no other flag');
    }
    return { from: [], allowDraft: false, onlyMovable: false, apply: false, revert };
  }
  const fromRaw = values.get('--from');
  if (fromRaw === undefined) throw new Error('--from <model_key>[,<model_key>] is required');
  const from = splitList(fromRaw, '--from');
  for (const key of from) {
    if (!MODEL_KEY_PATTERN.test(key)) throw new Error(`--from has a malformed key ${key}`);
  }
  const listingRaw = values.get('--listing');
  const listings = listingRaw === undefined ? undefined : splitList(listingRaw, '--listing');
  for (const id of listings ?? []) {
    if (!ID_PATTERN.test(id)) throw new Error(`--listing has a malformed id ${id}`);
  }
  const expectRaw = values.get('--expect');
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw.trim()) || !Number.isSafeInteger(Number(expectRaw))) {
      throw new Error(`--expect needs a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = Number(expectRaw);
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect <listings>');
  if (!apply && values.has('--snapshot-dir')) {
    throw new Error('--snapshot-dir only goes with --apply');
  }
  if (!apply && flags.has('--only-movable'))
    throw new Error('--only-movable only goes with --apply');
  const snapshotDir = values.get('--snapshot-dir');
  return {
    from,
    ...(listings ? { listings } : {}),
    allowDraft: flags.has('--allow-draft'),
    onlyMovable: flags.has('--only-movable'),
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Store                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface SplitMaster {
  readonly id: string;
  readonly model_key: string;
  readonly status: string;
  readonly item_id: string | null;
}

export interface SplitListing {
  readonly id: string;
  readonly title: string | null;
  readonly platform: string | null;
  readonly platform_item_id: string | null;
  readonly cluster_id: string | null;
  readonly item_id: string | null;
  readonly variant_source: string | null;
}

export interface SplitStore {
  findMasterByKey(modelKey: string): Promise<SplitMaster | null>;
  listListings(masterId: string): Promise<SplitListing[]>;
  /**
   * Moves the listings that still sit on `fromMasterId` and are not manual; returns how many
   * rows changed (fewer than `ids.length` when a listing moved or changed meanwhile).
   */
  moveListings(
    ids: readonly string[],
    fromMasterId: string,
    toMasterId: string,
    toItemId: string
  ): Promise<number>;
  /** Refreshes the master's market stats and, when it has an Item, the Item's stats. */
  refreshStats(masterId: string, itemId: string | null): Promise<void>;
}

/** The key today's normalizer gives a title; '' when it gives none. Injected for tests. */
export type KeyOfTitle = (title: string) => string;

/* ------------------------------------------------------------------------------------------ */
/* Plan                                                                                       */
/* ------------------------------------------------------------------------------------------ */

export type SplitVerdict = 'move' | 'stays' | 'blocked';

export interface SplitListingPlan {
  readonly listing: SplitListing;
  readonly oldMaster: SplitMaster;
  readonly verdict: SplitVerdict;
  readonly newKey: string;
  readonly newMaster: SplitMaster | null;
  readonly reason?: string;
}

export interface SplitPlan {
  readonly listings: readonly SplitListingPlan[];
  readonly moves: readonly SplitListingPlan[];
  readonly blocked: readonly SplitListingPlan[];
}

function targetProblem(
  master: SplitMaster | null,
  newKey: string,
  allowDraft: boolean
): string | undefined {
  if (!master) return `no master holds the key ${newKey}`;
  if (master.status === 'archived') return `the master ${newKey} is archived`;
  if (master.status !== 'published' && !(allowDraft && master.status === 'draft')) {
    return `the master ${newKey} is ${master.status}, not published`;
  }
  if (!master.item_id) return `the master ${newKey} has no Item`;
  return undefined;
}

export async function planSplit(
  store: SplitStore,
  keyOf: KeyOfTitle,
  args: Pick<SplitArgs, 'from' | 'listings' | 'allowDraft'>
): Promise<SplitPlan> {
  const masters = new Map<string, SplitMaster | null>();
  const master = async (key: string): Promise<SplitMaster | null> => {
    if (!masters.has(key)) masters.set(key, await store.findMasterByKey(key));
    return masters.get(key) ?? null;
  };
  const wanted = args.listings ? new Set(args.listings) : null;
  const seen = new Set<string>();
  const plans: SplitListingPlan[] = [];
  for (const oldKey of args.from) {
    const oldMaster = await master(oldKey);
    if (!oldMaster) throw new Error(`no master holds the old key ${oldKey}`);
    for (const listing of await store.listListings(oldMaster.id)) {
      if (wanted && !wanted.has(listing.id)) continue;
      seen.add(listing.id);
      const base = { listing, oldMaster };
      if (listing.variant_source === 'manual') {
        plans.push({
          ...base,
          verdict: 'blocked',
          newKey: '',
          newMaster: null,
          reason: 'variant_source is manual: never moved',
        });
        continue;
      }
      let newKey = '';
      try {
        newKey = typeof listing.title === 'string' && listing.title ? keyOf(listing.title) : '';
      } catch {
        newKey = '';
      }
      if (!MODEL_KEY_PATTERN.test(newKey)) {
        plans.push({
          ...base,
          verdict: 'blocked',
          newKey: '',
          newMaster: null,
          reason: 'the title gives no usable key',
        });
        continue;
      }
      if (newKey === oldMaster.model_key) {
        plans.push({ ...base, verdict: 'stays', newKey, newMaster: oldMaster });
        continue;
      }
      const target = await master(newKey);
      const problem = targetProblem(target, newKey, args.allowDraft);
      plans.push(
        problem
          ? { ...base, verdict: 'blocked', newKey, newMaster: target, reason: problem }
          : { ...base, verdict: 'move', newKey, newMaster: target }
      );
    }
  }
  for (const id of wanted ?? []) {
    if (!seen.has(id)) throw new Error(`listing ${id} is not on any of the --from masters`);
  }
  return {
    listings: plans,
    moves: plans.filter(p => p.verdict === 'move'),
    blocked: plans.filter(p => p.verdict === 'blocked'),
  };
}

export function formatSplitPlan(plan: SplitPlan): string {
  const lines = [
    `listings: ${plan.listings.length} (move ${plan.moves.length}, stays ${
      plan.listings.filter(p => p.verdict === 'stays').length
    }, blocked ${plan.blocked.length})`,
  ];
  for (const p of plan.listings) {
    const title = (p.listing.title ?? '').slice(0, 90);
    const where = `${p.listing.platform ?? '?'}/${p.listing.platform_item_id ?? '?'}`;
    const target =
      p.verdict === 'move'
        ? `-> ${p.newKey} (${p.newMaster?.id})`
        : p.verdict === 'stays'
          ? 'stays'
          : `BLOCKED: ${p.reason}`;
    lines.push(
      `  ${p.verdict.padEnd(7)} ${p.listing.id} ${where} "${title}" from ${p.oldMaster.model_key} (${p.oldMaster.id}) ${target}`
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Snapshot                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface SplitSnapshotMove {
  readonly listing_id: string;
  readonly from_cluster_id: string;
  readonly from_item_id: string | null;
  readonly from_key: string;
  readonly to_cluster_id: string;
  readonly to_item_id: string;
  readonly to_key: string;
}

export interface SplitSnapshot {
  readonly version: 1;
  readonly createdAt: string;
  readonly moves: readonly SplitSnapshotMove[];
}

export function buildSplitSnapshot(plan: SplitPlan, now: Date = new Date()): SplitSnapshot {
  return {
    version: 1,
    createdAt: now.toISOString(),
    moves: plan.moves.map(p => ({
      listing_id: p.listing.id,
      from_cluster_id: p.oldMaster.id,
      from_item_id: p.listing.item_id,
      from_key: p.oldMaster.model_key,
      to_cluster_id: p.newMaster!.id,
      to_item_id: p.newMaster!.item_id!,
      to_key: p.newKey,
    })),
  };
}

export type SplitSnapshotWriter = (snapshot: SplitSnapshot) => Promise<string>;

export function createSplitSnapshotWriter(dir: string = DEFAULT_SNAPSHOT_DIR): SplitSnapshotWriter {
  return async snapshot => {
    const file = path.resolve(dir, `split-${snapshot.createdAt.replace(/[:.]/g, '-')}.json`);
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text, { flag: 'wx', encoding: 'utf8' });
    const back = await readFile(file, 'utf8');
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

export function parseSplitSnapshot(raw: unknown): SplitSnapshot {
  const fail = (why: string): never => {
    throw new Error(`not a split snapshot: ${why}`);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('not an object');
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1) return fail('version is not 1');
  if (typeof rec.createdAt !== 'string') return fail('createdAt');
  if (!Array.isArray(rec.moves)) return fail('moves');
  const str = (v: unknown, name: string): string =>
    typeof v === 'string' && v ? v : (fail(`${name} is not a string`) as never);
  const moves = rec.moves.map((m, i) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return fail(`move ${i}`);
    const r = m as Record<string, unknown>;
    return {
      listing_id: str(r.listing_id, 'listing_id'),
      from_cluster_id: str(r.from_cluster_id, 'from_cluster_id'),
      from_item_id: r.from_item_id === null ? null : str(r.from_item_id, 'from_item_id'),
      from_key: str(r.from_key, 'from_key'),
      to_cluster_id: str(r.to_cluster_id, 'to_cluster_id'),
      to_item_id: str(r.to_item_id, 'to_item_id'),
      to_key: str(r.to_key, 'to_key'),
    };
  });
  return { version: 1, createdAt: rec.createdAt, moves };
}

/** The reverse of a snapshot as text: which listing goes back to which master. Writes nothing. */
export function formatSplitRevert(snapshot: SplitSnapshot): string {
  const lines = [
    `revert of ${snapshot.createdAt}: ${snapshot.moves.length} listing(s) would go back (nothing written)`,
  ];
  for (const m of snapshot.moves) {
    lines.push(
      `  ${m.listing_id}: ${m.to_key} (${m.to_cluster_id}) -> ${m.from_key} (${m.from_cluster_id}, item ${m.from_item_id ?? 'none'})`
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Run                                                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface SplitResult {
  readonly dryRun: boolean;
  readonly plan: SplitPlan;
  readonly written: number;
  readonly snapshotPath?: string;
}

export interface SplitDeps {
  readonly writeSnapshot?: SplitSnapshotWriter;
  readonly announce?: (line: string) => void;
}

export async function runSplit(
  store: SplitStore,
  keyOf: KeyOfTitle,
  args: SplitArgs,
  deps: SplitDeps = {}
): Promise<SplitResult> {
  const plan = await planSplit(store, keyOf, args);
  if (args.expect !== undefined && args.expect !== plan.moves.length) {
    throw new Error(
      `--expect ${args.expect} does not match the plan (${plan.moves.length} move(s)): nothing written`
    );
  }
  if (args.apply && args.expect === undefined) {
    throw new Error('apply needs expect (the number of listings the plan moves): nothing written');
  }
  if (!args.apply) return { dryRun: true, plan, written: 0 };
  if (plan.blocked.length > 0 && !args.onlyMovable) {
    throw new Error(
      `${plan.blocked.length} listing(s) blocked, nothing written (add --only-movable to move the rest): ${plan.blocked
        .map(b => `${b.listing.id} (${b.reason})`)
        .join('; ')}`
    );
  }
  if (plan.moves.length === 0) return { dryRun: false, plan, written: 0 };
  if (!deps.writeSnapshot) throw new Error('apply needs a snapshot writer: nothing written');
  let snapshotPath: string;
  try {
    snapshotPath = await deps.writeSnapshot(buildSplitSnapshot(plan));
  } catch (err) {
    throw new Error(
      `snapshot could not be written, nothing changed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  logger.info('split.snapshot', `snapshot written: ${snapshotPath}`);
  deps.announce?.(`snapshot: ${snapshotPath}`);
  // One write per (old master, new master) pair, guarded by the old master.
  const groups = new Map<string, SplitListingPlan[]>();
  for (const p of plan.moves) {
    const key = `${p.oldMaster.id}>${p.newMaster!.id}`;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  let written = 0;
  const touched = new Map<string, string | null>();
  for (const group of groups.values()) {
    const first = group[0]!;
    const changed = await store.moveListings(
      group.map(p => p.listing.id),
      first.oldMaster.id,
      first.newMaster!.id,
      first.newMaster!.item_id!
    );
    written += changed;
    touched.set(first.oldMaster.id, first.oldMaster.item_id);
    touched.set(first.newMaster!.id, first.newMaster!.item_id);
    if (changed !== group.length) {
      // Stats of what did move are still refreshed before the run stops.
      for (const [masterId, itemId] of touched) await store.refreshStats(masterId, itemId);
      throw new Error(
        `${first.oldMaster.model_key} -> ${first.newMaster!.model_key} moved ${changed} of ${group.length} listing(s): the rows changed after the plan; re-run to re-plan (snapshot ${snapshotPath})`
      );
    }
    logger.info(
      'split.moved',
      `${first.oldMaster.model_key} -> ${first.newMaster!.model_key}: ${changed}`
    );
  }
  for (const [masterId, itemId] of touched) await store.refreshStats(masterId, itemId);
  return { dryRun: false, plan, written, snapshotPath };
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

export function createSupabaseSplitStore(supabase: RateSupabaseClient): SplitStore {
  return {
    async findMasterByKey(modelKey) {
      const { data, error } = await supabase
        .from('master_products')
        .select('id, model_key, status, item_id')
        .eq('model_key', modelKey)
        .limit(2);
      if (error) throw new Error(`read master_products: ${describeDbError(error)}`);
      const rows = (data ?? []) as unknown as SplitMaster[];
      if (rows.length > 1) throw new Error(`master_products has more than one row for ${modelKey}`);
      return rows[0] ?? null;
    },
    async listListings(masterId) {
      const out: SplitListing[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from('products')
          .select('id, title, platform, platform_item_id, cluster_id, item_id, variant_source')
          .eq('cluster_id', masterId)
          .order('id')
          .range(from, from + 999);
        if (error) throw new Error(`read products: ${describeDbError(error)}`);
        const rows = (data ?? []) as unknown as SplitListing[];
        out.push(...rows);
        if (rows.length < 1000) return out;
      }
    },
    async moveListings(ids, fromMasterId, toMasterId, toItemId) {
      if (ids.length === 0) return 0;
      const { data, error } = await supabase
        .from('products')
        .update({ cluster_id: toMasterId, item_id: toItemId, updated_at: new Date().toISOString() })
        .in('id', [...ids])
        .eq('cluster_id', fromMasterId)
        .or('variant_source.is.null,variant_source.neq.manual')
        .select('id');
      if (error) throw new Error(`move listings: ${describeDbError(error)}`);
      return Array.isArray(data) ? data.length : 0;
    },
    async refreshStats(masterId, itemId) {
      const market = await supabase.rpc('refresh_master_market_stats', { p_master_id: masterId });
      if (market.error) {
        throw new Error(`refresh_master_market_stats: ${describeDbError(market.error)}`);
      }
      if (!itemId) return;
      const item = await supabase.rpc('refresh_item_stats', { p_item_id: itemId });
      if (item.error) throw new Error(`refresh_item_stats: ${describeDbError(item.error)}`);
    },
  };
}

/** The job against the database the environment names, keyed by today's normalizer. */
export async function splitListings(args: SplitArgs): Promise<SplitResult> {
  const store = createSupabaseSplitStore(await createRateSupabaseClientFromEnv());
  const normalizer = new ProductNormalizer();
  return runSplit(store, title => normalizedKeyOf(normalizer, title), args, {
    writeSnapshot: createSplitSnapshotWriter(args.snapshotDir ?? DEFAULT_SNAPSHOT_DIR),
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
    const args = parseSplitArgs(process.argv.slice(2));
    if (args.revert) {
      const snapshot = parseSplitSnapshot(JSON.parse(await readFile(args.revert, 'utf8')));
      process.stdout.write(`${formatSplitRevert(snapshot)}\n`);
      return;
    }
    const result = await splitListings(args);
    process.stdout.write(`${formatSplitPlan(result.plan)}\n`);
    process.stdout.write(
      `${result.dryRun ? 'dry run: nothing written (add --apply --expect <listings> to write)' : `applied: ${result.written} listing(s) moved`}\n`
    );
  })().catch((err: unknown) => {
    logger.error(
      'split.fatal',
      `Split run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
