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
 *   master and Item, the old master and old Item are archived (never deleted), and both
 *   stats are refreshed.
 *
 * `previous_slugs` rules: deduplicated, existing entries are never removed or reordered, the
 * Item's current slug is never added, and a slug that is a live slug of another Item blocks
 * the pair (that entry would be dead).
 *
 * Dry run is the default and writes nothing. It prints every planned row change. `--apply`
 * needs `--expect <n>`: n is the number of rows the plan writes, and the job stops before the
 * first write when the plan differs. Idempotent: the plan is derived from the current rows,
 * so a second apply plans nothing and writes nothing. A run that stops midway is finished by
 * re-running it (each step is safe to repeat). PostgREST has no multi-statement transaction,
 * so the steps are ordered so that every intermediate state serves every URL.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts [--pairs old=new,old2=new2]
 *   pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts [--pairs ...] --apply --expect <n>
 *
 * Never writes crawlers' tables (merchants, reviews, prices, specs, images) beyond moving the
 * merged master's listings and alerts, and never deletes a row.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('RekeyPreviousSlugsJob');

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

const MODEL_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/;
const MAX_PAIRS = 100;

/** Validates a pair list: well-formed keys, no no-op, no repeated old key, no chain. */
export function validateRekeyPairs(pairs: readonly RekeyPair[]): RekeyPair[] {
  if (pairs.length === 0) throw new Error('no re-key pairs given');
  if (pairs.length > MAX_PAIRS) throw new Error(`at most ${MAX_PAIRS} pairs per run`);
  const oldKeys = new Set<string>();
  const newKeys = new Set<string>();
  for (const pair of pairs) {
    for (const key of [pair.oldKey, pair.newKey]) {
      if (!MODEL_KEY_PATTERN.test(key)) {
        throw new Error(`not a model_key (brand:model:variant): ${JSON.stringify(key)}`);
      }
    }
    if (pair.oldKey === pair.newKey)
      throw new Error(`old and new key are the same: ${pair.oldKey}`);
    if (oldKeys.has(pair.oldKey)) throw new Error(`old key repeated: ${pair.oldKey}`);
    oldKeys.add(pair.oldKey);
    newKeys.add(pair.newKey);
  }
  for (const key of oldKeys) {
    if (newKeys.has(key)) throw new Error(`${key} is both an old and a new key (chained re-key)`);
  }
  return [...pairs];
}

export interface RekeyArgs {
  readonly pairs: readonly RekeyPair[];
  readonly apply: boolean;
  readonly expect?: number;
}

export function parseRekeyArgs(argv: readonly string[]): RekeyArgs {
  let apply = false;
  let pairsRaw: string | undefined;
  let expectRaw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (arg === '--pairs' || arg === '--expect') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--pairs') {
        if (pairsRaw !== undefined) throw new Error('--pairs is repeated');
        pairsRaw = value;
      } else {
        if (expectRaw !== undefined) throw new Error('--expect is repeated');
        expectRaw = value;
      }
      i++;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw.trim()) || !Number.isSafeInteger(Number(expectRaw))) {
      throw new Error(`--expect needs a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = Number(expectRaw);
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect <rows>');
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
  return { pairs: validateRekeyPairs(pairs), apply, ...(expect !== undefined ? { expect } : {}) };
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

export interface RekeyStore {
  findMasterByKey(modelKey: string): Promise<MasterRow | null>;
  findItemById(id: string): Promise<ItemRow | null>;
  findItemByKey(itemKey: string): Promise<ItemRow | null>;
  findItemBySlug(slug: string): Promise<ItemRow | null>;
  findMasterBySlug(slug: string): Promise<MasterRow | null>;
  countListings(masterId: string): Promise<number>;
  countAlerts(masterId: string): Promise<number>;
  /** Each write returns the number of rows it changed. */
  updateItem(id: string, patch: Record<string, unknown>, expectedKey: string): Promise<number>;
  updateMaster(id: string, patch: Record<string, unknown>, expectedKey: string): Promise<number>;
  moveListings(fromMasterId: string, toMasterId: string, toItemId: string): Promise<number>;
  moveAlerts(fromMasterId: string, toMasterId: string): Promise<number>;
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

export interface RekeyPairPlan {
  readonly pair: RekeyPair;
  readonly status: RekeyPairStatus;
  readonly reason?: string;
  /** Listings on the old master, printed even when 0 (a zero-listing master is still re-keyed). */
  readonly listings?: number;
  readonly steps: readonly RekeyStep[];
}

export interface RekeyPlan {
  readonly pairs: readonly RekeyPairPlan[];
  /** Rows the plan writes. This is what `--expect` is compared with. */
  readonly rows: number;
  readonly blocked: readonly RekeyPairPlan[];
}

/** `brand-model` of a key, the slug stem the Item slug follows (as `item_slug_from_master`). */
export function slugStemFromKey(modelKey: string): string {
  const [brand = '', model = ''] = modelKey.split(':');
  return `${brand}-${model}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** `brand:model` of a key: the Item key (the variant segment is the master's). */
export function itemKeyFromModelKey(modelKey: string): string {
  const [brand = '', model = ''] = modelKey.split(':');
  return `${brand}:${model}`;
}

function previousSlugsOf(item: ItemRow | null): string[] {
  const raw = item?.metadata?.previous_slugs;
  return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === 'string') : [];
}

/** Existing entries stay as they are; new ones append once; the current slug never joins. */
export function appendPreviousSlugs(
  existing: readonly string[],
  add: readonly string[],
  currentSlug: string
): string[] {
  const out = [...existing];
  for (const slug of add) {
    if (!slug || slug === currentSlug || out.includes(slug)) continue;
    out.push(slug);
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
  const owner = await store.findItemBySlug(slug);
  if (!owner || owner.status === 'archived' || allowedItemIds.includes(owner.id)) return null;
  return owner;
}

/**
 * `pending` holds the `previous_slugs` an earlier pair of the same run already plans for an
 * Item, so two pairs that merge into one Item build on each other instead of overwriting.
 */
export async function planPair(
  store: RekeyStore,
  pair: RekeyPair,
  pending: Map<string, string[]> = new Map()
): Promise<RekeyPairPlan> {
  const currentPrevious = (item: ItemRow): string[] =>
    pending.get(item.id) ?? previousSlugsOf(item);
  const oldStem = slugStemFromKey(pair.oldKey);
  const newStem = slugStemFromKey(pair.newKey);
  const oldMaster = await store.findMasterByKey(pair.oldKey);
  const newMaster = await store.findMasterByKey(pair.newKey);

  if (!oldMaster && !newMaster) return blocked(pair, 'neither key exists');

  // The old master is gone (renamed or merged earlier): only the Item's previous_slugs may
  // still be missing (a re-key made by another tool), and the derived old slug covers it.
  if (!oldMaster && newMaster) {
    const survivor = newMaster.item_id ? await store.findItemById(newMaster.item_id) : null;
    if (!survivor) return blocked(pair, `master ${pair.newKey} has no Item`);
    const before = currentPrevious(survivor);
    const after = appendPreviousSlugs(before, [oldStem], survivor.slug);
    if (SAME(before, after)) return { pair, status: 'noop', steps: [] };
    const owner = await liveSlugOwner(store, oldStem, [survivor.id]);
    if (owner) return blocked(pair, `slug ${oldStem} is the live slug of Item ${owner.item_key}`);
    return {
      pair,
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
  const oldItem = old.item_id ? await store.findItemById(old.item_id) : null;
  const oldListings = await store.countListings(old.id);

  if (!newMaster) {
    // Rename in place.
    if (!oldItem)
      return blocked(pair, `master ${pair.oldKey} has no Item: run the Item backfill first`);
    if (!old.slug.startsWith(oldStem)) {
      return blocked(pair, `master slug ${old.slug} does not follow its key (${oldStem})`);
    }
    const newMasterSlug = `${newStem}${old.slug.slice(oldStem.length)}`;
    const newItemKey = itemKeyFromModelKey(pair.newKey);
    const keepItem = oldItem.item_key === newItemKey;
    const existingItem = keepItem ? oldItem : await store.findItemByKey(newItemKey);
    if (existingItem && existingItem.id !== oldItem.id) {
      return blocked(pair, `Item ${newItemKey} already exists: needs a reviewed merge`);
    }
    const newItemSlug = keepItem ? oldItem.slug : newStem;
    const slugOwner = await store.findItemBySlug(newItemSlug);
    if (slugOwner && slugOwner.id !== oldItem.id) {
      return blocked(pair, `slug ${newItemSlug} is already the slug of Item ${slugOwner.item_key}`);
    }
    const masterSlugOwner = await store.findMasterBySlug(newMasterSlug);
    if (masterSlugOwner && masterSlugOwner.id !== old.id) {
      return blocked(pair, `master slug ${newMasterSlug} is already taken`);
    }
    const oldSlugs = [old.slug, oldItem.slug, oldStem].filter(s => s !== newItemSlug);
    for (const slug of oldSlugs) {
      const owner = await liveSlugOwner(store, slug, [oldItem.id]);
      if (owner) return blocked(pair, `slug ${slug} is the live slug of Item ${owner.item_key}`);
    }
    const before = currentPrevious(oldItem);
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
      fromKey: pair.oldKey,
      toKey: pair.newKey,
      fromSlug: old.slug,
      toSlug: newMasterSlug,
    });
    return { pair, status: 'rename', steps, listings: oldListings };
  }

  // Merge into the master that already holds the new key.
  const survivor = newMaster.item_id ? await store.findItemById(newMaster.item_id) : null;
  if (!survivor) return blocked(pair, `master ${pair.newKey} has no Item`);
  const oldSlugs = [old.slug, oldItem?.slug ?? '', oldStem].filter(s => s && s !== survivor.slug);
  const allowed = [survivor.id, ...(oldItem ? [oldItem.id] : [])];
  for (const slug of oldSlugs) {
    const owner = await liveSlugOwner(store, slug, allowed);
    if (owner) return blocked(pair, `slug ${slug} is the live slug of Item ${owner.item_key}`);
  }
  const steps: RekeyStep[] = [];
  const before = currentPrevious(survivor);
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
  const listings = oldListings;
  if (listings > 0) {
    steps.push({
      kind: 'move_listings',
      rows: listings,
      fromMasterId: old.id,
      toMasterId: newMaster.id,
      toItemId: survivor.id,
    });
  }
  const alerts = await store.countAlerts(old.id);
  if (alerts > 0) {
    steps.push({
      kind: 'move_alerts',
      rows: alerts,
      fromMasterId: old.id,
      toMasterId: newMaster.id,
    });
  }
  const archiveMaster = old.status !== 'archived';
  const archiveItem = Boolean(
    oldItem && oldItem.id !== survivor.id && oldItem.status !== 'archived'
  );
  if (archiveMaster) {
    steps.push({
      kind: 'archive_master',
      rows: 1,
      masterId: old.id,
      modelKey: pair.oldKey,
      intoKey: pair.newKey,
    });
  }
  if (archiveItem) {
    steps.push({ kind: 'archive_item', rows: 1, itemId: oldItem!.id, itemKey: oldItem!.item_key });
  }
  if (listings > 0 || alerts > 0 || archiveMaster || archiveItem) {
    steps.push({ kind: 'refresh_stats', rows: 0, masterId: newMaster.id, itemId: survivor.id });
  }
  return { pair, status: steps.length === 0 ? 'noop' : 'merge', steps, listings: oldListings };
}

export async function planRekey(
  store: RekeyStore,
  pairs: readonly RekeyPair[]
): Promise<RekeyPlan> {
  const planned: RekeyPairPlan[] = [];
  const pending = new Map<string, string[]>();
  for (const pair of validateRekeyPairs(pairs)) {
    const pairPlan = await planPair(store, pair, pending);
    for (const step of pairPlan.steps) {
      if (step.kind === 'item_rename' || step.kind === 'item_previous_slugs') {
        pending.set(step.itemId, [...step.previousSlugsAfter]);
      }
    }
    planned.push(pairPlan);
  }
  return {
    pairs: planned,
    rows: planned.reduce((sum, p) => sum + p.steps.reduce((s, step) => s + step.rows, 0), 0),
    blocked: planned.filter(p => p.status === 'blocked'),
  };
}

/** The dry-run text: every planned row change, per pair. */
export function formatRekeyPlan(plan: RekeyPlan): string {
  const lines: string[] = [];
  plan.pairs.forEach((p, index) => {
    lines.push(
      `[${index + 1}/${plan.pairs.length}] ${p.status.toUpperCase()} ${p.pair.oldKey} -> ${p.pair.newKey}`
    );
    if (p.listings !== undefined) lines.push(`  listings on the old master: ${p.listings}`);
    if (p.reason) lines.push(`  reason: ${p.reason}`);
    for (const step of p.steps) {
      switch (step.kind) {
        case 'item_rename':
          lines.push(
            `  items(${step.itemId}): item_key ${step.fromKey} -> ${step.toKey}; slug ${step.fromSlug} -> ${step.toSlug}`,
            `    previous_slugs ${JSON.stringify(step.previousSlugsBefore)} -> ${JSON.stringify(step.previousSlugsAfter)}`
          );
          break;
        case 'item_previous_slugs':
          lines.push(
            `  items(${step.itemId}) ${step.itemKey} (slug ${step.slug}):`,
            `    previous_slugs ${JSON.stringify(step.previousSlugsBefore)} -> ${JSON.stringify(step.previousSlugsAfter)}`
          );
          break;
        case 'master_rename':
          lines.push(
            `  master_products(${step.masterId}): model_key ${step.fromKey} -> ${step.toKey}; slug ${step.fromSlug} -> ${step.toSlug}`
          );
          break;
        case 'move_listings':
          lines.push(
            `  products: ${step.rows} listing(s) cluster_id ${step.fromMasterId} -> ${step.toMasterId}, item_id -> ${step.toItemId}`
          );
          break;
        case 'move_alerts':
          lines.push(
            `  price_alerts: ${step.rows} alert(s) master_product_id ${step.fromMasterId} -> ${step.toMasterId}`
          );
          break;
        case 'archive_master':
          lines.push(`  master_products(${step.masterId}) ${step.modelKey}: status -> archived`);
          break;
        case 'archive_item':
          lines.push(`  items(${step.itemId}) ${step.itemKey}: status -> archived`);
          break;
        case 'refresh_stats':
          lines.push(
            `  refresh_master_market_stats(${step.masterId}); refresh_item_stats(${step.itemId})`
          );
          break;
      }
    }
    if (p.steps.length === 0 && p.status !== 'blocked') lines.push('  nothing to do');
  });
  const counts = (status: RekeyPairStatus) => plan.pairs.filter(p => p.status === status).length;
  lines.push(
    `pairs: ${plan.pairs.length} (rename ${counts('rename')}, merge ${counts('merge')}, repair ${counts('repair')}, noop ${counts('noop')}, blocked ${counts('blocked')})`
  );
  lines.push(`planned row writes: ${plan.rows}; blocked pairs: ${plan.blocked.length}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Apply                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface RekeyResult {
  readonly dryRun: boolean;
  readonly plan: RekeyPlan;
  readonly written: number;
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
        step.fromKey
      );
      checkRows(step, changed);
      return changed;
    }
    case 'item_previous_slugs': {
      const changed = await store.updateItem(
        step.itemId,
        { metadataMerge: { previous_slugs: step.previousSlugsAfter }, updated_at: nowIso },
        step.itemKey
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
      return changed;
    }
    case 'move_alerts': {
      const changed = await store.moveAlerts(step.fromMasterId, step.toMasterId);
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
export async function runRekey(store: RekeyStore, args: RekeyArgs): Promise<RekeyResult> {
  const plan = await planRekey(store, args.pairs);
  if (args.expect !== undefined && args.expect !== plan.rows) {
    throw new Error(
      `--expect ${args.expect} does not match the plan (${plan.rows} row write(s)): nothing written`
    );
  }
  if (!args.apply) return { dryRun: true, plan, written: 0 };
  if (plan.blocked.length > 0) {
    throw new Error(
      `${plan.blocked.length} pair(s) blocked, nothing written: ${plan.blocked
        .map(b => `${b.pair.oldKey} (${b.reason})`)
        .join('; ')}`
    );
  }
  let written = 0;
  for (const pairPlan of plan.pairs) {
    for (const step of pairPlan.steps) {
      written += await applyStep(store, pairPlan.pair, step);
      logger.info('rekey.step', `${pairPlan.pair.oldKey}: ${step.kind}`, { rows: step.rows });
    }
  }
  return { dryRun: false, plan, written };
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

const MASTER_COLUMNS = 'id, model_key, slug, status, item_id, metadata';
const ITEM_COLUMNS = 'id, item_key, slug, status, metadata';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function createSupabaseRekeyStore(supabase: RateSupabaseClient): RekeyStore {
  const one = async <T>(
    table: string,
    columns: string,
    column: string,
    value: string
  ): Promise<T | null> => {
    const { data, error } = await supabase.from(table).select(columns).eq(column, value).limit(2);
    if (error) throw new Error(`read ${table} by ${column}: ${error.message}`);
    const rows = (data ?? []) as unknown as T[];
    if (rows.length > 1) throw new Error(`${table} has more than one row with ${column} ${value}`);
    return rows[0] ?? null;
  };
  const normalizeMaster = (row: MasterRow | null): MasterRow | null =>
    row ? { ...row, metadata: asRecord(row.metadata) } : null;
  const normalizeItem = (row: ItemRow | null): ItemRow | null =>
    row ? { ...row, metadata: asRecord(row.metadata) } : null;
  const count = async (table: string, column: string, id: string): Promise<number> => {
    const { count: n, error } = await supabase
      .from(table)
      .select('id', { count: 'exact', head: true })
      .eq(column, id);
    if (error) throw new Error(`count ${table}: ${error.message}`);
    return n ?? 0;
  };
  const patchRow = async (
    table: 'items' | 'master_products',
    id: string,
    patch: Record<string, unknown>,
    keyColumn: 'item_key' | 'model_key',
    expectedKey: string
  ): Promise<number> => {
    const row =
      table === 'items'
        ? await one<ItemRow>('items', ITEM_COLUMNS, 'id', id)
        : await one<MasterRow>('master_products', MASTER_COLUMNS, 'id', id);
    if (!row) return 0;
    // `metadataMerge` keys join the row's current metadata; nothing in it is dropped.
    const { metadataMerge, ...columns } = patch;
    const payload: Record<string, unknown> = { ...columns };
    if (metadataMerge) {
      payload.metadata = {
        ...(asRecord(row.metadata) ?? {}),
        ...(metadataMerge as Record<string, unknown>),
      };
    }
    // Optimistic guard: the row must still carry the key the plan read.
    const { data, error } = await supabase
      .from(table)
      .update(payload)
      .eq('id', id)
      .eq(keyColumn, expectedKey)
      .select('id');
    if (error) throw new Error(`update ${table} ${id}: ${error.message}`);
    return Array.isArray(data) ? data.length : 0;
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
    countListings: id => count('products', 'cluster_id', id),
    countAlerts: id => count('price_alerts', 'master_product_id', id),
    updateItem: (id, patch, expectedKey) => patchRow('items', id, patch, 'item_key', expectedKey),
    updateMaster: (id, patch, expectedKey) =>
      patchRow('master_products', id, patch, 'model_key', expectedKey),
    async moveListings(fromMasterId, toMasterId, toItemId) {
      const { data, error } = await supabase
        .from('products')
        .update({ cluster_id: toMasterId, item_id: toItemId, updated_at: new Date().toISOString() })
        .eq('cluster_id', fromMasterId)
        .select('id');
      if (error) throw new Error(`move listings: ${error.message}`);
      return Array.isArray(data) ? data.length : 0;
    },
    async moveAlerts(fromMasterId, toMasterId) {
      const { data, error } = await supabase
        .from('price_alerts')
        .update({ master_product_id: toMasterId, updated_at: new Date().toISOString() })
        .eq('master_product_id', fromMasterId)
        .select('id');
      if (error) throw new Error(`move alerts: ${error.message}`);
      return Array.isArray(data) ? data.length : 0;
    },
    async refreshStats(masterId, itemId) {
      const market = await supabase.rpc('refresh_master_market_stats', { p_master_id: masterId });
      if (market.error) throw new Error(`refresh_master_market_stats: ${market.error.message}`);
      const item = await supabase.rpc('refresh_item_stats', { p_item_id: itemId });
      if (item.error) throw new Error(`refresh_item_stats: ${item.error.message}`);
    },
  };
}

async function createRateSupabaseClientFromEnv(): Promise<RateSupabaseClient> {
  const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_KEY || '').trim();
  if (!rawUrl.trim() || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const { createClient } = await import('@supabase/supabase-js');
  return scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
}

/** The job against the database the environment names. */
export async function rekeyPreviousSlugs(args: RekeyArgs): Promise<RekeyResult> {
  validateRekeyPairs(args.pairs);
  const store = createSupabaseRekeyStore(await createRateSupabaseClientFromEnv());
  return runRekey(store, args);
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const args = parseRekeyArgs(process.argv.slice(2));
    const result = await rekeyPreviousSlugs(args);
    process.stdout.write(`${formatRekeyPlan(result.plan)}\n`);
    process.stdout.write(
      `${result.dryRun ? 'dry run: nothing written (add --apply --expect <rows> to write)' : `applied: ${result.written} row(s) written`}\n`
    );
  })().catch((err: unknown) => {
    logger.error(
      'rekey.fatal',
      `Re-key run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
