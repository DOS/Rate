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
 * `--revert <snapshot>` prints the reverse plan and writes nothing. Idempotent. Without
 * `--create-targets` it never creates, renames, archives or deletes a master or Item; it never
 * writes a `products` field other than `cluster_id`, `item_id` and `updated_at`, and never moves
 * price alerts.
 *
 * `--create-targets` (DOS/Rate#3660, `--moves` only): a target key that no master holds is
 * created as a DRAFT master instead of blocking its listings. The dry run prints every master it
 * would create (key, slug, name, category, the Item it joins or creates); a title that does not
 * normalize to that very key cannot name it, so such a key stays BLOCKED (a mistyped key never
 * creates a master). The master is what the crawler would seed from that title: the same brand,
 * model, name, slug and specs, with the source master's category. Its Item is found or created by
 * the `trg_master_products_sync_item` trigger from the first two key parts; an archived Item, an
 * Item with no category or another category or entity type, a published Item with no published
 * master (the trigger would draft it), a slug another master holds (or two created masters share),
 * another brand, and a key that is already held block. After a run that stopped midway, a re-run
 * finds the created drafts: add `--allow-draft` to move onto them. Existing masters and Items are never renamed, archived or deleted. The snapshot
 * (written first, with the planned master ids) lists `created_masters`, so a revert deletes the
 * created drafts (and the Items they created, when no other master uses them) and moves the
 * listings back. Publishing a created master stays with the publish-on-content flow.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key> --suggest
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key> --moves <id>=<key>,<id>=<key>
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key> --moves ... --apply --expect <n>
 *       [--expect-creates <n>] [--snapshot-dir <dir>] [--create-targets]
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --revert <snapshot.json>
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { RateSupabaseClient } from '../types.js';
import { normalizedCandidateOf, normalizedKeyOf } from './item-inventory-report.js';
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
  readonly createTargets?: boolean;
  readonly apply: boolean;
  readonly expect?: number;
  readonly expectCreates?: number;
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
  const valued = new Set([
    '--from',
    '--moves',
    '--expect',
    '--expect-creates',
    '--snapshot-dir',
    '--revert',
  ]);
  const plain = new Set(['--apply', '--suggest', '--allow-draft', '--create-targets']);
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
    if (apply || suggest || values.size > 1 || flags.has('--create-targets')) {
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
  const expectCreatesRaw = values.get('--expect-creates');
  let expectCreates: number | undefined;
  if (expectCreatesRaw !== undefined) {
    if (!/^\d+$/.test(expectCreatesRaw) || !Number.isSafeInteger(Number(expectCreatesRaw))) {
      throw new Error(
        `--expect-creates needs a whole number, got ${JSON.stringify(expectCreatesRaw)}`
      );
    }
    expectCreates = Number(expectCreatesRaw);
  }
  if (
    suggest &&
    (apply || expect !== undefined || expectCreates !== undefined || values.has('--snapshot-dir'))
  ) {
    throw new Error(
      '--suggest only prints a plan: it takes no --apply, --expect, --expect-creates or --snapshot-dir'
    );
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect <listings>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  if (!apply && expectCreates !== undefined) {
    throw new Error('--expect-creates only goes with --apply');
  }
  if (!apply && values.has('--snapshot-dir')) {
    throw new Error('--snapshot-dir only goes with --apply');
  }
  if (flags.has('--create-targets') && (suggest || movesRaw === undefined)) {
    throw new Error('--create-targets goes with --moves (not --suggest or --revert)');
  }
  const snapshotDir = values.get('--snapshot-dir');
  return {
    from,
    ...(movesRaw !== undefined ? { moves: parseMoves(movesRaw) } : {}),
    suggest,
    ...(flags.has('--allow-draft') ? { allowDraft: true } : {}),
    ...(flags.has('--create-targets') ? { createTargets: true } : {}),
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(expectCreates !== undefined ? { expectCreates } : {}),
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
  readonly entity_type?: string | null;
}

export interface SplitItem {
  readonly id: string;
  readonly item_key: string;
  readonly slug: string;
  readonly name: string;
  readonly status: string;
  readonly category_id: string | null;
  readonly entity_type?: string | null;
}

/** The master the crawler would seed from a title: what a created target is named from. */
export interface SplitSeed {
  readonly model_key: string;
  readonly brand: string;
  readonly model: string;
  readonly variant_name: string | null;
  readonly name: string;
  readonly slug: string;
  readonly ram_gb: number | null;
  readonly storage_gb: number | null;
  readonly screen_size_inch: number | null;
  readonly battery_mah: number | null;
  readonly has_5g: boolean | null;
  readonly specifications: Record<string, unknown>;
  readonly key_specs: Record<string, unknown>;
}

/** A draft master to insert (its Item is found or created by the database trigger). */
export interface NewMasterRow {
  readonly id: string;
  readonly category_id: string | null;
  readonly category_slug: string | null;
  readonly entity_type: string;
  readonly seed: SplitSeed;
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
  /** The slug of a category ('' when unknown), for the normalizer. */
  categorySlug(categoryId: string): Promise<string | null>;
  findItemByKey(itemKey: string): Promise<SplitItem | null>;
  /** Whether the Item has a published master (the trigger drafts an Item that has none). */
  itemHasPublishedMaster(itemId: string): Promise<boolean>;
  findMasterBySlug(slug: string): Promise<SplitMaster | null>;
  /**
   * Inserts the draft master (never an upsert: a master that appeared since the plan fails the
   * insert) and returns it with the Item the trigger gave it.
   */
  createMaster(row: NewMasterRow): Promise<SplitMaster>;
}

/** The key today's normalizer gives a title; '' when it gives none. Injected for tests. */
export type KeyOfTitle = (title: string) => string;

/** The master today's normalizer would seed from a title in a category (null: none). */
export type SeedOfTitle = (title: string, categorySlug: string | null) => SplitSeed | null;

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

/** A draft master `--create-targets` would insert; `master` carries its planned id. */
export interface PlannedMaster {
  readonly master: SplitMaster;
  readonly seed: SplitSeed;
  readonly categorySlug: string | null;
  readonly itemKey: string;
  /** The Item it joins; null = the trigger creates it. */
  readonly item: SplitItem | null;
}

export interface SplitPlan {
  readonly from: SplitMaster;
  /** The draft masters the moves need, in the order of the moves. */
  readonly creates: readonly PlannedMaster[];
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
  allowDraft: boolean,
  planned = false
) {
  if (!target) return `no master holds the key ${key} (--create-targets would create it)`;
  if (target.status === 'archived') return `the master ${key} is archived`;
  if (target.status !== 'published' && !(allowDraft && target.status === 'draft')) {
    return `the master ${key} is ${target.status}, not published (--allow-draft takes a draft one)`;
  }
  if (key.includes(':unkeyed:')) return `the master ${key} is an unkeyed placeholder`;
  const category = listing.category_id ?? from.category_id;
  if (category && target.category_id && category !== target.category_id) {
    return `the master ${key} is in another category`;
  }
  if (!target.item_id && !planned) return `the master ${key} has no Item`;
  return undefined;
}

export interface SplitPlanDeps {
  /** Names a created master from a title; without it `--create-targets` blocks every create. */
  readonly seedOf?: SeedOfTitle;
  /** The id of a created master, chosen before the write so the snapshot can name it. */
  readonly newId?: () => string;
}

export async function planSplit(
  store: SplitStore,
  keyOf: KeyOfTitle,
  args: Pick<SplitArgs, 'from' | 'moves' | 'suggest'> & {
    readonly allowDraft?: boolean;
    readonly createTargets?: boolean;
  },
  deps: SplitPlanDeps = {}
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

  // `--create-targets`: the draft master a missing key would get, or why it cannot.
  const created = new Map<string, PlannedMaster | string>();
  let sourceCategorySlug: string | null | undefined;
  const planCreate = async (key: string): Promise<PlannedMaster | string> => {
    const known = created.get(key);
    if (known !== undefined) return known;
    const result = await (async (): Promise<PlannedMaster | string> => {
      if (!deps.seedOf) return 'this run cannot name a new master (no normalizer)';
      if (key.includes(':unkeyed:')) return `the key ${key} is an unkeyed placeholder`;
      const brand = key.split(':')[0];
      if (brand !== from.model_key.split(':')[0]) {
        return `the new master ${key} has another brand than ${from.model_key}`;
      }
      if (sourceCategorySlug === undefined) {
        sourceCategorySlug = from.category_id ? await store.categorySlug(from.category_id) : null;
      }
      let seed: SplitSeed | null = null;
      for (const i of intents) {
        if (i.newKey !== key || !i.listing?.title) continue;
        try {
          const candidate = deps.seedOf(i.listing.title, sourceCategorySlug);
          if (candidate && candidate.model_key === key) {
            seed = candidate;
            break;
          }
        } catch {
          // a title the normalizer cannot read does not name a master
        }
      }
      if (!seed) {
        return `no listing title normalizes to ${key}, so a new master cannot be named from it`;
      }
      const slugHolder = await store.findMasterBySlug(seed.slug);
      if (slugHolder) return `the slug ${seed.slug} is held by ${slugHolder.model_key}`;
      const itemKey = key.split(':').slice(0, 2).join(':');
      const item = await store.findItemByKey(itemKey);
      if (item?.status === 'archived') return `the Item ${itemKey} is archived`;
      if (item) {
        // The trigger rewrites an Item a new draft master joins when its category is empty, its
        // entity type differs, or it has no published master: none of that is allowed.
        if (!item.category_id) return `the Item ${itemKey} has no category`;
        if (from.category_id && item.category_id !== from.category_id) {
          return `the Item ${itemKey} is in another category`;
        }
        if ((item.entity_type ?? 'product') !== (from.entity_type ?? 'product')) {
          return `the Item ${itemKey} has another entity type than ${from.model_key}`;
        }
        if (item.status === 'published' && !(await store.itemHasPublishedMaster(item.id))) {
          return `the Item ${itemKey} is published without a published master: joining it would draft it`;
        }
      }
      for (const other of created.values()) {
        if (typeof other !== 'string' && other.seed.slug === seed.slug) {
          return `the slug ${seed.slug} is also planned for ${other.master.model_key}`;
        }
      }
      const master: SplitMaster = {
        id: (deps.newId ?? randomUUID)(),
        model_key: key,
        slug: seed.slug,
        status: 'draft',
        item_id: item?.id ?? null,
        category_id: from.category_id,
        entity_type: from.entity_type ?? 'product',
      };
      return { master, seed, categorySlug: sourceCategorySlug ?? null, itemKey, item };
    })();
    created.set(key, result);
    return result;
  };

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
    let target = await master(newKey);
    let planned: PlannedMaster | undefined;
    if (!target && args.createTargets) {
      const made = await planCreate(newKey);
      if (typeof made === 'string') {
        plans.push(blockedWith(made));
        continue;
      }
      planned = made;
      target = made.master;
    }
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
    const problem = targetProblem(
      listing,
      from,
      target,
      newKey,
      args.allowDraft === true || planned !== undefined,
      planned !== undefined
    );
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
  const creates = [...created.values()].filter(
    (c): c is PlannedMaster =>
      typeof c !== 'string' && plans.some(p => p.verdict === 'move' && p.newMaster === c.master)
  );
  const refresh = new Map<string, SplitMaster>([[from.id, from]]);
  for (const p of plans) {
    if (p.newMaster && (p.verdict === 'move' || p.verdict === 'skipped')) {
      refresh.set(p.newMaster.id, p.newMaster);
    }
  }
  return {
    from,
    creates,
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

function describePlanned(c: PlannedMaster): string {
  return `${c.master.model_key} slug ${c.seed.slug} name "${printable(c.seed.name)}" category ${
    c.categorySlug ?? c.master.category_id ?? '-'
  } status draft; Item ${c.itemKey} ${
    c.item ? `existing [${c.item.slug}, ${c.item.status}]` : 'NEW (created with the master)'
  }`;
}

export function formatSplitPlan(plan: SplitPlan): string {
  const lines = [
    `from ${describeMaster(plan.from, '')}: ${plan.listings.length} listing(s) (move ${plan.moves.length}, skipped ${plan.skipped.length}, blocked ${plan.blocked.length}${
      plan.creates.length > 0 ? `, new draft master(s) ${plan.creates.length}` : ''
    })`,
  ];
  if (plan.creates.length > 0) {
    lines.push(`creates ${plan.creates.length} draft master(s), none of these keys exists yet:`);
    for (const c of plan.creates) lines.push(`  create  ${describePlanned(c)}`);
  }
  const plannedIds = new Set(plan.creates.map(c => c.master.id));
  for (const p of plan.listings) {
    const l = p.listing;
    const what = l
      ? `${printable(p.merchant ?? l.merchant_id ?? '?')} ${l.price_current ?? '?'} VND ${l.variant_source ?? 'no source'} "${printable(l.title ?? '').slice(0, 70)}"`
      : '(no such listing)';
    const end =
      p.verdict === 'move'
        ? `-> ${p.newMaster && plannedIds.has(p.newMaster.id) ? 'NEW ' : ''}${describeMaster(p.newMaster, p.newKey)}`
        : `${p.verdict.toUpperCase()}: ${p.reason}`;
    lines.push(`  ${p.verdict.padEnd(7)} ${p.listingId} ${what} ${end}`);
  }
  const masters = [...plan.refresh.values()];
  lines.push(
    `stats refreshed after an apply: masters ${masters.map(m => m.model_key).join(', ')}; Items ${
      [
        ...new Set([
          ...masters.flatMap(m => (m.item_id ? [m.item_id] : [])),
          ...plan.creates.flatMap(c => (c.item ? [] : [`${c.itemKey} (new)`])),
        ]),
      ].join(', ') || 'none'
    }`
  );
  lines.push(`expect_creates=${plan.creates.length}`);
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
  /** Null for a move to a created master whose Item the trigger creates. */
  readonly to_item_id: string | null;
  readonly to_key: string;
}

/** A draft master the run creates; its id is chosen before the write. */
export interface SplitSnapshotCreated {
  readonly id: string;
  readonly model_key: string;
  readonly slug: string;
  readonly name: string;
  readonly item_key: string;
  /** The Item it joins, null when the trigger creates it (then `item_existed` is false). */
  readonly item_id: string | null;
  readonly item_existed: boolean;
}

export interface SplitSnapshot {
  readonly version: 1;
  readonly createdAt: string;
  readonly moves: readonly SplitSnapshotMove[];
  readonly created_masters?: readonly SplitSnapshotCreated[];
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
      to_item_id: p.newMaster!.item_id,
      to_key: p.newKey,
    })),
    ...(plan.creates.length > 0
      ? {
          created_masters: plan.creates.map(c => ({
            id: c.master.id,
            model_key: c.master.model_key,
            slug: c.seed.slug,
            name: c.seed.name,
            item_key: c.itemKey,
            item_id: c.item?.id ?? null,
            item_existed: c.item !== null,
          })),
        }
      : {}),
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
      to_item_id: orNull(r.to_item_id, 'to_item_id'),
      to_key: str(r.to_key, 'to_key'),
    };
  });
  let created: SplitSnapshotCreated[] | undefined;
  if (rec.created_masters !== undefined) {
    if (!Array.isArray(rec.created_masters)) return fail('created_masters');
    created = rec.created_masters.map((c, i) => {
      if (!c || typeof c !== 'object' || Array.isArray(c)) return fail(`created master ${i}`);
      const r = c as Record<string, unknown>;
      if (typeof r.item_existed !== 'boolean') return fail('item_existed is not a boolean');
      return {
        id: str(r.id, 'created id'),
        model_key: str(r.model_key, 'created model_key'),
        slug: str(r.slug, 'created slug'),
        name: str(r.name, 'created name'),
        item_key: str(r.item_key, 'created item_key'),
        item_id: orNull(r.item_id, 'created item_id'),
        item_existed: r.item_existed,
      };
    });
  }
  return {
    version: 1,
    createdAt: rec.createdAt,
    moves,
    ...(created && created.length > 0 ? { created_masters: created } : {}),
  };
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
  for (const c of snapshot.created_masters ?? []) {
    lines.push(
      `  created by this run: draft master ${c.model_key} (${c.id}, slug ${c.slug}): after the listings above are back, delete it only if it holds no listing; ${
        c.item_existed
          ? `its Item ${c.item_key} existed before: keep it`
          : `its Item ${c.item_key} was created with it: delete the Item only if no other master uses it`
      }`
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
  /** The draft masters created (with the Item the trigger gave each). */
  readonly createdMasters?: readonly SplitMaster[];
}

export interface SplitDeps extends SplitPlanDeps {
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
  if (args.expectCreates !== undefined) {
    if (
      typeof args.expectCreates !== 'number' ||
      Object.is(args.expectCreates, -0) ||
      !Number.isSafeInteger(args.expectCreates) ||
      args.expectCreates < 0
    ) {
      throw new Error(
        `--expect-creates needs a whole number, got ${JSON.stringify(args.expectCreates)}: nothing written`
      );
    }
  }
  const plan = await planSplit(store, keyOf, args, deps);
  if (args.suggest || !args.apply) {
    if (args.expect !== undefined && args.expect !== plan.moves.length) {
      throw new Error(
        `--expect ${args.expect} does not match the plan (${plan.moves.length} move(s)): nothing written`
      );
    }
    if (args.expectCreates !== undefined && args.expectCreates !== plan.creates.length) {
      throw new Error(
        `--expect-creates ${args.expectCreates} does not match the plan (${plan.creates.length} create(s)): nothing written`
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
  if (args.expectCreates !== undefined && args.expectCreates !== plan.creates.length) {
    throw new Error(
      `--expect-creates ${args.expectCreates} does not match the plan (${plan.creates.length} create(s)): nothing written`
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
  // The draft masters first (their Items come from the trigger), then the moves.
  let written = 0;
  let failure: Error | undefined;
  const createdMasters: SplitMaster[] = [];
  const actual = new Map<string, SplitMaster>();
  for (const c of plan.creates) {
    try {
      const row = await store.createMaster({
        id: c.master.id,
        category_id: c.master.category_id,
        category_slug: c.categorySlug,
        entity_type: c.master.entity_type ?? 'product',
        seed: c.seed,
      });
      if (row.id !== c.master.id || row.model_key !== c.master.model_key || !row.item_id) {
        throw new Error(
          `the created master ${c.master.model_key} came back as ${row.model_key} (${row.id}, item ${row.item_id ?? 'none'})`
        );
      }
      actual.set(c.master.id, row);
      createdMasters.push(row);
      logger.info('split.created', `created draft master ${row.model_key} (${row.id})`);
    } catch (err) {
      failure = new Error(
        `create master ${c.master.model_key}: ${err instanceof Error ? err.message : String(err)} (created so far: ${createdMasters.map(m => m.model_key).join(', ') || 'none'}; no listing moved)`
      );
      break;
    }
  }
  // One write per target master, guarded by the old master.
  const groups = new Map<string, SplitListingPlan[]>();
  if (!failure) {
    for (const p of plan.moves) {
      groups.set(p.newMaster!.id, [...(groups.get(p.newMaster!.id) ?? []), p]);
    }
  }
  for (const group of groups.values()) {
    const target = actual.get(group[0]!.newMaster!.id) ?? group[0]!.newMaster!;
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
  const toRefresh = new Map<string, SplitMaster>(
    [...plan.refresh.values()].map(m => [m.id, actual.get(m.id) ?? m] as const)
  );
  for (const [id, m] of toRefresh) {
    if (!actual.has(id) && plan.creates.some(c => c.master.id === id)) continue; // never created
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
  return {
    dryRun: false,
    plan,
    written,
    ...(snapshotPath ? { snapshotPath } : {}),
    ...(createdMasters.length > 0 ? { createdMasters } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

const MASTER_COLUMNS = 'id, model_key, slug, status, item_id, category_id, entity_type';
const LISTING_COLUMNS =
  'id, title, platform, merchant_id, category_id, price_current, cluster_id, item_id, variant_source';

const OWN_PROP_THREW = Symbol('split-own-prop-threw');

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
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

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return Object.prototype.hasOwnProperty.call(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function readOwnPropStrict(record: object, key: string): unknown {
  try {
    return Object.prototype.hasOwnProperty.call(record, key)
      ? (record as Record<string, unknown>)[key]
      : undefined;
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
    if (readOwnPropStrict(record, keys[i]!) === OWN_PROP_THREW) {
      return true;
    }
  }
  return false;
}

function formatSplitDbError(rawError: unknown): string {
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

type SplitPostgrestStatusResult =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validateSplitPostgrestStatus(
  envelope: Record<string, unknown>,
  allowNoContent: boolean
): SplitPostgrestStatusResult {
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
  if (status < 200 || status >= 300 || status === 205 || (status === 204 && !allowNoContent)) {
    return { ok: false, problem: `PostgREST returned HTTP status ${status}` };
  }
  return { ok: true, status };
}

function validateSplitPostgrestEnvelope(
  raw: unknown,
  action: string,
  options: { readonly allowNoContent: boolean }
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
    throw new Error(`${action}: ${formatSplitDbError(rawError)}`);
  }
  const statusResult = validateSplitPostgrestStatus(raw, options.allowNoContent);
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
  if (statusResult.status === 204 && data !== null && data !== undefined) {
    throw new Error(`${action}: PostgREST returned HTTP status 204 with unexpected data`);
  }
  if (!options.allowNoContent && (!hasData || data === undefined)) {
    throw new Error(`${action}: PostgREST returned a response without data`);
  }
  return { data: data ?? null, status: statusResult.status };
}

/**
 * Validates a PostgREST array-returning envelope (DOS/Rate#5191): fails closed on non-plain
 * envelopes, throwing getters, truthy/non-null errors, non-2xx/204/205/0/non-integer statuses,
 * non-array `data`, and malformed or throwing row elements.
 */
function readSplitPostgrestArrayResponse(raw: unknown, action: string): Record<string, unknown>[] {
  const { data } = validateSplitPostgrestEnvelope(raw, action, { allowNoContent: false });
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
    if (hasThrowingOwnProp(row)) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    rows.push(row);
  }
  return rows;
}

/**
 * Validates a void PostgREST RPC envelope (DOS/Rate#5191): allows 200/204 (and omitted status on
 * unit-test mocks) while failing closed on non-plain envelopes, throwing getters, errors, and
 * 0/1xx/205/3xx/4xx/5xx/malformed statuses.
 */
function assertSplitPostgrestRpcResponse(raw: unknown, action: string): void {
  validateSplitPostgrestEnvelope(raw, action, { allowNoContent: true });
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function createSupabaseSplitStore(supabase: RateSupabaseClient): SplitStore {
  return {
    async findMasterByKey(modelKey) {
      const raw = await supabase
        .from('master_products')
        .select(MASTER_COLUMNS)
        .eq('model_key', modelKey)
        .limit(2);
      const rows = readSplitPostgrestArrayResponse(
        raw,
        'read master_products'
      ) as unknown as SplitMaster[];
      if (rows.length > 1) throw new Error(`master_products has more than one row for ${modelKey}`);
      return rows[0] ?? null;
    },
    async listListingsByIds(ids) {
      const out: SplitListing[] = [];
      for (const part of chunks(ids, IN_CHUNK)) {
        const raw = await supabase.from('products').select(LISTING_COLUMNS).in('id', part);
        const rows = readSplitPostgrestArrayResponse(
          raw,
          'read products'
        ) as unknown as SplitListing[];
        out.push(...rows);
      }
      return out;
    },
    async listListings(masterId, limit) {
      const raw = await supabase
        .from('products')
        .select(LISTING_COLUMNS)
        .eq('cluster_id', masterId)
        .order('id')
        .limit(limit + 1);
      return readSplitPostgrestArrayResponse(raw, 'read products') as unknown as SplitListing[];
    },
    async merchantNames(ids) {
      const out = new Map<string, string>();
      for (const part of chunks(ids, IN_CHUNK)) {
        const raw = await supabase.from('merchants').select('id, name').in('id', part);
        const rows = readSplitPostgrestArrayResponse(raw, 'read merchants');
        for (const row of rows) {
          const id = readOwnPropStrict(row, 'id');
          const name = readOwnPropStrict(row, 'name');
          if (typeof id === 'string' && typeof name === 'string') {
            out.set(id, name);
          }
        }
      }
      return out;
    },
    async moveListings(ids, fromMasterId, toMasterId, toItemId) {
      let changed = 0;
      for (const part of chunks(ids, IN_CHUNK)) {
        const raw = await supabase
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
        let rows: Record<string, unknown>[];
        try {
          rows = readSplitPostgrestArrayResponse(raw, 'move listings');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(
            `${msg}${changed > 0 ? ` (after ${changed} listing(s) of this group moved)` : ''}`
          );
        }
        // A row a trigger sent elsewhere (cluster_id not the target) does not count as moved.
        const landed = rows.filter(r => readOwnPropStrict(r, 'cluster_id') === toMasterId).length;
        changed += landed;
        // A short chunk means a listing changed after the plan: stop, the caller reports it.
        if (landed !== part.length) return changed;
      }
      return changed;
    },
    async categorySlug(categoryId) {
      const raw = await supabase.from('categories').select('slug').eq('id', categoryId).limit(1);
      const rows = readSplitPostgrestArrayResponse(raw, 'read categories');
      const row = rows[0];
      if (!row) return null;
      const slug = readOwnPropStrict(row, 'slug');
      return typeof slug === 'string' ? slug : null;
    },
    async findItemByKey(itemKey) {
      const raw = await supabase
        .from('items')
        .select('id, item_key, slug, name, status, category_id, entity_type')
        .eq('item_key', itemKey)
        .limit(2);
      const rows = readSplitPostgrestArrayResponse(raw, 'read items') as unknown as SplitItem[];
      if (rows.length > 1) throw new Error(`items has more than one row for ${itemKey}`);
      return rows[0] ?? null;
    },
    async itemHasPublishedMaster(itemId) {
      const raw = await supabase
        .from('master_products')
        .select('id')
        .eq('item_id', itemId)
        .eq('status', 'published')
        .limit(1);
      const rows = readSplitPostgrestArrayResponse(raw, 'read master_products');
      return rows.length > 0;
    },
    async findMasterBySlug(slug) {
      const raw = await supabase
        .from('master_products')
        .select(MASTER_COLUMNS)
        .eq('slug', slug)
        .limit(2);
      const rows = readSplitPostgrestArrayResponse(
        raw,
        'read master_products'
      ) as unknown as SplitMaster[];
      return rows[0] ?? null;
    },
    async createMaster(row) {
      const { seed } = row;
      // The same row the crawler seeds (only the spec fields the category has), as a draft with
      // no description or images: publishing stays with the publish-on-content flow.
      const insert = applyCategorySpecTemplate(
        row.category_slug,
        {
          id: row.id,
          category_id: row.category_id,
          brand: seed.brand,
          model: seed.model,
          variant_name: seed.variant_name,
          model_key: seed.model_key,
          name: seed.name,
          slug: seed.slug,
          description: '',
          ram_gb: seed.ram_gb,
          storage_gb: seed.storage_gb,
          screen_size_inch: seed.screen_size_inch,
          battery_mah: seed.battery_mah,
          has_5g: seed.has_5g,
          specifications: seed.specifications,
          key_specs: seed.key_specs,
          entity_type: row.entity_type,
          images: [] as string[],
          thumbnail: null,
          colors: [] as string[],
          status: 'draft',
        },
        { forStorage: true }
      );
      const raw = await supabase.from('master_products').insert(insert).select(MASTER_COLUMNS);
      const rows = readSplitPostgrestArrayResponse(
        raw,
        'insert master_products'
      ) as unknown as SplitMaster[];
      if (rows.length !== 1) throw new Error(`insert master_products returned ${rows.length} rows`);
      return rows[0]!;
    },
    async refreshStats(masterId, itemId) {
      const market = await supabase.rpc('refresh_master_market_stats', { p_master_id: masterId });
      assertSplitPostgrestRpcResponse(market, 'refresh_master_market_stats');
      if (!itemId) return;
      const item = await supabase.rpc('refresh_item_stats', { p_item_id: itemId });
      assertSplitPostgrestRpcResponse(item, 'refresh_item_stats');
    },
  };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};

/** The seed fields of a normalizer candidate (null when it has no key, name or slug). */
export function seedFromCandidate(candidate: unknown): SplitSeed | null {
  const c = rec(candidate);
  const model_key = str(c.model_key);
  const name = str(c.name);
  const slug = str(c.slug);
  const brand = str(c.brand);
  const model = str(c.model);
  if (!model_key || !name || !slug || !brand || !model || c.keyable === false) return null;
  return {
    model_key,
    brand,
    model,
    variant_name: str(c.variant_name),
    name,
    slug,
    ram_gb: num(c.ram_gb),
    storage_gb: num(c.storage_gb),
    screen_size_inch: num(c.screen_size_inch),
    battery_mah: num(c.battery_mah),
    has_5g: typeof c.has_5g === 'boolean' ? c.has_5g : null,
    specifications: rec(c.specifications),
    key_specs: rec(c.key_specs),
  };
}

/** The job against the database the environment names, keyed by today's normalizer. */
export async function splitListings(args: SplitArgs): Promise<SplitResult> {
  const store = createSupabaseSplitStore(await createRateSupabaseClientFromEnv());
  const normalizer = new ProductNormalizer();
  return runSplit(store, title => normalizedKeyOf(normalizer, title), args, {
    seedOf: (title, categorySlug) =>
      seedFromCandidate(normalizedCandidateOf(normalizer, title, categorySlug)),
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
            : `dry run: nothing written; to apply: --apply --expect ${result.plan.moves.length}${
                args.createTargets || result.plan.creates.length > 0
                  ? ` --expect-creates ${result.plan.creates.length}`
                  : ''
              }\n`
        );
      }
    } else {
      process.stdout.write(
        `applied: ${result.written} listing(s) moved${
          result.createdMasters ? `, ${result.createdMasters.length} draft master(s) created` : ''
        }\n`
      );
    }
  })().catch((err: unknown) => {
    logger.error(
      'split.fatal',
      `Split run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
