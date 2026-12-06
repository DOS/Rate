/**
 * Moves named listings from one master to other existing masters chosen by model key
 * (DOS/Rate#3073), so a master that mixed variants can be split without hand-written SQL.
 * `rekey-previous-slugs.ts` renames or merges whole masters; it has no "move these listings"
 * step. First uses: DOS/Rate#3026 (Galaxy Watch8/9) and DOS/Rate#2535 (Apple Watch Series 12,
 * NAN stage 4).
 *
 * - `--from <old key> --moves <listing id>=<new key>,...`: the listings and where they go.
 * - `--from <old key> --suggest`: reads every listing of the old master, asks today's
 *   `ProductNormalizer` for the key of its title and prints a ready `--moves` argument for the
 *   listings whose key names an existing master. It writes nothing and cannot be applied. The
 *   key comes from the title alone (no platform, category or stored pack), so it is right for
 *   watches and wrong for formula milk: build a formula `--moves` list by hand.
 *
 * Dry run is the default: one line per listing with its id, merchant, price, `variant_source`,
 * the old master (key, slug, status) and the new master (key, slug, status), and the masters and
 * Items whose stats are refreshed afterwards. A listing that does not exist, is not on the
 * `--from` master, is a `manual` listing, or whose target master does not exist, is archived,
 * is not published (`--allow-draft` also takes a draft one), is another category or is an unkeyed placeholder is BLOCKED with the reason; a listing
 * already on its target is skipped.
 *
 * `--apply --expect <n>`: n is the number of listings the plan moves; the job stops before the
 * first write unless it matches and nothing is blocked. Every update repeats the old master as
 * a condition (`cluster_id = old`), so a listing that moved since the read is not overwritten
 * and the run stops; exactly the planned rows must change. Before the first write a JSON
 * snapshot (`split-listings-<timestamp>.json` in `--snapshot-dir`, default `purge-backup`,
 * never overwritten, read back) holds each listing's id, `variant_source`, old and new master
 * and Item. When a write fails midway, what already moved is refreshed and reported. The stats
 * of the old and new masters and Items are refreshed after every apply (also an apply that
 * plans 0 moves, which repairs the stats of an earlier run that stopped midway); a refresh
 * that fails does not stop the others, and the run fails at the end listing them.
 * The snapshot lists the planned moves; a real revert checks `cluster_id = to_cluster_id` per row.
 * `--revert <snapshot>` prints the reverse plan and writes nothing. Idempotent. Never creates,
 * renames, archives or deletes a master or Item, never writes a `products` field other than
 * `cluster_id`, `item_id` and `updated_at`, and never moves price alerts.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key> --suggest
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key> --moves <id>=<key>,<id>=<key>
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key> --moves ... --apply --expect <n>
 *       [--snapshot-dir <dir>]
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --revert <snapshot.json>
 *
 * Unknown, repeated or `--flag=value` arguments fail.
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

const MAX_LISTINGS = 500;
const IN_CHUNK = 100;
const MAX_CLI_ARG_LENGTH = 64 * 1024;
const ID_PATTERN = /^[0-9a-zA-Z_-]{1,64}$/;

export interface SplitMove {
  readonly listingId: string;
  readonly newKey: string;
}

export interface SplitArgs {
  readonly from: string;
  readonly moves?: readonly SplitMove[];
  readonly suggest: boolean;
  readonly allowDraft?: boolean;
  readonly apply: boolean;
  readonly expect?: number;
  readonly snapshotDir?: string;
  readonly revert?: string;
}

function parseMoves(raw: string): SplitMove[] {
  const moves: SplitMove[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const piece = part.trim();
    if (!piece) continue;
    const pieces = piece.split('=');
    if (pieces.length !== 2) {
      throw new Error(
        `--moves entries look like <listing id>=<model key>, got ${JSON.stringify(piece)}`
      );
    }
    const listingId = pieces[0]!.trim();
    const newKey = pieces[1]!.trim();
    if (!ID_PATTERN.test(listingId))
      throw new Error(`--moves has a malformed listing id ${listingId}`);
    if (!MODEL_KEY_PATTERN.test(newKey)) throw new Error(`--moves has a malformed key ${newKey}`);
    if (seen.has(listingId)) throw new Error(`--moves names listing ${listingId} twice`);
    seen.add(listingId);
    moves.push({ listingId, newKey });
  }
  if (moves.length === 0) throw new Error('--moves needs at least one <listing id>=<model key>');
  if (moves.length > MAX_LISTINGS) {
    throw new Error(`--moves names ${moves.length} listings; at most ${MAX_LISTINGS} per run`);
  }
  return moves;
}

export function parseSplitArgs(argv: readonly string[]): SplitArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const valued = new Set(['--from', '--moves', '--expect', '--snapshot-dir', '--revert']);
  const plain = new Set(['--apply', '--suggest', '--allow-draft']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (plain.has(arg)) {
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
  const apply = flags.has('--apply');
  const suggest = flags.has('--suggest');
  const revert = values.get('--revert');
  if (revert !== undefined) {
    if (apply || suggest || values.size > 1) {
      throw new Error('--revert is a dry run on its own: it takes no other flag');
    }
    return { from: '', suggest: false, apply: false, revert };
  }
  const from = values.get('--from');
  if (from === undefined) throw new Error('--from <model_key> is required');
  if (!MODEL_KEY_PATTERN.test(from)) throw new Error(`--from has a malformed key ${from}`);
  const movesRaw = values.get('--moves');
  if ((movesRaw === undefined) === !suggest) {
    throw new Error('give exactly one of --moves <id>=<key>,... or --suggest');
  }
  const expectRaw = values.get('--expect');
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw.trim()) || !Number.isSafeInteger(Number(expectRaw))) {
      throw new Error(`--expect needs a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = Number(expectRaw);
  }
  if (suggest && (apply || expect !== undefined || values.has('--snapshot-dir'))) {
    throw new Error(
      '--suggest only prints a plan: it takes no --apply, --expect or --snapshot-dir'
    );
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect <listings>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  if (!apply && values.has('--snapshot-dir')) {
    throw new Error('--snapshot-dir only goes with --apply');
  }
  const snapshotDir = values.get('--snapshot-dir');
  return {
    from,
    ...(movesRaw !== undefined ? { moves: parseMoves(movesRaw) } : {}),
    suggest,
    ...(flags.has('--allow-draft') ? { allowDraft: true } : {}),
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
  readonly slug: string;
  readonly status: string;
  readonly item_id: string | null;
  readonly category_id: string | null;
}

export interface SplitListing {
  readonly id: string;
  readonly title: string | null;
  readonly platform: string | null;
  readonly merchant_id: string | null;
  readonly category_id: string | null;
  readonly price_current: number | string | null;
  readonly cluster_id: string | null;
  readonly item_id: string | null;
  readonly variant_source: string | null;
}

export interface SplitStore {
  findMasterByKey(modelKey: string): Promise<SplitMaster | null>;
  /** The listings with these ids that exist (an id that does not exist is absent). */
  listListingsByIds(ids: readonly string[]): Promise<SplitListing[]>;
  /** At most `limit + 1` listings of the master, so a caller can tell there are more. */
  listListings(masterId: string, limit: number): Promise<SplitListing[]>;
  merchantNames(ids: readonly string[]): Promise<Map<string, string>>;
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

export type SplitVerdict = 'move' | 'skipped' | 'blocked';

export interface SplitListingPlan {
  readonly listingId: string;
  readonly listing: SplitListing | null;
  readonly merchant: string | null;
  readonly oldMaster: SplitMaster;
  readonly verdict: SplitVerdict;
  readonly newKey: string;
  readonly newMaster: SplitMaster | null;
  readonly reason?: string;
}

export interface SplitPlan {
  readonly from: SplitMaster;
  readonly listings: readonly SplitListingPlan[];
  readonly moves: readonly SplitListingPlan[];
  readonly skipped: readonly SplitListingPlan[];
  readonly blocked: readonly SplitListingPlan[];
  /** Masters (with their Item) whose stats are refreshed after an apply. */
  readonly refresh: ReadonlyMap<string, SplitMaster>;
}

function targetProblem(
  listing: SplitListing,
  from: SplitMaster,
  target: SplitMaster | null,
  key: string,
  allowDraft: boolean
) {
  if (!target) return `no master holds the key ${key}`;
  if (target.status === 'archived') return `the master ${key} is archived`;
  if (target.status !== 'published' && !(allowDraft && target.status === 'draft')) {
    return `the master ${key} is ${target.status}, not published (--allow-draft takes a draft one)`;
  }
  if (key.includes(':unkeyed:')) return `the master ${key} is an unkeyed placeholder`;
  const category = listing.category_id ?? from.category_id;
  if (category && target.category_id && category !== target.category_id) {
    return `the master ${key} is in another category`;
  }
  if (!target.item_id) return `the master ${key} has no Item`;
  return undefined;
}

export async function planSplit(
  store: SplitStore,
  keyOf: KeyOfTitle,
  args: Pick<SplitArgs, 'from' | 'moves' | 'suggest'> & { readonly allowDraft?: boolean }
): Promise<SplitPlan> {
  const from = await store.findMasterByKey(args.from);
  if (!from) throw new Error(`no master holds the old key ${args.from}`);
  const masters = new Map<string, SplitMaster | null>([[from.model_key, from]]);
  const master = async (key: string): Promise<SplitMaster | null> => {
    if (!masters.has(key)) masters.set(key, await store.findMasterByKey(key));
    return masters.get(key) ?? null;
  };

  // The listings to look at, and where each is meant to go ('' = not decided yet).
  const intents: Array<{ listingId: string; listing: SplitListing | null; newKey: string }> = [];
  if (args.moves) {
    const rows = new Map<string, SplitListing>();
    for (const row of await store.listListingsByIds(args.moves.map(m => m.listingId))) {
      rows.set(row.id, row);
    }
    for (const move of args.moves) {
      intents.push({
        listingId: move.listingId,
        listing: rows.get(move.listingId) ?? null,
        newKey: move.newKey,
      });
    }
  } else {
    const rows = await store.listListings(from.id, MAX_LISTINGS);
    if (rows.length > MAX_LISTINGS) {
      throw new Error(`more than ${MAX_LISTINGS} listings on ${from.model_key}: narrow it by hand`);
    }
    for (const row of rows) {
      let newKey = '';
      try {
        newKey = row.title ? keyOf(row.title) : '';
      } catch {
        newKey = '';
      }
      intents.push({ listingId: row.id, listing: row, newKey });
    }
  }

  const names = await store.merchantNames([
    ...new Set(intents.flatMap(i => (i.listing?.merchant_id ? [i.listing.merchant_id] : []))),
  ]);
  const plans: SplitListingPlan[] = [];
  for (const { listingId, listing, newKey } of intents) {
    const base = {
      listingId,
      listing,
      merchant: listing?.merchant_id ? (names.get(listing.merchant_id) ?? null) : null,
      oldMaster: from,
    };
    const blockedWith = (
      reason: string,
      newMaster: SplitMaster | null = null
    ): SplitListingPlan => ({
      ...base,
      verdict: 'blocked',
      newKey,
      newMaster,
      reason,
    });
    if (!listing) {
      plans.push(blockedWith('the listing does not exist'));
      continue;
    }
    if (!MODEL_KEY_PATTERN.test(newKey)) {
      plans.push(blockedWith('the title gives no usable key'));
      continue;
    }
    const target = await master(newKey);
    if (target && listing.cluster_id === target.id) {
      plans.push({
        ...base,
        verdict: 'skipped',
        newKey,
        newMaster: target,
        reason: 'already on the target',
      });
      continue;
    }
    if (listing.cluster_id !== from.id) {
      plans.push(
        blockedWith(
          `not on the --from master (it is on ${listing.cluster_id ?? 'no master'})`,
          target
        )
      );
      continue;
    }
    const problem = targetProblem(listing, from, target, newKey, args.allowDraft === true);
    if (problem) {
      plans.push(blockedWith(problem, target));
      continue;
    }
    if (listing.variant_source === 'manual') {
      plans.push(blockedWith('variant_source is manual: never moved', target));
      continue;
    }
    plans.push({ ...base, verdict: 'move', newKey, newMaster: target });
  }
  const refresh = new Map<string, SplitMaster>([[from.id, from]]);
  for (const p of plans) {
    if (p.newMaster && (p.verdict === 'move' || p.verdict === 'skipped')) {
      refresh.set(p.newMaster.id, p.newMaster);
    }
  }
  return {
    from,
    listings: plans,
    moves: plans.filter(p => p.verdict === 'move'),
    skipped: plans.filter(p => p.verdict === 'skipped'),
    blocked: plans.filter(p => p.verdict === 'blocked'),
    refresh,
  };
}

/** A scraped string as one printable line: no control or format characters (RTL overrides). */
function printable(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

function describeMaster(m: SplitMaster | null, key: string): string {
  return m ? `${m.model_key} [${m.slug}, ${m.status}]` : key || '-';
}

export function formatSplitPlan(plan: SplitPlan): string {
  const lines = [
    `from ${describeMaster(plan.from, '')}: ${plan.listings.length} listing(s) (move ${plan.moves.length}, skipped ${plan.skipped.length}, blocked ${plan.blocked.length})`,
  ];
  for (const p of plan.listings) {
    const l = p.listing;
    const what = l
      ? `${printable(p.merchant ?? l.merchant_id ?? '?')} ${l.price_current ?? '?'} VND ${l.variant_source ?? 'no source'} "${printable(l.title ?? '').slice(0, 70)}"`
      : '(no such listing)';
    const end =
      p.verdict === 'move'
        ? `-> ${describeMaster(p.newMaster, p.newKey)}`
        : `${p.verdict.toUpperCase()}: ${p.reason}`;
    lines.push(`  ${p.verdict.padEnd(7)} ${p.listingId} ${what} ${end}`);
  }
  const masters = [...plan.refresh.values()];
  lines.push(
    `stats refreshed after an apply: masters ${masters.map(m => m.model_key).join(', ')}; Items ${
      [...new Set(masters.flatMap(m => (m.item_id ? [m.item_id] : [])))].join(', ') || 'none'
    }`
  );
  return lines.join('\n');
}

/** The `--moves` argument for the listings a title key places on an existing master. */
export function formatSuggestedMoves(plan: SplitPlan): string {
  return plan.moves.map(p => `${p.listingId}=${p.newKey}`).join(',');
}

/* ------------------------------------------------------------------------------------------ */
/* Snapshot                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface SplitSnapshotMove {
  readonly listing_id: string;
  readonly variant_source: string | null;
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
      listing_id: p.listingId,
      variant_source: p.listing!.variant_source,
      from_cluster_id: p.oldMaster.id,
      from_item_id: p.listing!.item_id,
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
    const file = path.resolve(
      dir,
      `split-listings-${snapshot.createdAt.replace(/[:.]/g, '-')}.json`
    );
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
  const orNull = (v: unknown, name: string): string | null => (v === null ? null : str(v, name));
  const moves = rec.moves.map((m, i) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return fail(`move ${i}`);
    const r = m as Record<string, unknown>;
    return {
      listing_id: str(r.listing_id, 'listing_id'),
      variant_source: orNull(r.variant_source, 'variant_source'),
      from_cluster_id: str(r.from_cluster_id, 'from_cluster_id'),
      from_item_id: orNull(r.from_item_id, 'from_item_id'),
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
    `revert of ${snapshot.createdAt}: ${snapshot.moves.length} listing(s) would go back (nothing written); refresh the stats of every master and Item named here afterwards`,
  ];
  for (const m of snapshot.moves) {
    lines.push(
      `  ${m.listing_id}: ${m.to_key} (${m.to_cluster_id}) -> ${m.from_key} (${m.from_cluster_id}, item ${m.from_item_id ?? 'none'}, variant_source ${m.variant_source ?? 'null'})`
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
  /** Told the plan and the snapshot path before the first write. */
  readonly announce?: (line: string) => void;
}

export async function runSplit(
  store: SplitStore,
  keyOf: KeyOfTitle,
  args: SplitArgs,
  deps: SplitDeps = {}
): Promise<SplitResult> {
  const plan = await planSplit(store, keyOf, args);
  if (args.suggest || !args.apply) {
    if (args.expect !== undefined && args.expect !== plan.moves.length) {
      throw new Error(
        `--expect ${args.expect} does not match the plan (${plan.moves.length} move(s)): nothing written`
      );
    }
    return { dryRun: true, plan, written: 0 };
  }
  if (args.expect === undefined) {
    throw new Error('apply needs expect (the number of listings the plan moves): nothing written');
  }
  deps.announce?.(formatSplitPlan(plan));
  if (args.expect !== plan.moves.length) {
    throw new Error(
      `--expect ${args.expect} does not match the plan (${plan.moves.length} move(s)): nothing written`
    );
  }
  if (plan.blocked.length > 0) {
    throw new Error(
      `${plan.blocked.length} listing(s) blocked, nothing written: ${plan.blocked
        .map(b => `${b.listingId} (${b.reason})`)
        .join('; ')}`
    );
  }
  let snapshotPath: string | undefined;
  if (plan.moves.length > 0) {
    if (!deps.writeSnapshot) throw new Error('apply needs a snapshot writer: nothing written');
    try {
      snapshotPath = await deps.writeSnapshot(buildSplitSnapshot(plan));
    } catch (err) {
      throw new Error(
        `snapshot could not be written, nothing changed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    logger.info('split.snapshot', `snapshot written: ${snapshotPath}`);
    deps.announce?.(`snapshot: ${snapshotPath}`);
  }
  // One write per target master, guarded by the old master.
  const groups = new Map<string, SplitListingPlan[]>();
  for (const p of plan.moves) {
    groups.set(p.newMaster!.id, [...(groups.get(p.newMaster!.id) ?? []), p]);
  }
  let written = 0;
  let failure: Error | undefined;
  for (const group of groups.values()) {
    const target = group[0]!.newMaster!;
    try {
      const changed = await store.moveListings(
        group.map(p => p.listingId),
        plan.from.id,
        target.id,
        target.item_id!
      );
      written += changed;
      if (changed !== group.length) {
        failure = new Error(
          `${plan.from.model_key} -> ${target.model_key} moved ${changed} of ${group.length} listing(s): the rows changed after the plan; re-run to re-plan`
        );
        break;
      }
      logger.info('split.moved', `${plan.from.model_key} -> ${target.model_key}: ${changed}`);
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
      break;
    }
  }
  // Every touched master and Item is refreshed, also after a failure and also when nothing
  // moved (a re-run after a run that stopped midway repairs the stats this way).
  const refreshFailures: string[] = [];
  for (const m of plan.refresh.values()) {
    try {
      await store.refreshStats(m.id, m.item_id);
    } catch (err) {
      refreshFailures.push(`${m.model_key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const problems = [
    ...(failure
      ? [`${failure.message} (moved so far: ${written}; snapshot ${snapshotPath ?? 'none'})`]
      : []),
    ...(refreshFailures.length > 0
      ? [`stats refresh failed for ${refreshFailures.join('; ')}`]
      : []),
  ];
  if (problems.length > 0) throw new Error(problems.join(' | '));
  return { dryRun: false, plan, written, ...(snapshotPath ? { snapshotPath } : {}) };
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

const MASTER_COLUMNS = 'id, model_key, slug, status, item_id, category_id';
const LISTING_COLUMNS =
  'id, title, platform, merchant_id, category_id, price_current, cluster_id, item_id, variant_source';

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function createSupabaseSplitStore(supabase: RateSupabaseClient): SplitStore {
  return {
    async findMasterByKey(modelKey) {
      const { data, error } = await supabase
        .from('master_products')
        .select(MASTER_COLUMNS)
        .eq('model_key', modelKey)
        .limit(2);
      if (error) throw new Error(`read master_products: ${describeDbError(error)}`);
      const rows = (data ?? []) as unknown as SplitMaster[];
      if (rows.length > 1) throw new Error(`master_products has more than one row for ${modelKey}`);
      return rows[0] ?? null;
    },
    async listListingsByIds(ids) {
      const out: SplitListing[] = [];
      for (const part of chunks(ids, IN_CHUNK)) {
        const { data, error } = await supabase
          .from('products')
          .select(LISTING_COLUMNS)
          .in('id', part);
        if (error) throw new Error(`read products: ${describeDbError(error)}`);
        out.push(...((data ?? []) as unknown as SplitListing[]));
      }
      return out;
    },
    async listListings(masterId, limit) {
      const { data, error } = await supabase
        .from('products')
        .select(LISTING_COLUMNS)
        .eq('cluster_id', masterId)
        .order('id')
        .limit(limit + 1);
      if (error) throw new Error(`read products: ${describeDbError(error)}`);
      return (data ?? []) as unknown as SplitListing[];
    },
    async merchantNames(ids) {
      const out = new Map<string, string>();
      for (const part of chunks(ids, IN_CHUNK)) {
        const { data, error } = await supabase.from('merchants').select('id, name').in('id', part);
        if (error) throw new Error(`read merchants: ${describeDbError(error)}`);
        for (const row of (data ?? []) as unknown as Array<{ id: string; name: string }>) {
          out.set(row.id, row.name);
        }
      }
      return out;
    },
    async moveListings(ids, fromMasterId, toMasterId, toItemId) {
      let changed = 0;
      for (const part of chunks(ids, IN_CHUNK)) {
        const { data, error } = await supabase
          .from('products')
          .update({
            cluster_id: toMasterId,
            item_id: toItemId,
            updated_at: new Date().toISOString(),
          })
          .in('id', part)
          .eq('cluster_id', fromMasterId)
          .or('variant_source.is.null,variant_source.neq.manual')
          .select('id, cluster_id');
        if (error) {
          throw new Error(
            `move listings: ${describeDbError(error)}${changed > 0 ? ` (after ${changed} listing(s) of this group moved)` : ''}`
          );
        }
        // A row a trigger sent elsewhere (cluster_id not the target) does not count as moved.
        const landed = Array.isArray(data)
          ? (data as Array<{ cluster_id?: unknown }>).filter(r => r.cluster_id === toMasterId)
              .length
          : 0;
        changed += landed;
        // A short chunk means a listing changed after the plan: stop, the caller reports it.
        if (landed !== part.length) return changed;
      }
      return changed;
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
    if (result.dryRun) {
      process.stdout.write(`${formatSplitPlan(result.plan)}\n`);
      if (args.suggest) {
        process.stdout.write(
          result.plan.moves.length > 0
            ? `--moves ${formatSuggestedMoves(result.plan)}\n`
            : 'no listing can move to an existing master\n'
        );
      } else {
        process.stdout.write(
          result.plan.blocked.length > 0
            ? `dry run: nothing written; ${result.plan.blocked.length} listing(s) are blocked: fix them before an apply\n`
            : `dry run: nothing written; to apply: --apply --expect ${result.plan.moves.length}\n`
        );
      }
    } else {
      process.stdout.write(`applied: ${result.written} listing(s) moved\n`);
    }
  })().catch((err: unknown) => {
    logger.error(
      'split.fatal',
      `Split run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
