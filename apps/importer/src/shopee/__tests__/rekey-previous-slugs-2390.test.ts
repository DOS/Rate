/**
 * DOS/Rate#2390: the re-key job renames or merges masters and appends the old slugs to
 * `previous_slugs` on the surviving Item. All database access here is an in-memory stand-in.
 */
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  REKEY_PAIRS_2278_2311,
  appendPreviousSlugs,
  buildRekeySnapshot,
  buildRevertPlan,
  createFileSnapshotWriter,
  formatRekeyPlan,
  formatRevertPlan,
  parseRekeyArgs,
  parseRekeySnapshot,
  planExpertCitationMoves,
  planCitationRepoints,
  planItemRelationMoves,
  planRekey,
  rekeyPreviousSlugs,
  runRekey as runRekeyWithDeps,
  slugStemFromKey,
  trimOuterDashes,
  validateRekeyPairs,
  type ItemRow,
  type MasterRow,
  type RekeyArgs,
  type RekeySnapshot,
  type RekeyStore,
  type RekeyReferences,
  type SnapshotCitation,
  type SnapshotRelation,
  type SnapshotWriter,
} from '../jobs/rekey-previous-slugs.js';

/** An apply needs a snapshot writer; the older tests keep it in memory and look at it in #2460. */
const memorySnapshots: RekeySnapshot[] = [];
const memoryWriter: SnapshotWriter = async snapshot => {
  memorySnapshots.push(snapshot);
  return `memory://rekey-${memorySnapshots.length}.json`;
};
function runRekey(store: RekeyStore, args: RekeyArgs) {
  return runRekeyWithDeps(store, args, { writeSnapshot: memoryWriter });
}

interface Listing {
  id: string;
  cluster_id: string | null;
  item_id: string | null;
  variant_source: 'auto' | 'manual';
}
type MutableRelation = { -readonly [K in keyof SnapshotRelation]: SnapshotRelation[K] };
type MutableCitation = { -readonly [K in keyof SnapshotCitation]: SnapshotCitation[K] };
interface Alert {
  id: string;
  master_product_id: string;
  client_fingerprint: string;
}

/** A stand-in for the rate schema: masters, items, listings and alerts, with a write log. */
class FakeDb {
  masters: MasterRow[] = [];
  items: ItemRow[] = [];
  listings: Listing[] = [];
  alerts: Alert[] = [];
  /** rate.item_relations (DOS/Rate#3460), with the table's CHECK and UNIQUE NULLS NOT DISTINCT. */
  relations: MutableRelation[] = [];
  /** rate.expert_citations (DOS/Rate#3649), with the table's trigger and partial unique index. */
  citations: MutableCitation[] = [];
  /** items.category_id by Item id (default one shared category). */
  categories = new Map<string, string>();
  writes: string[] = [];
  refreshed: Array<[string, string]> = [];
  failAfterWrites: number | null = null;
  /** Rows the merge does not move, by master id (place_details etc.) or Item id (reviews). */
  masterRefs = new Map<string, Partial<RekeyReferences>>();
  itemRefs = new Map<string, Partial<RekeyReferences>>();
  private n = 0;

  /** A relation between two Items (ids as `item.id`). */
  addRelation(
    source: string,
    target: string,
    opts: {
      type?: string;
      role?: string | null;
      phase?: string | null;
      status?: string;
    } = {}
  ): MutableRelation {
    const relation: MutableRelation = {
      id: `rel-${++this.n}`,
      source_item_id: source,
      target_item_id: target,
      relation_type: opts.type ?? 'operator',
      role_label: opts.role ?? null,
      phase_or_scope: opts.phase ?? null,
      status: opts.status ?? 'published',
    };
    this.relations.push(relation);
    return relation;
  }

  /** A citation on a master (its Item follows the master, as the table's trigger sets it). */
  addCitation(master: MasterRow, sourceId: string, status = 'published'): MutableCitation {
    const citation: MutableCitation = {
      id: `cite-${++this.n}`,
      master_product_id: master.id,
      item_id: master.item_id,
      source_id: sourceId,
      status,
    };
    this.citations.push(citation);
    return citation;
  }

  /** The master's citations and their sources, for assertions. */
  citationSources(master: MasterRow): string[] {
    return this.citations
      .filter(c => c.master_product_id === master.id)
      .map(c => `${c.source_id}:${c.status}`)
      .sort();
  }

  private checkRelation(rel: SnapshotRelation, others: readonly SnapshotRelation[]) {
    if (rel.source_item_id === rel.target_item_id) {
      throw new Error('violates check constraint chk_item_relations_no_self');
    }
    const key = (r: SnapshotRelation) =>
      JSON.stringify([
        r.source_item_id,
        r.target_item_id,
        r.relation_type,
        r.role_label,
        r.phase_or_scope,
      ]);
    if (others.some(o => o.id !== rel.id && key(o) === key(rel))) {
      throw new Error(
        'duplicate key value violates unique constraint uq_item_relations_pair_role_scope'
      );
    }
  }

  /** A further master (variant) on an existing master's Item. */
  addSibling(of: MasterRow, modelKey: string): MasterRow {
    const sibling: MasterRow = {
      id: `master-${++this.n}`,
      model_key: modelKey,
      slug: slugStemFromKey(modelKey),
      status: 'published',
      item_id: of.item_id,
      metadata: null,
    };
    this.masters.push(sibling);
    return sibling;
  }

  /** A published master with its own Item (key, slug and Item slug follow the key). */
  addMaster(
    modelKey: string,
    opts: {
      listings?: number;
      manualListings?: number;
      alerts?: number;
      /** One alert per fingerprint (overrides `alerts`). */
      fingerprints?: string[];
      itemMeta?: Record<string, unknown>;
    } = {}
  ): MasterRow {
    const stem = slugStemFromKey(modelKey);
    const [brand, model] = modelKey.split(':');
    const itemKey = `${brand}:${model}`;
    let item = this.items.find(i => i.item_key === itemKey);
    if (!item) {
      item = {
        id: `item-${++this.n}`,
        item_key: itemKey,
        slug: stem,
        status: 'published',
        metadata: opts.itemMeta ?? null,
      };
      this.items.push(item);
    }
    const master: MasterRow = {
      id: `master-${++this.n}`,
      model_key: modelKey,
      slug: stem,
      status: 'published',
      item_id: item.id,
      metadata: null,
    };
    this.masters.push(master);
    for (let i = 0; i < (opts.listings ?? 0); i++) {
      this.listings.push({
        id: `listing-${++this.n}`,
        cluster_id: master.id,
        item_id: item.id,
        variant_source: 'auto',
      });
    }
    for (let i = 0; i < (opts.manualListings ?? 0); i++) {
      this.listings.push({
        id: `listing-${++this.n}`,
        cluster_id: master.id,
        item_id: item.id,
        variant_source: 'manual',
      });
    }
    const fingerprints =
      opts.fingerprints ?? Array.from({ length: opts.alerts ?? 0 }, () => `fp-${++this.n}`);
    for (const fingerprint of fingerprints) {
      this.alerts.push({
        id: `alert-${++this.n}`,
        master_product_id: master.id,
        client_fingerprint: fingerprint,
      });
    }
    return master;
  }

  private guard(label: string) {
    if (this.failAfterWrites !== null && this.writes.length >= this.failAfterWrites) {
      throw new Error(`simulated outage before ${label}`);
    }
    this.writes.push(label);
  }

  store(): RekeyStore {
    const patch = <T extends { metadata: Record<string, unknown> | null }>(
      row: T,
      p: Record<string, unknown>
    ) => {
      const { metadataMerge, updated_at: _ignored, ...columns } = p;
      void _ignored;
      Object.assign(row, columns);
      if (metadataMerge) {
        row.metadata = { ...(row.metadata ?? {}), ...(metadataMerge as Record<string, unknown>) };
      }
    };
    return {
      findMasterByKey: async k => this.masters.find(m => m.model_key === k) ?? null,
      findMasterBySlug: async s => this.masters.find(m => m.slug === s) ?? null,
      findItemById: async id => this.items.find(i => i.id === id) ?? null,
      findItemByKey: async k => this.items.find(i => i.item_key === k) ?? null,
      findItemBySlug: async s => this.items.find(i => i.slug === s) ?? null,
      findItemsWithPreviousSlug: async slug =>
        this.items.filter(i => {
          const prev = i.metadata?.previous_slugs;
          return Array.isArray(prev) && prev.includes(slug);
        }),
      countListings: async id => this.listings.filter(l => l.cluster_id === id).length,
      countManualListings: async id =>
        this.listings.filter(l => l.cluster_id === id && l.variant_source === 'manual').length,
      countItemListings: async id => this.listings.filter(l => l.item_id === id).length,
      countAlerts: async id => this.alerts.filter(a => a.master_product_id === id).length,
      listListings: async id =>
        this.listings
          .filter(l => l.cluster_id === id)
          .map(l => ({ id: l.id, cluster_id: l.cluster_id, item_id: l.item_id })),
      listAlerts: async id =>
        this.alerts
          .filter(a => a.master_product_id === id)
          .map(a => ({ id: a.id, master_product_id: a.master_product_id })),
      countAlertCollisions: async (from, to) => {
        const taken = new Set(
          this.alerts.filter(a => a.master_product_id === to).map(a => a.client_fingerprint)
        );
        return this.alerts.filter(
          a => a.master_product_id === from && taken.has(a.client_fingerprint)
        ).length;
      },
      countMastersOfItem: async (itemId, except) =>
        this.masters.filter(m => m.item_id === itemId && m.id !== except).length,
      countReferences: async (masterId, itemId) => {
        const refs: RekeyReferences = {
          placeDetails: 0,
          itemReviews: 0,
          itemRelations: 0,
          productPoints: 0,
          reviewPoints: 0,
          ...this.masterRefs.get(masterId),
          ...(itemId ? this.itemRefs.get(itemId) : undefined),
        };
        const live = itemId
          ? this.relations.filter(r => r.source_item_id === itemId || r.target_item_id === itemId)
              .length
          : 0;
        return live > 0 ? { ...refs, itemRelations: live } : refs;
      },
      findItemCategory: async itemId => this.categories.get(itemId) ?? 'cat-a',
      listItemRelations: async itemId =>
        this.relations
          .filter(r => r.source_item_id === itemId || r.target_item_id === itemId)
          .map(r => ({ ...r })),
      moveItemRelations: async (from, to, ids) => {
        let changed = 0;
        for (const id of ids) {
          const rel = this.relations.find(r => r.id === id);
          if (!rel || (rel.source_item_id !== from && rel.target_item_id !== from)) continue;
          const next = {
            ...rel,
            source_item_id: rel.source_item_id === from ? to : rel.source_item_id,
            target_item_id: rel.target_item_id === from ? to : rel.target_item_id,
          };
          this.checkRelation(next, this.relations);
          this.guard(`relation:${id}`);
          Object.assign(rel, next);
          changed += 1;
        }
        return changed;
      },
      archiveItemRelations: async (itemId, ids) => {
        let changed = 0;
        for (const id of ids) {
          const rel = this.relations.find(
            r =>
              r.id === id &&
              r.status !== 'archived' &&
              (r.source_item_id === itemId || r.target_item_id === itemId)
          );
          if (!rel) continue;
          this.guard(`relation:${id}`);
          rel.status = 'archived';
          changed += 1;
        }
        return changed;
      },
      listExpertCitations: async (masterId, itemId) =>
        this.citations
          .filter(
            c => c.master_product_id === masterId || (itemId !== null && c.item_id === itemId)
          )
          .map(c => ({ ...c })),
      moveExpertCitations: async (from, to, toItem, ids) => {
        const rows = this.citations.filter(c => ids.includes(c.id) && c.master_product_id === from);
        if (rows.length === 0) return 0;
        // expert_citations_before_write: item_id must be the target master's Item.
        if (this.masters.find(m => m.id === to)?.item_id !== toItem) {
          throw new Error('expert_citations item_id does not match master_product_id item_id');
        }
        // uq_expert_citations_item_source_published: one published citation per (Item, source);
        // one collision fails the whole UPDATE.
        const moving = new Set(rows.map(r => r.id));
        const taken = this.citations.filter(
          c => !moving.has(c.id) && c.item_id === toItem && c.status === 'published'
        );
        const seen = new Set(taken.map(c => c.source_id));
        for (const row of rows) {
          if (row.status !== 'published') continue;
          if (seen.has(row.source_id)) {
            throw new Error(
              'duplicate key value violates unique constraint uq_expert_citations_item_source_published'
            );
          }
          seen.add(row.source_id);
        }
        for (const row of rows) {
          this.guard(`citation:${row.id}`);
          row.master_product_id = to;
          row.item_id = toItem;
        }
        return rows.length;
      },
      updateItem: async (id, p, expectedKey, guard) => {
        const row = this.items.find(i => i.id === id && i.item_key === expectedKey);
        if (!row) return 0;
        if (guard?.previousSlugs) {
          const live = row.metadata?.previous_slugs;
          const liveSlugs = Array.isArray(live) ? (live as string[]) : [];
          if (JSON.stringify(liveSlugs) !== JSON.stringify(guard.previousSlugs)) return 0;
        }
        this.guard(`items:${id}`);
        patch(row, p);
        return 1;
      },
      updateMaster: async (id, p, expectedKey) => {
        const row = this.masters.find(m => m.id === id && m.model_key === expectedKey);
        if (!row) return 0;
        this.guard(`master:${id}`);
        patch(row, p);
        return 1;
      },
      moveListings: async (from, to, toItem) => {
        const rows = this.listings.filter(l => l.cluster_id === from);
        if (rows.length > 0) this.guard(`listings:${from}`);
        // The sync trigger puts manual listings back, but RETURNING still counts them.
        for (const l of rows) {
          if (l.variant_source !== 'manual') Object.assign(l, { cluster_id: to, item_id: toItem });
        }
        return rows.length;
      },
      moveAlerts: async (from, to) => {
        const rows = this.alerts.filter(a => a.master_product_id === from);
        if (rows.length > 0) this.guard(`alerts:${from}`);
        // UNIQUE (master_product_id, client_fingerprint): one collision fails the whole UPDATE.
        const taken = new Set(
          this.alerts.filter(a => a.master_product_id === to).map(a => a.client_fingerprint)
        );
        if (rows.some(a => taken.has(a.client_fingerprint))) {
          throw new Error('duplicate key value violates unique constraint (price_alerts)');
        }
        for (const a of rows) a.master_product_id = to;
        return rows.length;
      },
      refreshStats: async (m, i) => {
        this.refreshed.push([m, i]);
      },
    };
  }

  item(key: string): ItemRow {
    return this.items.find(i => i.item_key === key)!;
  }
  master(key: string): MasterRow {
    return this.masters.find(m => m.model_key === key)!;
  }
}

/** The Production shape of the 11 approved re-keys (#2278, #2311), as the PR tables give it. */
function elevenFixture(): FakeDb {
  const db = new FakeDb();
  // Merge targets (published masters that already hold the new key).
  db.addMaster('samsung:ua55m77h:unknown', { listings: 1 });
  db.addMaster('samsung:ua65m77h:unknown', { listings: 1 });
  db.addMaster('samsung:qa43q5fa:unknown', { listings: 1 });
  db.addMaster('lg:as60ghwg0:unknown', { listings: 2 });
  db.addMaster('lg:fb1209s5w:unknown', { listings: 1 });
  db.addMaster('sharp:fp-j30e-a:unknown', { listings: 2 });
  // The masters to re-key, with their listings.
  // Listing counts as the Rate Services dry run (47039433664) found them: four masters have
  // none, and the job must still move them and record their previous_slugs.
  const listings: Record<string, number> = {
    'samsung:55m77h:unknown': 1,
    'samsung:ua55m77hakxxv:unknown': 0,
    'samsung:ua65m77hakxxv:unknown': 0,
    'samsung:55u8500h:unknown': 0,
    'samsung:ua55m1ehakxxv:unknown': 0,
    'samsung:qa43q5faakxxv:unknown': 1,
    'philips:ac0650-10:unknown': 4,
    'philips:ac3420-10:unknown': 2,
    'lg:as60ghwg0abae:unknown': 2,
    'lg:fb1209s5wabwpevn:unknown': 1,
    'sharp:fp-j30e-a-b-p:unknown': 1,
  };
  for (const pair of REKEY_PAIRS_2278_2311) {
    db.addMaster(pair.oldKey, { listings: listings[pair.oldKey]! });
  }
  return db;
}

const ARGS = { pairs: REKEY_PAIRS_2278_2311, apply: false } as const;

test('the 11 built-in pairs are the approved ones and validate', () => {
  assert.equal(REKEY_PAIRS_2278_2311.length, 11);
  assert.doesNotThrow(() => validateRekeyPairs(REKEY_PAIRS_2278_2311));
  assert.equal(slugStemFromKey('samsung:55u8500h:unknown'), 'samsung-55u8500h');
});

test('plain rename: the Item is renamed with previous_slugs, then the master', async () => {
  const db = new FakeDb();
  db.addMaster('samsung:55u8500h:unknown', { listings: 1 });
  const store = db.store();
  const plan = await planRekey(store, [
    { oldKey: 'samsung:55u8500h:unknown', newKey: 'samsung:ua55u8500h:unknown' },
  ]);
  assert.equal(plan.pairs[0]!.status, 'rename');
  assert.equal(plan.rows, 2);
  const result = await runRekey(store, {
    pairs: [{ oldKey: 'samsung:55u8500h:unknown', newKey: 'samsung:ua55u8500h:unknown' }],
    apply: true,
    expect: 2,
  });
  assert.equal(result.written, 2);
  const item = db.item('samsung:ua55u8500h');
  assert.equal(item.slug, 'samsung-ua55u8500h');
  assert.deepEqual(item.metadata?.previous_slugs, ['samsung-55u8500h']);
  const master = db.master('samsung:ua55u8500h:unknown');
  assert.equal(master.slug, 'samsung-ua55u8500h');
  assert.equal(master.metadata?.rekeyed_from, 'samsung:55u8500h:unknown');
  // Same ids: the listing, the master and the Item are the old rows.
  assert.equal(master.item_id, item.id);
  assert.equal(db.listings[0]!.cluster_id, master.id);
  assert.equal(db.masters.length, 1);
  assert.equal(db.items.length, 1);
});

test('merge: previous_slugs on the survivor, listings and alerts move, old rows archive', async () => {
  const db = new FakeDb();
  const target = db.addMaster('lg:as60ghwg0:unknown', { listings: 2 });
  const old = db.addMaster('lg:as60ghwg0abae:unknown', { listings: 2, alerts: 1 });
  const oldItemId = old.item_id;
  const store = db.store();
  const pairs = [{ oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' }];
  const plan = await planRekey(store, pairs);
  assert.equal(plan.pairs[0]!.status, 'merge');
  // previous_slugs 1 + listings 2 + alerts 1 + archive master 1 + archive item 1.
  assert.equal(plan.rows, 6);
  await runRekey(store, { pairs, apply: true, expect: 6 });
  const survivor = db.item('lg:as60ghwg0');
  assert.deepEqual(survivor.metadata?.previous_slugs, ['lg-as60ghwg0abae']);
  assert.equal(db.listings.filter(l => l.cluster_id === target.id).length, 4);
  assert.ok(db.listings.every(l => l.item_id === survivor.id));
  assert.equal(db.alerts[0]!.master_product_id, target.id);
  assert.equal(db.master('lg:as60ghwg0abae:unknown').status, 'archived');
  assert.equal(db.items.find(i => i.id === oldItemId)!.status, 'archived');
  assert.equal(survivor.status, 'published');
  assert.deepEqual(db.refreshed, [[target.id, survivor.id]]);
  // Nothing is deleted.
  assert.equal(db.masters.length, 2);
  assert.equal(db.items.length, 2);
});

test('previous_slugs: existing entries stay, duplicates collapse, the current slug never joins', () => {
  assert.deepEqual(appendPreviousSlugs(['a', 'b'], ['b', 'c', 'cur', 'c', ''], 'cur'), [
    'a',
    'b',
    'c',
  ]);
  assert.deepEqual(appendPreviousSlugs([], [], 'cur'), []);
});

test('an existing previous_slugs array is appended to, never overwritten', async () => {
  const db = new FakeDb();
  db.addMaster('philips:ac0650:unknown', {
    itemMeta: { previous_slugs: ['philips-old'], other: 1 },
  });
  db.addMaster('philips:ac0650-10:unknown', { listings: 1 });
  const pairs = [{ oldKey: 'philips:ac0650-10:unknown', newKey: 'philips:ac0650:unknown' }];
  const store = db.store();
  const plan = await planRekey(store, pairs);
  await runRekey(store, { pairs, apply: true, expect: plan.rows });
  const survivor = db.item('philips:ac0650');
  assert.deepEqual(survivor.metadata?.previous_slugs, ['philips-old', 'philips-ac0650-10']);
  assert.equal(survivor.metadata?.other, 1);
});

test('two merges into one Item build on each other', async () => {
  const db = elevenFixture();
  const store = db.store();
  const plan = await planRekey(store, REKEY_PAIRS_2278_2311);
  await runRekey(store, { pairs: REKEY_PAIRS_2278_2311, apply: true, expect: plan.rows });
  assert.deepEqual(db.item('samsung:ua55m77h').metadata?.previous_slugs, [
    'samsung-55m77h',
    'samsung-ua55m77hakxxv',
  ]);
});

test('the 11 keys: dry run plans everything and writes nothing', async () => {
  const db = elevenFixture();
  const store = db.store();
  const result = await runRekey(store, ARGS);
  assert.equal(result.dryRun, true);
  assert.equal(result.written, 0);
  assert.equal(db.writes.length, 0);
  assert.equal(result.plan.blocked.length, 0);
  const statuses = result.plan.pairs.map(p => p.status);
  assert.equal(statuses.filter(s => s === 'rename').length, 4);
  assert.equal(statuses.filter(s => s === 'merge').length, 7);
  const text = formatRekeyPlan(result.plan);
  assert.match(text, /RENAME samsung:55u8500h:unknown -> samsung:ua55u8500h:unknown/);
  // All 11 are listed explicitly, the zero-listing ones too, with their listing count.
  for (const [i, pair] of REKEY_PAIRS_2278_2311.entries()) {
    assert.ok(
      text.includes(`[${i + 1}/11] `) && text.includes(`${pair.oldKey} -> ${pair.newKey}`),
      pair.oldKey
    );
  }
  assert.match(
    text,
    /\[2\/11\] MERGE samsung:ua55m77hakxxv:unknown -> samsung:ua55m77h:unknown\n {2}listings on the old master: 0\n/
  );
  assert.match(text, /\[4\/11\] RENAME samsung:55u8500h[^\n]*\n {2}listings on the old master: 0/);
  assert.match(text, /pairs: 11 \(rename 4, merge 7, repair 0, noop 0, blocked 0\)/);
  assert.match(text, /MERGE sharp:fp-j30e-a-b-p:unknown -> sharp:fp-j30e-a:unknown/);
  assert.match(text, /previous_slugs \[\] -> \["samsung-55u8500h"\]/);
  assert.match(text, new RegExp(`planned row writes: ${result.plan.rows}; blocked pairs: 0`));
  if (process.env.REKEY_PRINT_PLAN) console.log(text);
});

test('the 11 keys: apply, then a second apply is a no-op', async () => {
  const db = elevenFixture();
  const store = db.store();
  const first = await runRekey(store, ARGS);
  const applied = await runRekey(store, { ...ARGS, apply: true, expect: first.plan.rows });
  assert.equal(applied.written, first.plan.rows);
  // Expected previous_slugs (#2278 and #2311 tables).
  const expected: Record<string, string[]> = {
    'samsung:ua55m77h': ['samsung-55m77h', 'samsung-ua55m77hakxxv'],
    'samsung:ua65m77h': ['samsung-ua65m77hakxxv'],
    'samsung:ua55u8500h': ['samsung-55u8500h'],
    'samsung:ua55m1eh': ['samsung-ua55m1ehakxxv'],
    'samsung:qa43q5fa': ['samsung-qa43q5faakxxv'],
    'philips:ac0650': ['philips-ac0650-10'],
    'philips:ac3420': ['philips-ac3420-10'],
    'lg:as60ghwg0': ['lg-as60ghwg0abae'],
    'lg:fb1209s5w': ['lg-fb1209s5wabwpevn'],
    'sharp:fp-j30e-a': ['sharp-fp-j30e-a-b-p'],
  };
  for (const [itemKey, slugs] of Object.entries(expected)) {
    assert.deepEqual(db.item(itemKey).metadata?.previous_slugs, slugs, itemKey);
  }
  // No listing is left on an old key.
  for (const pair of REKEY_PAIRS_2278_2311) {
    const old = db.masters.find(m => m.model_key === pair.oldKey);
    if (old) assert.equal(db.listings.filter(l => l.cluster_id === old.id).length, 0, pair.oldKey);
  }
  const writesBefore = db.writes.length;
  const second = await runRekey(store, { ...ARGS, apply: true, expect: 0 });
  assert.equal(second.plan.rows, 0);
  assert.equal(second.written, 0);
  assert.equal(db.writes.length, writesBefore);
  assert.ok(second.plan.pairs.every(p => p.status === 'noop'));
});

test('--expect mismatch aborts before the first write, in dry run and apply', async () => {
  const db = elevenFixture();
  const store = db.store();
  await assert.rejects(runRekey(store, { ...ARGS, expect: 1 }), /does not match the plan/);
  await assert.rejects(
    runRekey(store, { ...ARGS, apply: true, expect: 1 }),
    /does not match the plan/
  );
  assert.equal(db.writes.length, 0);
});

test('a rows change after the plan stops the run', async () => {
  const db = new FakeDb();
  const target = db.addMaster('lg:as60ghwg0:unknown');
  db.addMaster('lg:as60ghwg0abae:unknown', { listings: 2 });
  const store = db.store();
  const pairs = [{ oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' }];
  const plan = await planRekey(store, pairs);
  // A crawl adds a listing between the plan and the write: the step sees 3 rows, not 2.
  db.listings.push({
    id: 'late',
    cluster_id: db.master('lg:as60ghwg0abae:unknown').id,
    item_id: null,
    variant_source: 'auto',
  });
  await assert.rejects(
    runRekey(
      {
        ...store,
        countListings: async () => 2,
        // The snapshot sees the two planned listings; the step then finds the late third.
        listListings: async id => (await store.listListings(id)).slice(0, 2),
      },
      { pairs, apply: true, expect: plan.rows }
    ),
    /move_listings changed 3 row\(s\), not 2/
  );
  assert.equal(target.status, 'published');
});

test('a run that stops midway is finished by re-running it', async () => {
  const db = new FakeDb();
  db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  db.addMaster('lg:as60ghwg0abae:unknown', { listings: 2 });
  const store = db.store();
  const pairs = [{ oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' }];
  const plan = await planRekey(store, pairs);
  db.failAfterWrites = 2; // previous_slugs and the listings are written, then an outage
  await assert.rejects(
    runRekey(store, { pairs, apply: true, expect: plan.rows }),
    /simulated outage/
  );
  db.failAfterWrites = null;
  const resumed = await planRekey(store, pairs);
  // The previous_slugs entry and the listings are done; only the archives remain.
  assert.deepEqual(
    resumed.pairs[0]!.steps.map(s => s.kind),
    ['archive_master', 'archive_item', 'refresh_stats']
  );
  await runRekey(store, { pairs, apply: true, expect: resumed.rows });
  assert.equal((await planRekey(store, pairs)).rows, 0);
  assert.deepEqual(db.item('lg:as60ghwg0').metadata?.previous_slugs, ['lg-as60ghwg0abae']);
});

test('a run that stops after the archives still refreshes the survivor when resumed', async () => {
  const db = new FakeDb();
  const target = db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  const store = db.store();
  const pairs = [{ oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' }];
  const plan = await planRekey(store, pairs);
  db.failAfterWrites = plan.rows; // every row is written; the refresh never ran
  await runRekey(store, { pairs, apply: true, expect: plan.rows });
  db.refreshed.length = 0; // pretend the outage hit right before refresh_stats
  const resumed = await planRekey(store, pairs);
  assert.equal(resumed.rows, 0);
  assert.deepEqual(
    resumed.pairs[0]!.steps.map(s => s.kind),
    ['refresh_stats']
  );
  await runRekey(store, { pairs, apply: true, expect: 0 });
  assert.deepEqual(db.refreshed, [[target.id, db.item('lg:as60ghwg0').id]]);
});

test('blocked pairs abort the whole run before any write', async () => {
  const db = new FakeDb();
  db.addMaster('samsung:55u8500h:unknown');
  db.addMaster('samsung:55m77h:unknown');
  // The target Item key exists on an Item with no master of that key (a reviewed merge).
  db.items.push({
    id: 'item-x',
    item_key: 'samsung:ua55u8500h',
    slug: 'samsung-ua55u8500h',
    status: 'published',
    metadata: null,
  });
  const pairs = [
    { oldKey: 'samsung:55u8500h:unknown', newKey: 'samsung:ua55u8500h:unknown' },
    { oldKey: 'samsung:55m77h:unknown', newKey: 'samsung:ua55m77h:unknown' },
  ];
  const store = db.store();
  const plan = await planRekey(store, pairs);
  assert.equal(plan.blocked.length, 1);
  assert.match(plan.blocked[0]!.reason!, /already exists/);
  await assert.rejects(
    runRekey(store, { pairs, apply: true, expect: plan.rows }),
    /1 pair\(s\) blocked, nothing written/
  );
  assert.equal(db.writes.length, 0);
});

test('a slug that is live on another Item blocks the pair (its entry would be dead)', async () => {
  const db = new FakeDb();
  db.addMaster('philips:ac0650:unknown');
  db.addMaster('philips:ac0650-10:unknown');
  db.items.push({
    id: 'item-y',
    item_key: 'philips:other',
    slug: 'philips-ac0650-10-unknown',
    status: 'published',
    metadata: null,
  });
  db.masters = db.masters.map(m =>
    m.model_key === 'philips:ac0650-10:unknown' ? { ...m, slug: 'philips-ac0650-10-unknown' } : m
  );
  const plan = await planRekey(db.store(), [
    { oldKey: 'philips:ac0650-10:unknown', newKey: 'philips:ac0650:unknown' },
  ]);
  assert.equal(plan.pairs[0]!.status, 'blocked');
  assert.match(plan.pairs[0]!.reason!, /live slug of Item philips:other/);
});

test('a missing old master with the survivor in place repairs previous_slugs once', async () => {
  const db = new FakeDb();
  db.addMaster('philips:ac0650:unknown');
  const store = db.store();
  const pairs = [{ oldKey: 'philips:ac0650-10:unknown', newKey: 'philips:ac0650:unknown' }];
  const plan = await planRekey(store, pairs);
  assert.equal(plan.pairs[0]!.status, 'repair');
  await runRekey(store, { pairs, apply: true, expect: 1 });
  assert.deepEqual(db.item('philips:ac0650').metadata?.previous_slugs, ['philips-ac0650-10']);
  assert.equal((await planRekey(store, pairs)).pairs[0]!.status, 'noop');
  // Neither key: nothing to do, reported as blocked.
  const none = await planRekey(new FakeDb().store(), pairs);
  assert.equal(none.pairs[0]!.status, 'blocked');
});

test('args: strict flags, --apply needs --expect, pair validation', () => {
  assert.equal(parseRekeyArgs([]).pairs.length, 11);
  assert.equal(parseRekeyArgs([]).apply, false);
  assert.deepEqual(parseRekeyArgs(['--pairs', 'a:b:c=a:b:d', '--apply', '--expect', '3']), {
    pairs: [{ oldKey: 'a:b:c', newKey: 'a:b:d' }],
    apply: true,
    expect: 3,
  });
  assert.throws(() => parseRekeyArgs(['--apply']), /--apply needs --expect/);
  assert.throws(() => parseRekeyArgs(['--expect', 'x']), /whole number/);
  assert.throws(() => parseRekeyArgs(['--apply', '--apply', '--expect', '1']), /repeated/);
  assert.throws(() => parseRekeyArgs(['--pairs=a']), /unknown or malformed/);
  assert.throws(() => parseRekeyArgs(['--pairs', 'a:b:c']), /old_key=new_key/);
  assert.throws(() => parseRekeyArgs(['--pairs', 'a:b=a:b:d']), /not a model_key/);
  assert.throws(() => parseRekeyArgs(['--pairs', 'a:b:c=a:b:c']), /same/);
  assert.throws(() => parseRekeyArgs(['--pairs', 'a:b:c=a:b:d,a:b:c=a:b:e']), /repeated/);
  assert.throws(() => parseRekeyArgs(['--pairs', 'a:b:c=a:b:d,a:b:d=a:b:e']), /chained/);
});

const LG_PAIR = [{ oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' }];

async function blockedReason(db: FakeDb, pairs = LG_PAIR): Promise<string> {
  const plan = await planRekey(db.store(), pairs);
  assert.equal(plan.pairs[0]!.status, 'blocked', plan.pairs[0]!.reason ?? '');
  await assert.rejects(runRekey(db.store(), { pairs, apply: true, expect: plan.rows }), /blocked/);
  assert.equal(db.writes.length, 0);
  return plan.pairs[0]!.reason!;
}

test('P1-1: price alerts that would collide on (master, fingerprint) block the merge', async () => {
  const db = new FakeDb();
  db.addMaster('lg:as60ghwg0:unknown', { fingerprints: ['fp-a', 'fp-b'] });
  db.addMaster('lg:as60ghwg0abae:unknown', { fingerprints: ['fp-b', 'fp-c'] });
  assert.match(await blockedReason(db), /1 price alert\(s\) would collide/);
  // Without a shared fingerprint the move goes through.
  const ok = new FakeDb();
  const target = ok.addMaster('lg:as60ghwg0:unknown', { fingerprints: ['fp-a'] });
  ok.addMaster('lg:as60ghwg0abae:unknown', { fingerprints: ['fp-c'] });
  const plan = await planRekey(ok.store(), LG_PAIR);
  await runRekey(ok.store(), { pairs: LG_PAIR, apply: true, expect: plan.rows });
  assert.equal(ok.alerts.filter(a => a.master_product_id === target.id).length, 2);
});

test('P1-2: the old Item previous_slugs move to the survivor too', async () => {
  const db = new FakeDb();
  db.addMaster('lg:as60ghwg0:unknown', { listings: 1, itemMeta: { previous_slugs: ['lg-keep'] } });
  db.addMaster('lg:as60ghwg0abae:unknown', {
    listings: 1,
    itemMeta: { previous_slugs: ['lg-older', 'lg-oldest'] },
  });
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  await runRekey(store, { pairs: LG_PAIR, apply: true, expect: plan.rows });
  assert.deepEqual(db.item('lg:as60ghwg0').metadata?.previous_slugs, [
    'lg-keep',
    'lg-as60ghwg0abae',
    'lg-older',
    'lg-oldest',
  ]);
});

test('P1-3: an old Item with a sibling master blocks both rename and merge', async () => {
  const merge = new FakeDb();
  merge.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const oldMaster = merge.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  merge.addSibling(oldMaster, 'lg:as60ghwg0abae:white');
  assert.match(await blockedReason(merge), /has 1 other master\(s\)/);

  const rename = new FakeDb();
  const old = rename.addMaster('samsung:55u8500h:unknown', { listings: 1 });
  rename.addSibling(old, 'samsung:55u8500h:black');
  const pairs = [{ oldKey: 'samsung:55u8500h:unknown', newKey: 'samsung:ua55u8500h:unknown' }];
  assert.match(await blockedReason(rename, pairs), /has 1 other master\(s\)/);
});

test('P2-4: an unpublished survivor master or Item blocks the pair', async () => {
  const draftMaster = new FakeDb();
  const target = draftMaster.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  draftMaster.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  draftMaster.masters = draftMaster.masters.map(m =>
    m.id === target.id ? { ...m, status: 'draft' } : m
  );
  assert.match(await blockedReason(draftMaster), /must both be published/);

  const draftItem = new FakeDb();
  draftItem.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  draftItem.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  draftItem.items = draftItem.items.map(i =>
    i.item_key === 'lg:as60ghwg0' ? { ...i, status: 'draft' } : i
  );
  assert.match(await blockedReason(draftItem), /must both be published/);
});

test('P2-5: manual listings block the merge; a trigger that undoes the move aborts it', async () => {
  const db = new FakeDb();
  db.addMaster('lg:as60ghwg0:unknown');
  db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1, manualListings: 1 });
  assert.match(await blockedReason(db), /1 listing\(s\) have variant_source 'manual'/);

  // Planning saw none, but the trigger puts one back during the move: abort before archiving.
  const late = new FakeDb();
  late.addMaster('lg:as60ghwg0:unknown');
  const old = late.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  late.listings[0]!.variant_source = 'manual';
  const store = { ...late.store(), countManualListings: async () => 0 };
  const plan = await planRekey(store, LG_PAIR);
  await assert.rejects(
    runRekey(store, { pairs: LG_PAIR, apply: true, expect: plan.rows }),
    /1 listing\(s\) stayed on the old master/
  );
  assert.equal(late.master('lg:as60ghwg0abae:unknown').status, 'published');
  assert.equal(late.listings[0]!.cluster_id, old.id);
});

test('P2-7: apply without expect throws in runRekey itself', async () => {
  const db = new FakeDb();
  db.addMaster('samsung:55u8500h:unknown');
  const pairs = [{ oldKey: 'samsung:55u8500h:unknown', newKey: 'samsung:ua55u8500h:unknown' }];
  await assert.rejects(runRekey(db.store(), { pairs, apply: true }), /apply needs expect/);
  assert.equal(db.writes.length, 0);
});

test('P2-8: a slug already claimed elsewhere blocks the pair', async () => {
  const held = new FakeDb();
  held.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  held.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  held.addMaster('lg:other:unknown', { itemMeta: { previous_slugs: ['lg-as60ghwg0abae'] } });
  assert.match(await blockedReason(held), /already in previous_slugs of published Item lg:other/);

  const taken = new FakeDb();
  taken.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const oldMaster = taken.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  const stray = taken.addMaster('lg:stray:unknown');
  // The old master's own slug differs from its key stem; another published master owns the stem.
  taken.masters = taken.masters.map(m =>
    m.id === oldMaster.id
      ? { ...m, slug: 'lg-custom-old' }
      : m.id === stray.id
        ? { ...m, slug: 'lg-as60ghwg0abae' }
        : m
  );
  assert.match(await blockedReason(taken), /slug of published master lg:stray:unknown/);
});

test('P2-9: rows a merge does not move block it', async () => {
  const cases: Array<[string, Partial<RekeyReferences>, RegExp]> = [
    ['place_details', { placeDetails: 2 }, /2 place_details/],
    ['item reviews', { itemReviews: 3 }, /3 Item-direct review\(s\)/],
  ];
  for (const [label, refs, pattern] of cases) {
    const db = new FakeDb();
    db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
    const old = db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
    db.masterRefs.set(old.id, refs);
    assert.match(await blockedReason(db), pattern, label);
  }
  // Derived data (product_points, review_points) is recomputed: it does not block.
  const derived = new FakeDb();
  derived.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const old = derived.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  derived.masterRefs.set(old.id, { productPoints: 4, reviewPoints: 2 });
  assert.equal((await planRekey(derived.store(), LG_PAIR)).pairs[0]!.status, 'merge');
});

test('P3: previous_slugs changed by another writer after the plan stops the write', async () => {
  const db = new FakeDb();
  db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  const store = db.store();
  const survivor = db.item('lg:as60ghwg0');
  const plan = await planRekey(store, LG_PAIR);
  // Another writer touches previous_slugs between the plan and the write.
  const racing: RekeyStore = {
    ...store,
    updateItem: async (...args) => {
      Object.assign(survivor, { metadata: { previous_slugs: ['someone-elses'] } });
      return store.updateItem(...args);
    },
  };
  await assert.rejects(
    runRekey(racing, { pairs: LG_PAIR, apply: true, expect: plan.rows }),
    /item_previous_slugs changed 0 row\(s\), not 1/
  );
  assert.deepEqual(survivor.metadata?.previous_slugs, ['someone-elses']);
});

test('listings on the old Item without a cluster_id block the merge (archiving would hide them)', async () => {
  const db = new FakeDb();
  db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const old = db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  db.listings.push({
    id: 'orphan',
    cluster_id: null,
    item_id: old.item_id,
    variant_source: 'auto',
  });
  assert.match(await blockedReason(db), /1 listing\(s\) outside the old master/);
  // Once the orphan is attached to the master, the same pair plans normally.
  db.listings.find(l => l.id === 'orphan')!.cluster_id = old.id;
  assert.equal((await planRekey(db.store(), LG_PAIR)).pairs[0]!.status, 'merge');
});

test('Item-level rows are not checked when the old and surviving master share one Item', async () => {
  const db = new FakeDb();
  const target = db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const old = db.addSibling(target, 'lg:as60ghwg0abae:unknown');
  db.itemRefs.set(target.item_id!, { itemReviews: 5, itemRelations: 2 });
  const plan = await planRekey(db.store(), LG_PAIR);
  assert.equal(plan.pairs[0]!.status, 'merge', plan.pairs[0]!.reason ?? '');
  assert.equal(old.item_id, target.item_id);
});

/* ------------------------------------------------------------------------------------------ */
/* DOS/Rate#2460: pre-apply snapshot and --revert                                             */
/* ------------------------------------------------------------------------------------------ */

const RENAME_PAIR = [{ oldKey: 'philips:ac0650-10:unknown', newKey: 'philips:ac0650:unknown' }];
const MERGE_PAIR = [{ oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' }];

function mergeFixture(): FakeDb {
  const db = new FakeDb();
  db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  db.addMaster('lg:as60ghwg0abae:unknown', {
    listings: 2,
    alerts: 2,
    itemMeta: { previous_slugs: ['lg-as60-old'], other: 'kept' },
  });
  return db;
}

test('#2460 snapshot of a merge: ids that move, prior statuses, keys, slugs, previous_slugs', async () => {
  const db = mergeFixture();
  const store = db.store();
  const plan = await planRekey(store, MERGE_PAIR);
  const oldMaster = db.master('lg:as60ghwg0abae:unknown');
  const survivor = db.master('lg:as60ghwg0:unknown');
  const oldItem = db.item('lg:as60ghwg0abae');
  const listingIds = db.listings.filter(l => l.cluster_id === oldMaster.id).map(l => l.id);
  const alertIds = db.alerts.filter(a => a.master_product_id === oldMaster.id).map(a => a.id);

  const snapshot = await buildRekeySnapshot(store, plan, new Date('2026-12-03T10:15:00.000Z'));
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.createdAt, '2026-12-03T10:15:00.000Z');
  assert.equal(snapshot.plannedRows, plan.rows);
  assert.equal(snapshot.pairs.length, 1);
  const pair = snapshot.pairs[0]!;
  assert.deepEqual(
    pair.listings,
    listingIds.map(id => ({ id, cluster_id: oldMaster.id, item_id: oldItem.id }))
  );
  assert.deepEqual(
    pair.alerts,
    alertIds.map(id => ({ id, master_product_id: oldMaster.id }))
  );
  const snapOld = pair.masters.find(m => m.id === oldMaster.id)!;
  assert.deepEqual(
    { key: snapOld.model_key, slug: snapOld.slug, status: snapOld.status },
    { key: 'lg:as60ghwg0abae:unknown', slug: 'lg-as60ghwg0abae', status: 'published' }
  );
  assert.equal(pair.masters.find(m => m.id === survivor.id)!.status, 'published');
  const snapOldItem = pair.items.find(i => i.id === oldItem.id)!;
  assert.deepEqual(
    {
      key: snapOldItem.item_key,
      slug: snapOldItem.slug,
      status: snapOldItem.status,
      previous: snapOldItem.previous_slugs,
    },
    {
      key: 'lg:as60ghwg0abae',
      slug: 'lg-as60ghwg0abae',
      status: 'published',
      previous: ['lg-as60-old'],
    }
  );
  // Survivor Item is in the snapshot too, with its previous_slugs before the write (none).
  assert.deepEqual(pair.items.find(i => i.id === survivor.item_id)!.previous_slugs, []);
  assert.deepEqual(pair.steps, plan.pairs[0]!.steps);
});

test('#2460 snapshot of a rename: no listings or alerts move, keys and slugs are recorded', async () => {
  const db = new FakeDb();
  db.addMaster('philips:ac0650-10:unknown', { listings: 4, itemMeta: { previous_slugs: ['x'] } });
  const store = db.store();
  const plan = await planRekey(store, RENAME_PAIR);
  const snapshot = await buildRekeySnapshot(store, plan);
  const pair = snapshot.pairs[0]!;
  assert.equal(pair.status, 'rename');
  assert.deepEqual(pair.listings, []);
  assert.deepEqual(pair.alerts, []);
  assert.equal(pair.masters.length, 1);
  assert.equal(pair.masters[0]!.model_key, 'philips:ac0650-10:unknown');
  assert.equal(pair.items[0]!.item_key, 'philips:ac0650-10');
  assert.deepEqual(pair.items[0]!.previous_slugs, ['x']);
});

test('#2460 apply writes the snapshot first and returns its path', async () => {
  const db = mergeFixture();
  const store = db.store();
  const plan = await planRekey(store, MERGE_PAIR);
  const order: string[] = [];
  const result = await runRekeyWithDeps(
    {
      ...store,
      updateItem: async (...a) => {
        order.push('write');
        return store.updateItem(...a);
      },
    },
    { pairs: MERGE_PAIR, apply: true, expect: plan.rows },
    {
      writeSnapshot: async snapshot => {
        order.push('snapshot');
        assert.equal(db.writes.length, 0, 'no row may change before the snapshot exists');
        assert.equal(snapshot.plannedRows, plan.rows);
        return '/tmp/rekey-x.json';
      },
    }
  );
  assert.equal(result.snapshotPath, '/tmp/rekey-x.json');
  assert.equal(order[0], 'snapshot');
  assert.ok(order.includes('write'));
});

test('#2460 a snapshot that cannot be written aborts the apply before any write', async () => {
  const db = mergeFixture();
  const store = db.store();
  const plan = await planRekey(store, MERGE_PAIR);
  await assert.rejects(
    runRekeyWithDeps(
      store,
      { pairs: MERGE_PAIR, apply: true, expect: plan.rows },
      {
        writeSnapshot: async () => {
          throw new Error('ENOSPC: no space left on device');
        },
      }
    ),
    /snapshot could not be written, nothing changed: ENOSPC/
  );
  assert.deepEqual(db.writes, []);
  // No writer at all is the same: an apply without a snapshot never starts.
  await assert.rejects(
    runRekeyWithDeps(store, { pairs: MERGE_PAIR, apply: true, expect: plan.rows }),
    /apply needs a snapshot writer/
  );
  assert.deepEqual(db.writes, []);
});

test('#2460 a dry run writes no snapshot', async () => {
  const db = mergeFixture();
  let called = false;
  const result = await runRekeyWithDeps(
    db.store(),
    { pairs: MERGE_PAIR, apply: false },
    {
      writeSnapshot: async () => {
        called = true;
        return 'never';
      },
    }
  );
  assert.equal(called, false);
  assert.equal(result.snapshotPath, undefined);
});

test('#2460 a plan that writes no rows needs no snapshot', async () => {
  const db = new FakeDb();
  db.addMaster('philips:ac0650:unknown', {
    listings: 1,
    itemMeta: { previous_slugs: ['philips-ac0650-10'] },
  });
  const result = await runRekeyWithDeps(
    db.store(),
    { pairs: RENAME_PAIR, apply: true, expect: 0 },
    {
      writeSnapshot: async () => {
        throw new Error('must not be called');
      },
    }
  );
  assert.equal(result.plan.rows, 0);
  assert.equal(result.snapshotPath, undefined);
});

test('#2460 listing counts that drift after the plan abort the snapshot (and the run)', async () => {
  const db = mergeFixture();
  const store = db.store();
  const plan = await planRekey(store, MERGE_PAIR);
  const oldId = db.master('lg:as60ghwg0abae:unknown').id;
  const drifted: RekeyStore = {
    ...store,
    listListings: async id => [
      ...(await store.listListings(id)),
      { id: 'late-listing', cluster_id: oldId, item_id: null },
    ],
  };
  await assert.rejects(
    runRekeyWithDeps(
      drifted,
      { pairs: MERGE_PAIR, apply: true, expect: plan.rows },
      { writeSnapshot: memoryWriter }
    ),
    /snapshot could not be written, nothing changed: snapshot: 3 listing\(s\)/
  );
  assert.deepEqual(db.writes, []);
});

test('#2460 file writer: creates the folder, reads back, never overwrites', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rekey-2460-'));
  try {
    const db = mergeFixture();
    const plan = await planRekey(db.store(), MERGE_PAIR);
    const snapshot = await buildRekeySnapshot(
      db.store(),
      plan,
      new Date('2026-12-03T10:15:00.123Z')
    );
    const target = path.join(dir, 'nested', 'purge-backup');
    const write = createFileSnapshotWriter(target);
    const file = await write(snapshot);
    assert.equal(path.basename(file), 'rekey-2026-12-03T10-15-00-123Z.json');
    assert.deepEqual(
      JSON.parse(await readFile(file, 'utf8')),
      JSON.parse(JSON.stringify(snapshot))
    );
    assert.deepEqual(await readdir(target), ['rekey-2026-12-03T10-15-00-123Z.json']);
    await assert.rejects(write(snapshot), /EEXIST/);
    // A folder that cannot exist (a file sits where it must go) is a failed write.
    const blocker = path.join(dir, 'blocker');
    await writeFile(blocker, 'x');
    await assert.rejects(createFileSnapshotWriter(path.join(blocker, 'sub'))(snapshot));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('#2460 revert plan of a merge: reverse order, ids, prior statuses; writes nothing', async () => {
  const db = mergeFixture();
  const store = db.store();
  const plan = await planRekey(store, MERGE_PAIR);
  await runRekey(store, { pairs: MERGE_PAIR, apply: true, expect: plan.rows });
  const snapshot = memorySnapshots[memorySnapshots.length - 1]!;
  const writesBefore = db.writes.length;
  const revert = buildRevertPlan(parseRekeySnapshot(JSON.parse(JSON.stringify(snapshot))));
  assert.equal(db.writes.length, writesBefore);
  const text = formatRevertPlan(revert, snapshot);
  const oldMaster = db.master('lg:as60ghwg0abae:unknown');
  const survivor = db.master('lg:as60ghwg0:unknown');
  const lines = text.split('\n').slice(2, -1);
  // Reverse of: previous_slugs, listings, alerts, archive master, archive item, refresh.
  assert.deepEqual(
    lines.map(l => l.trim().split(/[ (:]/)[0]),
    ['refresh_master_market_stats', 'items', 'master_products', 'price_alerts', 'products', 'items']
  );
  assert.match(lines[1]!, /lg:as60ghwg0abae: status archived -> published/);
  assert.match(
    lines[2]!,
    /lg:as60ghwg0abae:unknown: status archived -> published; metadata\.rekeyed_into removed/
  );
  assert.ok(lines[3]!.includes(`2 alert(s) master_product_id ${survivor.id} -> ${oldMaster.id}`));
  assert.ok(lines[4]!.includes('2 listing(s) back to their snapshot cluster_id/item_id'));
  assert.ok(lines[4]!.includes(`"cluster_id":"${oldMaster.id}"`));
  assert.match(lines[5]!, /previous_slugs \["lg-as60ghwg0abae","lg-as60-old"\] -> \[\]/);
  assert.match(text, /rows a revert would write: 7/);
});

test('#2460 revert plan of a rename restores key, slug, previous_slugs and drops the marker', async () => {
  const db = new FakeDb();
  db.addMaster('philips:ac0650-10:unknown', { listings: 1, itemMeta: { previous_slugs: ['x'] } });
  const store = db.store();
  const plan = await planRekey(store, RENAME_PAIR);
  const snapshot = await buildRekeySnapshot(store, plan);
  const revert = buildRevertPlan(snapshot);
  const text = formatRevertPlan(revert);
  assert.match(
    text,
    /master_products\(.*\): model_key philips:ac0650:unknown -> philips:ac0650-10:unknown; slug philips-ac0650 -> philips-ac0650-10; metadata\.rekeyed_from removed/
  );
  assert.match(
    text,
    /item_key philips:ac0650 -> philips:ac0650-10; slug philips-ac0650 -> philips-ac0650-10; previous_slugs \["x","philips-ac0650-10"\] -> \["x"\]/
  );
  // Reverse order: master back first, then the Item.
  assert.ok(text.indexOf('master_products(') < text.indexOf('items('));
  assert.match(text, /rows a revert would write: 2/);
});

test('#2460 snapshot parse rejects files that are not re-key snapshots', () => {
  assert.throws(() => parseRekeySnapshot(null), /not a re-key snapshot/);
  assert.throws(() => parseRekeySnapshot({ version: 2 }), /not a re-key snapshot/);
  const head = { version: 1, issue: 'DOS/Rate#2460', createdAt: '2026-12-03T10:00:00Z' };
  assert.throws(
    () => parseRekeySnapshot({ ...head, plannedRows: 1, pairs: [{}] }),
    /pairs\[0\] is malformed/
  );
  assert.throws(
    () => parseRekeySnapshot({ ...head, createdAt: 'yesterday', plannedRows: 1, pairs: [] }),
    /createdAt is not a date/
  );
  assert.throws(
    () => parseRekeySnapshot({ ...head, plannedRows: -1, pairs: [] }),
    /plannedRows is not a whole number/
  );
});

test('#2460 snapshot parse rejects unknown step kinds and malformed entries', async () => {
  const db = mergeFixture();
  const store = db.store();
  const snapshot = await buildRekeySnapshot(store, await planRekey(store, MERGE_PAIR));
  // A loosely typed copy the test corrupts on purpose.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const clone = (): any => JSON.parse(JSON.stringify(snapshot));
  assert.doesNotThrow(() => parseRekeySnapshot(clone()));

  const unknownKind = clone();
  unknownKind.pairs[0].steps[0] = { kind: 'delete_everything', rows: 1 };
  assert.throws(
    () => parseRekeySnapshot(unknownKind),
    /steps\[0\] has an unknown kind "delete_everything"/
  );

  const noKind = clone();
  delete noKind.pairs[0].steps[0].kind;
  assert.throws(() => parseRekeySnapshot(noKind), /unknown kind undefined/);

  const badField = clone();
  const move = badField.pairs[0].steps.find((x: { kind: string }) => x.kind === 'move_listings');
  move.toItemId = 42;
  assert.throws(() => parseRekeySnapshot(badField), /\(move_listings\) has a bad toItemId/);

  const badRows = clone();
  badRows.pairs[0].steps[0].rows = 'many';
  assert.throws(() => parseRekeySnapshot(badRows), /has a bad rows/);

  const badSlugs = clone();
  const prev = badSlugs.pairs[0].steps.find(
    (x: { kind: string }) => x.kind === 'item_previous_slugs'
  );
  prev.previousSlugsAfter = ['ok', 7];
  assert.throws(() => parseRekeySnapshot(badSlugs), /bad previousSlugsAfter/);

  for (const [list, patch, message] of [
    ['masters', { id: 5 }, /masters\[0\] is malformed/],
    ['items', { previous_slugs: 'x' }, /items\[0\] is malformed/],
    ['listings', { cluster_id: 3 }, /listings\[0\] is malformed/],
    ['alerts', { master_product_id: null }, /alerts\[0\] is malformed/],
  ] as const) {
    const bad = clone();
    Object.assign(bad.pairs[0][list][0], patch);
    assert.throws(() => parseRekeySnapshot(bad), message);
  }
  const badStatus = clone();
  badStatus.pairs[0].status = 'obliterate';
  assert.throws(() => parseRekeySnapshot(badStatus), /pairs\[0\] is malformed/);
});

test('#2460 the snapshot path is announced right after it is written, before any row write', async () => {
  const db = mergeFixture();
  const store = db.store();
  const plan = await planRekey(store, MERGE_PAIR);
  const lines: string[] = [];
  await runRekeyWithDeps(
    store,
    { pairs: MERGE_PAIR, apply: true, expect: plan.rows },
    {
      writeSnapshot: async () => '/x/purge-backup/rekey-1.json',
      announce: line => {
        assert.equal(db.writes.length, 0, 'announced before the first write');
        lines.push(line);
      },
    }
  );
  assert.deepEqual(lines, ['snapshot: /x/purge-backup/rekey-1.json']);
});

test('#2460 args: --revert stands alone, --snapshot-dir needs --apply', () => {
  assert.deepEqual(parseRekeyArgs(['--revert', 'purge-backup/rekey-x.json']), {
    pairs: [],
    apply: false,
    revert: 'purge-backup/rekey-x.json',
  });
  assert.throws(() => parseRekeyArgs(['--revert', 'a.json', '--apply']), /takes no other flag/);
  assert.throws(
    () => parseRekeyArgs(['--revert', 'a.json', '--pairs', 'a:b:c=a:b:d']),
    /takes no other flag/
  );
  assert.throws(() => parseRekeyArgs(['--revert']), /needs a value/);
  assert.throws(() => parseRekeyArgs(['--snapshot-dir', 'x']), /only goes with --apply/);
  assert.equal(
    parseRekeyArgs(['--apply', '--expect', '3', '--snapshot-dir', 'out']).snapshotDir,
    'out'
  );
});

test('DOS/Rate#2533: --place-duplicates merges a duplicate place whose place_details stay on the archived master', async () => {
  const db = new FakeDb();
  const survivor = db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const old = db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  db.masterRefs.set(survivor.id, { placeDetails: 1 });
  db.masterRefs.set(old.id, { placeDetails: 1 });
  // Without the flag the pair stays blocked.
  assert.match(await blockedReason(db), /1 place_details/);
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR, { allowPlaceDuplicates: true });
  assert.equal(plan.pairs[0]!.status, 'merge');
  await runRekey(store, { pairs: LG_PAIR, apply: true, expect: plan.rows, placeDuplicates: true });
  assert.equal(db.master('lg:as60ghwg0abae:unknown').status, 'archived');
  assert.deepEqual(db.item('lg:as60ghwg0').metadata?.previous_slugs, ['lg-as60ghwg0abae']);
  // The archived master keeps its place_details reference and nothing is deleted.
  assert.equal(db.masterRefs.get(old.id)?.placeDetails, 1);
  assert.equal(db.masters.length, 2);
});

test('DOS/Rate#2533: --place-duplicates still blocks when the survivor has no place_details', async () => {
  const db = new FakeDb();
  db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const old = db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  db.masterRefs.set(old.id, { placeDetails: 1 });
  const plan = await planRekey(db.store(), LG_PAIR, { allowPlaceDuplicates: true });
  assert.equal(plan.pairs[0]!.status, 'blocked');
  assert.match(plan.pairs[0]!.reason!, /surviving master has no place_details/);
  // The flag does not unblock other references.
  const other = new FakeDb();
  const s = other.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const o = other.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  other.masterRefs.set(s.id, { placeDetails: 1 });
  other.masterRefs.set(o.id, { placeDetails: 1, itemRelations: 0 });
  other.itemRefs.set(o.item_id!, { itemReviews: 2 });
  const blocked = await planRekey(other.store(), LG_PAIR, {
    allowPlaceDuplicates: true,
  });
  assert.match(blocked.pairs[0]!.reason!, /2 Item-direct review\(s\)/);
});

test('DOS/Rate#2533: parseRekeyArgs reads --place-duplicates strictly', () => {
  const base = ['--pairs', 'a:b:c=d:e:f'];
  assert.equal(parseRekeyArgs(base).placeDuplicates, undefined);
  assert.equal(parseRekeyArgs([...base, '--place-duplicates']).placeDuplicates, true);
  assert.throws(
    () => parseRekeyArgs([...base, '--place-duplicates', '--place-duplicates']),
    /repeated/
  );
});

test('DOS/Rate#2612: trimOuterDashes and slugStemFromKey match parity and stay linear on 50k adversarial inputs', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['', ''],
    ['-', ''],
    ['---', ''],
    ['abc', 'abc'],
    ['-abc', 'abc'],
    ['abc-', 'abc'],
    ['---abc---', 'abc'],
    ['--a--b--', 'a--b'],
    ['a-b-c', 'a-b-c'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(trimOuterDashes(input), expected);
  }

  assert.equal(slugStemFromKey('samsung:55u8500h:unknown'), 'samsung-55u8500h');
  assert.equal(slugStemFromKey('---Brand---:---Model_Name---:v1'), 'brand-------model-name');
  assert.equal(slugStemFromKey('---:---:---'), '');
  assert.equal(slugStemFromKey('lg:as60ghwg0.abae:unknown'), 'lg-as60ghwg0-abae');
  assert.equal(slugStemFromKey(['LG', 'AS60GHWG0.ABAE', 'unknown'].join(':')), 'lg-as60ghwg0-abae');

  const adversarialInputs = [
    `x${'-'.repeat(50_000)}!`,
    `${'-'.repeat(50_000)}!`,
    '-'.repeat(50_000),
  ];
  for (const input of adversarialInputs) {
    const trimmed = trimOuterDashes(input);
    const modelKey = `${input}:${input}:unknown`;
    const stem = slugStemFromKey(modelKey);
    // DOS/Rate#3510: judged by growth (the input shrinks with count), not a millisecond budget.
    assertLinearTime(
      `trimOuterDashes on ${input.length} chars`,
      count => {
        const shrunk = shrink(input, count, 50_000);
        return () => trimOuterDashes(shrunk);
      },
      50_000,
      REDOS_LINEAR_OPTIONS
    );
    assertLinearTime(
      `slugStemFromKey on ${input.length} chars`,
      count => {
        const shrunk = shrink(input, count, 50_000);
        const key = `${shrunk}:${shrunk}:unknown`;
        return () => slugStemFromKey(key);
      },
      50_000,
      REDOS_LINEAR_OPTIONS
    );

    if (input === '-'.repeat(50_000)) {
      assert.equal(trimmed, '');
      assert.equal(stem, '');
    } else if (input.startsWith('x')) {
      assert.equal(trimmed, input);
      assert.equal(stem, `x${'-'.repeat(50_002)}x`);
    } else {
      assert.equal(trimmed, '!');
      assert.equal(stem, '');
    }
  }
});

/* DOS/Rate#3031: several pairs that share a new key in one run. */

const AQUA_NEW = 'aqua:aqr-t160fa:unknown';
const AQUA_PAIRS = ['ps', 'bs', 'gg'].map(suffix => ({
  oldKey: `aqua:aqr-t160fa${suffix}:unknown`,
  newKey: AQUA_NEW,
}));

function aquaFixture(): FakeDb {
  const db = new FakeDb();
  for (const pair of AQUA_PAIRS) db.addMaster(pair.oldKey, { listings: 2 });
  return db;
}

test('three pairs to one absent new key are all blocked, not three renames', async () => {
  const db = aquaFixture();
  const plan = await planRekey(db.store(), AQUA_PAIRS);
  assert.deepEqual(
    plan.pairs.map(p => p.status),
    ['blocked', 'blocked', 'blocked']
  );
  assert.equal(plan.rows, 0);
  for (const p of plan.pairs) {
    assert.deepEqual(p.steps, []);
    assert.match(
      p.reason ?? '',
      /3 pairs \(.*\) rename to the same .*master key aqua:aqr-t160fa:unknown/
    );
    assert.equal(p.listings, 2);
    assert.match(p.reason ?? '', /none of them has yet/);
    assert.equal((p.reason ?? '').split('; ').length, 1);
    assert.match(p.reason ?? '', /aqr-t160faps.*aqr-t160fabs.*aqr-t160fagg/);
    assert.match(p.reason ?? '', /first run.*later run/);
  }
  assert.match(formatRekeyPlan(plan), /blocked 3\)/);
  await assert.rejects(
    runRekey(db.store(), { pairs: AQUA_PAIRS, apply: true, expect: plan.rows }),
    /3 pair\(s\) blocked, nothing written/
  );
  assert.equal(db.writes.length, 0);
});

test('the order of the pairs does not change which are blocked', async () => {
  const forward = await planRekey(aquaFixture().store(), AQUA_PAIRS);
  const reversed = await planRekey(aquaFixture().store(), [...AQUA_PAIRS].reverse());
  assert.deepEqual(
    forward.pairs.map(p => p.status),
    ['blocked', 'blocked', 'blocked']
  );
  assert.deepEqual(
    reversed.pairs.map(p => p.status),
    ['blocked', 'blocked', 'blocked']
  );
  assert.deepEqual(
    reversed.pairs.map(p => p.pair.oldKey).sort(),
    AQUA_PAIRS.map(p => p.oldKey).sort()
  );
});

test('two pairs to one existing new key are two merges', async () => {
  const db = new FakeDb();
  db.addMaster(AQUA_NEW, { listings: 1 });
  db.addMaster(AQUA_PAIRS[0]!.oldKey, { listings: 2 });
  db.addMaster(AQUA_PAIRS[1]!.oldKey, { listings: 3 });
  const pairs = AQUA_PAIRS.slice(0, 2);
  const store = db.store();
  const plan = await planRekey(store, pairs);
  assert.deepEqual(
    plan.pairs.map(p => p.status),
    ['merge', 'merge']
  );
  assert.equal(plan.blocked.length, 0);
  await runRekey(store, { pairs, apply: true, expect: plan.rows });
  assert.equal(db.writes.length > 0, true);
  assert.deepEqual(db.item('aqua:aqr-t160fa').metadata?.previous_slugs, [
    'aqua-aqr-t160faps',
    'aqua-aqr-t160fabs',
  ]);
});

test('unrelated pairs in the same run are planned as before; only the shared ones block', async () => {
  const db = aquaFixture();
  db.addMaster('philips:ac0650-10:unknown', { listings: 1 });
  db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  const unrelated = [
    { oldKey: 'philips:ac0650-10:unknown', newKey: 'philips:ac0650:unknown' },
    { oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' },
  ];
  const pairs = [AQUA_PAIRS[0]!, unrelated[0]!, AQUA_PAIRS[1]!, unrelated[1]!, AQUA_PAIRS[2]!];
  const plan = await planRekey(db.store(), pairs);
  assert.deepEqual(
    plan.pairs.map(p => p.status),
    ['blocked', 'rename', 'blocked', 'merge', 'blocked']
  );
  assert.equal(plan.blocked.length, 3);
  await assert.rejects(runRekey(db.store(), { pairs, apply: true, expect: plan.rows }), /blocked/);
  assert.equal(db.writes.length, 0);
});

test('two runs: rename one, then the rest merge into it', async () => {
  const db = aquaFixture();
  const store = db.store();
  const first = [AQUA_PAIRS[0]!];
  const firstPlan = await planRekey(store, first);
  assert.equal(firstPlan.pairs[0]!.status, 'rename');
  await runRekey(store, { pairs: first, apply: true, expect: firstPlan.rows });
  const rest = AQUA_PAIRS.slice(1);
  const restPlan = await planRekey(store, rest);
  assert.deepEqual(
    restPlan.pairs.map(p => p.status),
    ['merge', 'merge']
  );
  await runRekey(store, { pairs: rest, apply: true, expect: restPlan.rows });
  assert.equal(db.master(AQUA_NEW).slug, 'aqua-aqr-t160fa');
  assert.equal(db.master('aqua:aqr-t160fabs:unknown').status, 'archived');
  assert.equal(db.master('aqua:aqr-t160fagg:unknown').status, 'archived');
});

test('different new keys on one Item still collide on the Item key and the master slug', async () => {
  const db = new FakeDb();
  db.addMaster('aqua:aqr-t160faps:unknown', { listings: 1 });
  db.addMaster('aqua:aqr-t160fabs:unknown', { listings: 1 });
  const pairs = [
    { oldKey: 'aqua:aqr-t160faps:unknown', newKey: 'aqua:aqr-t160fa:unknown' },
    { oldKey: 'aqua:aqr-t160fabs:unknown', newKey: 'aqua:aqr-t160fa:other' },
  ];
  const plan = await planRekey(db.store(), pairs);
  assert.deepEqual(
    plan.pairs.map(p => p.status),
    ['blocked', 'blocked']
  );
  assert.match(plan.pairs[0]!.reason ?? '', /Item key aqua:aqr-t160fa/);
  assert.match(plan.pairs[0]!.reason ?? '', /master slug aqua-aqr-t160fa/);
});

test('validateRekeyPairs accepts a shared new key: the plan decides by what exists', () => {
  assert.doesNotThrow(() => validateRekeyPairs(AQUA_PAIRS));
  assert.throws(
    () => validateRekeyPairs([AQUA_PAIRS[0]!, { ...AQUA_PAIRS[0]!, newKey: 'aqua:x:unknown' }]),
    /old key repeated/
  );
});

test('siblings that keep the Item key are not blocked for sharing that Item', async () => {
  const db = new FakeDb();
  const a = db.addMaster('x:foo:a', { listings: 1 });
  db.addSibling(a, 'x:foo:b');
  const pairs = [{ oldKey: 'x:foo:a', newKey: 'x:foo:c' }];
  const plan = await planRekey(db.store(), pairs);
  assert.deepEqual(
    plan.pairs.map(p => p.status),
    ['rename']
  );
});

/** The two re-keys of DOS/Rate#3026: the surviving Samsung Galaxy Watch masters take the size. */
const SAMSUNG_WATCH_PAIRS = [
  { oldKey: 'samsung:galaxy-watch8:32gb', newKey: 'samsung:galaxy-watch8-44mm:32gb' },
  { oldKey: 'samsung:galaxy-watch9:32gb', newKey: 'samsung:galaxy-watch9-40mm:32gb' },
] as const;

test('#3026: the two Samsung Galaxy Watch masters plan as rename 2, merge 0, blocked 0', async () => {
  const db = new FakeDb();
  db.addMaster('samsung:galaxy-watch8:32gb', { listings: 7 });
  db.addMaster('samsung:galaxy-watch9:32gb', { listings: 6 });
  const store = db.store();
  const plan = await planRekey(store, SAMSUNG_WATCH_PAIRS);
  assert.deepEqual(
    plan.pairs.map(p => p.status),
    ['rename', 'rename']
  );
  assert.equal(plan.blocked.length, 0);
  // Item rename and master rename per pair.
  assert.equal(plan.rows, 4);
  await runRekey(store, { pairs: SAMSUNG_WATCH_PAIRS, apply: true, expect: 4 });
  const w8 = db.item('samsung:galaxy-watch8-44mm');
  assert.equal(w8.slug, 'samsung-galaxy-watch8-44mm');
  assert.deepEqual(w8.metadata?.previous_slugs, ['samsung-galaxy-watch8']);
  const w9 = db.item('samsung:galaxy-watch9-40mm');
  assert.equal(w9.slug, 'samsung-galaxy-watch9-40mm');
  assert.deepEqual(w9.metadata?.previous_slugs, ['samsung-galaxy-watch9']);
  assert.equal(db.master('samsung:galaxy-watch8-44mm:32gb').slug, 'samsung-galaxy-watch8-44mm');
  assert.equal(db.master('samsung:galaxy-watch9-40mm:32gb').slug, 'samsung-galaxy-watch9-40mm');
  // Renames only: no listing moves, nothing is archived.
  assert.equal(db.masters.length, 2);
  assert.equal(db.items.length, 2);
  assert.equal(db.listings.length, 13);
});

test('#3026: a target Item that already exists blocks the rename and nothing is written', async () => {
  const db = new FakeDb();
  db.addMaster('samsung:galaxy-watch8:32gb', { listings: 7 });
  db.addMaster('samsung:galaxy-watch9:32gb', { listings: 6 });
  // A crawl or seed run created the 44 mm Watch8 Item first (here under another variant key).
  db.addMaster('samsung:galaxy-watch8-44mm:64gb', { listings: 0 });
  const store = db.store();
  const plan = await planRekey(store, SAMSUNG_WATCH_PAIRS);
  assert.equal(plan.pairs[0]!.status, 'blocked');
  assert.match(plan.pairs[0]!.reason ?? '', /Item samsung:galaxy-watch8-44mm already exists/);
  assert.equal(plan.pairs[1]!.status, 'rename');
  assert.equal(plan.blocked.length, 1);
  // An apply with the dry-run count of the blocked plan writes nothing: a blocked pair stops the run.
  const before = JSON.stringify([db.masters, db.items, db.listings]);
  await assert.rejects(() =>
    runRekey(store, { pairs: SAMSUNG_WATCH_PAIRS, apply: true, expect: plan.rows })
  );
  assert.equal(JSON.stringify([db.masters, db.items, db.listings]), before);
  assert.deepEqual(db.writes, []);
});

/* ------------------------------------------------------------------------------------------ */
/* DOS/Rate#3460: a merge moves the item_relations of the old Item to the survivor            */
/* ------------------------------------------------------------------------------------------ */

function relationFixture() {
  const db = new FakeDb();
  const survivorMaster = db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const oldMaster = db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  const survivorItem = survivorMaster.item_id!;
  const oldItem = oldMaster.item_id!;
  const other = db.addMaster('lg:chain:unknown').item_id!;
  const another = db.addMaster('lg:another:unknown').item_id!;
  return { db, survivorItem, oldItem, other, another };
}

test('#3460 a relation of the old Item moves to the survivor, as source or as target', async () => {
  const { db, survivorItem, oldItem, other, another } = relationFixture();
  const asSource = db.addRelation(oldItem, other);
  const asTarget = db.addRelation(another, oldItem, { type: 'brand', role: 'chain' });
  const plan = await planRekey(db.store(), LG_PAIR);
  assert.equal(plan.pairs[0]!.status, 'merge', plan.pairs[0]!.reason ?? '');
  const kinds = plan.pairs[0]!.steps.map(s => s.kind);
  assert.ok(kinds.includes('move_item_relations'));
  assert.ok(!kinds.includes('drop_item_relations'));
  // The dry run prints the extra row writes.
  assert.match(
    formatRekeyPlan(plan),
    /item_relations: 2 relation\(s\) re-pointed from Item .* to Item /
  );
  const result = await runRekey(db.store(), { pairs: LG_PAIR, apply: true, expect: plan.rows });
  assert.equal(result.written, plan.rows);
  assert.equal(db.relations.find(r => r.id === asSource.id)!.source_item_id, survivorItem);
  assert.equal(db.relations.find(r => r.id === asSource.id)!.target_item_id, other);
  assert.equal(db.relations.find(r => r.id === asTarget.id)!.target_item_id, survivorItem);
  assert.equal(db.relations.find(r => r.id === asTarget.id)!.source_item_id, another);
  // Nothing stays on the old Item, and the old Item is archived after the relations moved.
  assert.equal(
    db.relations.filter(r => r.source_item_id === oldItem || r.target_item_id === oldItem).length,
    0
  );
  assert.equal(db.item('lg:as60ghwg0abae').status, 'archived');
  const order = db.writes;
  assert.ok(
    order.findIndex(w => w.startsWith('relation:')) <
      order.findIndex(w => w === `items:${oldItem}`),
    'relations move before the old Item is archived'
  );
});

test('#3460 a relation between the old Item and the survivor would be a self-relation: it is dropped', async () => {
  const { db, survivorItem, oldItem } = relationFixture();
  const between = db.addRelation(oldItem, survivorItem);
  const plan = await planRekey(db.store(), LG_PAIR);
  assert.equal(plan.pairs[0]!.status, 'merge', plan.pairs[0]!.reason ?? '');
  const kinds = plan.pairs[0]!.steps.map(s => s.kind);
  assert.ok(kinds.includes('drop_item_relations'));
  assert.ok(!kinds.includes('move_item_relations'));
  await runRekey(db.store(), { pairs: LG_PAIR, apply: true, expect: plan.rows });
  // Dropped = archived where it is, never deleted, never turned into survivor -> survivor.
  const row = db.relations.find(r => r.id === between.id)!;
  assert.equal(row.status, 'archived');
  assert.equal(row.source_item_id, oldItem);
  assert.equal(row.target_item_id, survivorItem);
  assert.equal(db.relations.length, 1);
});

test('#3460 a relation the survivor already has is dropped, a different one moves', async () => {
  const { db, survivorItem, oldItem, other } = relationFixture();
  db.addRelation(survivorItem, other, { type: 'operator' });
  const dup = db.addRelation(oldItem, other, { type: 'operator' });
  const differentRole = db.addRelation(oldItem, other, { type: 'operator', role: 'franchise' });
  const plan = await planRekey(db.store(), LG_PAIR);
  const steps = plan.pairs[0]!.steps;
  const move = steps.find(s => s.kind === 'move_item_relations');
  const drop = steps.find(s => s.kind === 'drop_item_relations');
  assert.deepEqual(move && 'relationIds' in move ? move.relationIds : null, [differentRole.id]);
  assert.deepEqual(drop && 'relationIds' in drop ? drop.relationIds : null, [dup.id]);
  await runRekey(db.store(), { pairs: LG_PAIR, apply: true, expect: plan.rows });
  assert.equal(db.relations.find(r => r.id === dup.id)!.status, 'archived');
  assert.equal(db.relations.find(r => r.id === differentRole.id)!.source_item_id, survivorItem);
  // The unique key was never violated: the fake enforces it on every move.
  assert.equal(db.relations.length, 3);
});

test('#3460 planItemRelationMoves: NULL labels count as equal, an archived duplicate needs no write', () => {
  const rel = (id: string, source: string, target: string, over: Partial<SnapshotRelation> = {}) =>
    ({
      id,
      source_item_id: source,
      target_item_id: target,
      relation_type: 't',
      role_label: null,
      phase_or_scope: null,
      status: 'published',
      ...over,
    }) satisfies SnapshotRelation;
  const plan = planItemRelationMoves(
    'old',
    'new',
    [
      rel('c', 'old', 'x'),
      rel('a', 'old', 'x', { role_label: 'r' }),
      rel('b', 'old', 'y', { status: 'archived' }),
      rel('d', 'y', 'old'),
    ],
    [rel('s1', 'new', 'x'), rel('s2', 'new', 'y')]
  );
  // c duplicates s1 (NULL = NULL); b is a duplicate of s2 but already archived; a and d move.
  assert.deepEqual(
    plan.move.map(r => r.id),
    ['a', 'd']
  );
  assert.deepEqual(
    plan.drop.map(r => r.id),
    ['c']
  );
});

test('#3460 the snapshot holds the relations and --revert restores every one of them', async () => {
  const { db, survivorItem, oldItem, other } = relationFixture();
  const moved = db.addRelation(oldItem, other);
  const dropped = db.addRelation(oldItem, survivorItem, { status: 'published' });
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  const snapshot = await buildRekeySnapshot(store, plan, new Date('2026-12-09T10:00:00.000Z'));
  const pair = snapshot.pairs[0]!;
  assert.deepEqual(
    (pair.relations ?? []).map(r => [r.id, r.source_item_id, r.target_item_id, r.status]).sort(),
    [
      [dropped.id, oldItem, survivorItem, 'published'],
      [moved.id, oldItem, other, 'published'],
    ].sort()
  );
  assert.ok(pair.items.some(i => i.id === oldItem) && pair.items.some(i => i.id === survivorItem));
  // The file round trip keeps them, and the revert plan names each id with its old values.
  const parsed = parseRekeySnapshot(JSON.parse(JSON.stringify(snapshot)));
  const revert = buildRevertPlan(parsed);
  const text = formatRevertPlan(revert, parsed);
  assert.match(
    text,
    new RegExp(
      `item_relations: 1 relation\\(s\\) back to their snapshot source/target.*${moved.id}`
    )
  );
  assert.match(
    text,
    new RegExp(
      `item_relations: 1 relation\\(s\\) status archived -> their snapshot status.*${dropped.id}.*published`
    )
  );
  const relationRows = revert.pairs[0]!.steps.filter(
    s => s.kind === 'revert_item_relations'
  ).reduce((n, s) => n + s.rows, 0);
  assert.equal(relationRows, 2);
  // A snapshot taken before #3460 has no `relations` and still parses.
  const legacy = JSON.parse(JSON.stringify(snapshot)) as { pairs: Array<Record<string, unknown>> };
  delete legacy.pairs[0]!.relations;
  assert.doesNotThrow(() => parseRekeySnapshot(legacy));
  // A malformed relation entry is refused.
  const broken = JSON.parse(JSON.stringify(snapshot)) as { pairs: Array<Record<string, unknown>> };
  broken.pairs[0]!.relations = [{ id: 'x' }];
  assert.throws(() => parseRekeySnapshot(broken), /relations\[0\] is malformed/);
});

test('#3460 a relation that vanished after the plan fails the snapshot, and a re-run re-plans', async () => {
  const { db, oldItem, other } = relationFixture();
  db.addRelation(oldItem, other);
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  db.relations = [];
  await assert.rejects(buildRekeySnapshot(store, plan), /item_relations row\(s\) of .* are gone/);
  // A run plans again from the current rows: the plan differs, so --expect stops it.
  await assert.rejects(
    runRekey(store, { pairs: LG_PAIR, apply: true, expect: plan.rows }),
    /--expect \d+ does not match the plan/
  );
  assert.deepEqual(db.writes, []);
});

test('#3460 a relation re-pointed by another writer after the plan is not clobbered', async () => {
  const { db, oldItem, other, another } = relationFixture();
  const rel = db.addRelation(oldItem, other);
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  // Another writer moves the relation off the old Item between the plan and the write.
  const racing: RekeyStore = {
    ...store,
    moveItemRelations: async (...args) => {
      rel.source_item_id = another;
      return store.moveItemRelations(...args);
    },
  };
  await assert.rejects(
    runRekey(racing, { pairs: LG_PAIR, apply: true, expect: plan.rows }),
    /move_item_relations changed 0 row\(s\), not 1/
  );
});

test('#3460 a second run after the apply plans no relation step', async () => {
  const { db, oldItem, other, survivorItem } = relationFixture();
  db.addRelation(oldItem, other);
  db.addRelation(oldItem, survivorItem);
  const first = await planRekey(db.store(), LG_PAIR);
  await runRekey(db.store(), { pairs: LG_PAIR, apply: true, expect: first.rows });
  const again = await planRekey(db.store(), LG_PAIR);
  assert.ok(
    !again.pairs[0]!.steps.some(
      s => s.kind === 'move_item_relations' || s.kind === 'drop_item_relations'
    )
  );
  assert.equal(again.pairs[0]!.status, 'noop');
});

test('#3460 place_details and Item-direct reviews still block, relations no longer do', async () => {
  const { db, oldItem, other } = relationFixture();
  db.addRelation(oldItem, other);
  db.itemRefs.set(oldItem, { itemReviews: 2 });
  assert.match(await blockedReason(db), /2 Item-direct review\(s\)/);
  assert.doesNotMatch(await blockedReason(db), /item_relations/);
});

test('#3460 a published relation whose survivor twin is not published blocks the merge', async () => {
  const { db, survivorItem, oldItem, other } = relationFixture();
  db.addRelation(survivorItem, other, { status: 'archived' });
  db.addRelation(oldItem, other);
  assert.match(
    await blockedReason(db),
    /1 published item_relations would be archived as a duplicate/
  );
  // An archived twin of an archived relation needs nothing: no block, no write.
  const quiet = relationFixture();
  quiet.db.addRelation(quiet.survivorItem, quiet.other, { status: 'archived' });
  quiet.db.addRelation(quiet.oldItem, quiet.other, { status: 'archived' });
  assert.equal((await planRekey(quiet.db.store(), LG_PAIR)).pairs[0]!.status, 'merge');
});

test('#3460 a drop does not archive a relation another writer moved off the old Item', async () => {
  const { db, oldItem, survivorItem, other, another } = relationFixture();
  const rel = db.addRelation(oldItem, survivorItem);
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  const racing: RekeyStore = {
    ...store,
    archiveItemRelations: async (...args) => {
      rel.source_item_id = another;
      rel.target_item_id = other;
      return store.archiveItemRelations(...args);
    },
  };
  await assert.rejects(
    runRekey(racing, { pairs: LG_PAIR, apply: true, expect: plan.rows }),
    /drop_item_relations changed 0 row\(s\), not 1/
  );
  assert.equal(rel.status, 'published');
});

test('#3460 a snapshot that lacks a relation its steps name cannot produce a revert plan', async () => {
  const { db, oldItem, other } = relationFixture();
  db.addRelation(oldItem, other);
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  const snapshot = JSON.parse(JSON.stringify(await buildRekeySnapshot(store, plan)));
  snapshot.pairs[0].relations = [];
  assert.throws(
    () => buildRevertPlan(parseRekeySnapshot(snapshot)),
    /lacks 1 of the item_relations/
  );
});

test('#3460 relations that would move to an Item of another category block the pair', async () => {
  const { db, oldItem, other } = relationFixture();
  db.addRelation(oldItem, other);
  db.categories.set(oldItem, 'cat-other');
  assert.match(
    await blockedReason(db),
    /1 item_relations would move to an Item of another category/
  );
  // Only relations that move matter: a drop-only pair across categories still plans.
  const dropOnly = relationFixture();
  dropOnly.db.categories.set(dropOnly.oldItem, 'cat-other');
  dropOnly.db.addRelation(dropOnly.oldItem, dropOnly.survivorItem);
  assert.equal((await planRekey(dropOnly.db.store(), LG_PAIR)).pairs[0]!.status, 'merge');
});

/* ------------------------------------------------------------------------------------------ */
/* DOS/Rate#3649: a merge carries the old master's expert_citations to the survivor           */
/* ------------------------------------------------------------------------------------------ */

function citationFixture() {
  const db = new FakeDb();
  const survivor = db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const old = db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  return { db, survivor, old };
}

test('#3649 a citation only the old master has moves to the survivor, before the archive', async () => {
  const { db, survivor, old } = citationFixture();
  const lost = db.addCitation(old, 'src-rtings');
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  assert.equal(plan.pairs[0]!.status, 'merge', plan.pairs[0]!.reason ?? '');
  assert.deepEqual(plan.pairs[0]!.citations, { move: 1, keep: 0 });
  const step = plan.pairs[0]!.steps.find(s => s.kind === 'move_expert_citations');
  assert.ok(step && step.kind === 'move_expert_citations');
  assert.deepEqual(step.citationIds, [lost.id]);
  assert.equal(step.rows, 1);
  // The dry run reports the citation it would move, and it counts as a row write.
  const text = formatRekeyPlan(plan);
  assert.match(text, /expert_citations on the old master: 1 to move to the survivor, 0 left/);
  assert.match(text, /expert_citations: 1 citation\(s\) master_product_id .* -> .*, item_id -> /);
  assert.equal(db.writes.length, 0);
  const without = db.citations.splice(0);
  const baseline = (await planRekey(db.store(), LG_PAIR)).rows;
  db.citations.push(...without);
  assert.equal(plan.rows, baseline + 1);
  await runRekey(store, { pairs: LG_PAIR, apply: true, expect: plan.rows });
  assert.equal(lost.master_product_id, survivor.id);
  assert.equal(lost.item_id, survivor.item_id);
  assert.deepEqual(db.citationSources(survivor), ['src-rtings:published']);
  assert.deepEqual(db.citationSources(old), []);
  assert.ok(
    db.writes.findIndex(w => w === `citation:${lost.id}`) <
      db.writes.findIndex(w => w === `master:${old.id}`),
    'the citation moves before the old master is archived'
  );
});

test('#3649 a citation on both sides is deduped by source: the survivor wins, the copy stays', async () => {
  const { db, survivor, old } = citationFixture();
  const own = db.addCitation(survivor, 'src-a');
  const copy = db.addCitation(old, 'src-a');
  const lost = db.addCitation(old, 'src-b');
  const plan = await planRekey(db.store(), LG_PAIR);
  assert.deepEqual(plan.pairs[0]!.citations, { move: 1, keep: 1 });
  const step = plan.pairs[0]!.steps.find(s => s.kind === 'move_expert_citations')!;
  assert.ok(step.kind === 'move_expert_citations');
  assert.deepEqual(step.citationIds, [lost.id]);
  assert.equal(step.kept, 1);
  assert.match(formatRekeyPlan(plan), /1 to move to the survivor, 1 left on it/);
  await runRekey(db.store(), { pairs: LG_PAIR, apply: true, expect: plan.rows });
  assert.deepEqual(db.citationSources(survivor), ['src-a:published', 'src-b:published']);
  // The survivor's own row is untouched; the duplicate is archived with the old master, not deleted.
  assert.equal(own.master_product_id, survivor.id);
  assert.equal(copy.master_product_id, old.id);
  assert.equal(db.citations.length, 3);
  assert.equal(db.master('lg:as60ghwg0abae:unknown').status, 'archived');
});

test('#3649 only duplicates: nothing moves, the dry run still says what stays behind', async () => {
  const { db, survivor, old } = citationFixture();
  db.addCitation(survivor, 'src-a');
  db.addCitation(old, 'src-a');
  const plan = await planRekey(db.store(), LG_PAIR);
  assert.ok(!plan.pairs[0]!.steps.some(s => s.kind === 'move_expert_citations'));
  assert.deepEqual(plan.pairs[0]!.citations, { move: 0, keep: 1 });
  assert.match(formatRekeyPlan(plan), /0 to move to the survivor, 1 left on it/);
  await runRekey(db.store(), { pairs: LG_PAIR, apply: true, expect: plan.rows });
  assert.equal(db.citations.length, 2);
});

test('#3649 planExpertCitationMoves: published ties with published only, others tie with any', () => {
  const c = (id: string, source_id: string, status = 'published'): SnapshotCitation => ({
    id,
    master_product_id: 'm-old',
    item_id: 'i-old',
    source_id,
    status,
  });
  const survivors = [c('s1', 'a'), c('s2', 'b', 'retracted')];
  const plan = planExpertCitationMoves(
    [
      c('x1', 'a'), // published vs published: survivor wins
      c('x2', 'b'), // published vs a retracted one: no live twin, so it moves
      c('x3', 'a', 'pending'), // not published: ties with any citation of the source
      c('x4', 'z', 'pending'),
      c('x5', 'z', 'pending'), // two of the same source from the old side: only the first moves
    ],
    survivors
  );
  assert.deepEqual(plan.move.map(r => r.id).sort(), ['x2', 'x4']);
  assert.deepEqual(plan.keep.map(r => r.id).sort(), ['x1', 'x3', 'x5']);
  // Same input, same plan, whatever the order it arrives in.
  const shuffled = planExpertCitationMoves(
    [
      c('x5', 'z', 'pending'),
      c('x3', 'a', 'pending'),
      c('x2', 'b'),
      c('x1', 'a'),
      c('x4', 'z', 'pending'),
    ],
    [...survivors].reverse()
  );
  assert.deepEqual(shuffled.move.map(r => r.id).sort(), ['x2', 'x4']);
});

test('#3649 the snapshot holds the citations and --revert puts each one back', async () => {
  const { db, survivor, old } = citationFixture();
  const lost = db.addCitation(old, 'src-rtings');
  db.addCitation(survivor, 'src-a');
  db.addCitation(old, 'src-a');
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  const snapshot = await buildRekeySnapshot(store, plan, new Date('2026-12-11T10:00:00.000Z'));
  const pair = snapshot.pairs[0]!;
  assert.deepEqual(pair.citations, [
    {
      id: lost.id,
      master_product_id: old.id,
      item_id: old.item_id,
      source_id: 'src-rtings',
      status: 'published',
    },
  ]);
  assert.ok(pair.items.some(i => i.id === survivor.item_id));
  const parsed = parseRekeySnapshot(JSON.parse(JSON.stringify(snapshot)));
  const revert = buildRevertPlan(parsed);
  const text = formatRevertPlan(revert, parsed);
  assert.match(
    text,
    new RegExp(
      `expert_citations: 1 citation\\(s\\) back to their snapshot master_product_id/item_id \\(master ${survivor.id} -> ${old.id}\\).*${lost.id}.*${old.item_id}`
    )
  );
  const rows = revert.pairs[0]!.steps.filter(s => s.kind === 'revert_expert_citations').reduce(
    (n, s) => n + s.rows,
    0
  );
  assert.equal(rows, 1);
  // Revert runs the steps backwards: the citation goes back before the master is un-archived.
  const kinds = revert.pairs[0]!.steps.map(s => s.kind);
  assert.ok(kinds.indexOf('revert_master') < kinds.indexOf('revert_expert_citations'));
  // A snapshot taken before #3649 has no `citations` and still parses.
  const legacy = JSON.parse(JSON.stringify(snapshot)) as { pairs: Array<Record<string, unknown>> };
  delete legacy.pairs[0]!.citations;
  assert.doesNotThrow(() => parseRekeySnapshot(legacy));
  // A malformed citation entry is refused, and so is a step with a bad `citationIds`.
  const broken = JSON.parse(JSON.stringify(snapshot)) as { pairs: Array<Record<string, unknown>> };
  broken.pairs[0]!.citations = [{ id: 'x' }];
  assert.throws(() => parseRekeySnapshot(broken), /citations\[0\] is malformed/);
  const badStep = JSON.parse(JSON.stringify(snapshot)) as RekeySnapshot;
  const moveStep = badStep.pairs[0]!.steps.find(s => s.kind === 'move_expert_citations') as {
    citationIds?: unknown;
  };
  moveStep.citationIds = 'x';
  assert.throws(() => parseRekeySnapshot(badStep), /move_expert_citations\) has a bad citationIds/);
  // A snapshot that lacks a citation its steps name cannot produce a revert plan.
  const lacking = JSON.parse(JSON.stringify(parsed)) as RekeySnapshot & {
    pairs: Array<{ citations: unknown[] }>;
  };
  lacking.pairs[0]!.citations = [];
  assert.throws(() => buildRevertPlan(lacking), /lacks 1 of the expert_citations/);
});

test('#3649 a citation that vanished after the plan fails the snapshot, and a re-run re-plans', async () => {
  const { db, old } = citationFixture();
  db.addCitation(old, 'src-rtings');
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  db.citations = [];
  await assert.rejects(
    buildRekeySnapshot(store, plan),
    /1 expert_citations row\(s\) of .* are gone/
  );
  await assert.rejects(
    runRekey(store, { pairs: LG_PAIR, apply: true, expect: plan.rows }),
    /--expect \d+ does not match the plan \(\d+ row write\(s\)\): nothing written/
  );
  assert.deepEqual(db.writes, []);
});

test('#3649 a citation moved by another writer after the plan is not clobbered', async () => {
  const { db, old } = citationFixture();
  const cite = db.addCitation(old, 'src-rtings');
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  const racing: RekeyStore = {
    ...store,
    moveExpertCitations: async (...args) => {
      cite.master_product_id = 'someone-else';
      return store.moveExpertCitations(...args);
    },
  };
  await assert.rejects(
    runRekey(racing, { pairs: LG_PAIR, apply: true, expect: plan.rows }),
    /move_expert_citations changed 0 row\(s\), not 1/
  );
  assert.equal(cite.master_product_id, 'someone-else');
});

test('#3649 the survivor gaining the same source after the plan fails the write, nothing is lost', async () => {
  const { db, survivor, old } = citationFixture();
  const lost = db.addCitation(old, 'src-rtings');
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR);
  const racing: RekeyStore = {
    ...store,
    moveExpertCitations: async (...args) => {
      db.addCitation(survivor, 'src-rtings');
      return store.moveExpertCitations(...args);
    },
  };
  await assert.rejects(
    runRekey(racing, { pairs: LG_PAIR, apply: true, expect: plan.rows }),
    /uq_expert_citations_item_source_published/
  );
  assert.equal(lost.master_product_id, old.id);
  // The old master was not archived, so a re-run re-plans and keeps the duplicate.
  assert.equal(db.master('lg:as60ghwg0abae:unknown').status, 'published');
  const again = await planRekey(store, LG_PAIR);
  assert.deepEqual(again.pairs[0]!.citations, { move: 0, keep: 1 });
});

test('#3649 a merge finished by an older run still gets its stranded citation moved (repair)', async () => {
  const { db, survivor, old } = citationFixture();
  const store = db.store();
  const first = await planRekey(store, LG_PAIR);
  await runRekey(store, { pairs: LG_PAIR, apply: true, expect: first.rows });
  // Phase B of the old job: the old master is archived and its citation was left behind.
  const stranded = db.addCitation(old, 'src-rtings');
  db.addCitation(old, 'src-a');
  db.addCitation(survivor, 'src-a');
  const plan = await planRekey(store, LG_PAIR);
  assert.equal(plan.pairs[0]!.status, 'merge', plan.pairs[0]!.reason ?? '');
  assert.deepEqual(
    plan.pairs[0]!.steps.map(s => s.kind),
    ['move_expert_citations', 'refresh_stats']
  );
  await runRekey(store, { pairs: LG_PAIR, apply: true, expect: plan.rows });
  assert.equal(stranded.master_product_id, survivor.id);
  // A second run has nothing left to move: the duplicate stays and the pair is a no-op.
  const again = await planRekey(store, LG_PAIR);
  assert.equal(again.pairs[0]!.status, 'noop');
  assert.deepEqual(again.pairs[0]!.citations, { move: 0, keep: 1 });
});

test('#3649 two pairs merging into one survivor never both carry the same source', async () => {
  const db = new FakeDb();
  const survivor = db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const oldA = db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  const oldB = db.addMaster('lg:as60ghwg0xyz:unknown', { listings: 1 });
  db.addCitation(oldA, 'src-same');
  db.addCitation(oldB, 'src-same');
  db.addCitation(oldB, 'src-only-b');
  const pairs = [
    { oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' },
    { oldKey: 'lg:as60ghwg0xyz:unknown', newKey: 'lg:as60ghwg0:unknown' },
  ];
  const plan = await planRekey(db.store(), pairs);
  assert.deepEqual(plan.pairs[0]!.citations, { move: 1, keep: 0 });
  assert.deepEqual(plan.pairs[1]!.citations, { move: 1, keep: 1 });
  await runRekey(db.store(), { pairs, apply: true, expect: plan.rows });
  assert.deepEqual(db.citationSources(survivor), ['src-only-b:published', 'src-same:published']);
});

test('#3649 an item-level citation on the Item that is archived blocks the merge', async () => {
  const { db, old } = citationFixture();
  db.citations.push({
    id: 'cite-item',
    master_product_id: null,
    item_id: old.item_id,
    source_id: 'src-item',
    status: 'published',
  });
  assert.match(await blockedReason(db), /1 item-level expert citation\(s\)/);
});

test('#3649 masters sharing one Item: the citation changes master, the Item stays', async () => {
  const db = new FakeDb();
  const target = db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const old = db.addSibling(target, 'lg:as60ghwg0abae:unknown');
  const cite = db.addCitation(old, 'src-rtings');
  db.addCitation(target, 'src-a');
  const plan = await planRekey(db.store(), LG_PAIR);
  assert.equal(plan.pairs[0]!.status, 'merge', plan.pairs[0]!.reason ?? '');
  assert.deepEqual(plan.pairs[0]!.citations, { move: 1, keep: 0 });
  await runRekey(db.store(), { pairs: LG_PAIR, apply: true, expect: plan.rows });
  assert.equal(cite.master_product_id, target.id);
  assert.equal(cite.item_id, target.item_id);
});

test('#3649 a plain rename moves no citation: the master keeps them', async () => {
  const db = new FakeDb();
  const master = db.addMaster('philips:ac0650-10:unknown', { listings: 1 });
  db.addCitation(master, 'src-a');
  const plan = await planRekey(db.store(), RENAME_PAIR);
  assert.equal(plan.pairs[0]!.status, 'rename');
  assert.ok(!plan.pairs[0]!.steps.some(s => s.kind === 'move_expert_citations'));
  assert.equal(plan.pairs[0]!.citations, undefined);
});

test('#3649 --place-duplicates carries citations the same way (one code path)', async () => {
  const { db, survivor, old } = citationFixture();
  db.masterRefs.set(survivor.id, { placeDetails: 1 });
  db.masterRefs.set(old.id, { placeDetails: 1 });
  const cite = db.addCitation(old, 'src-places');
  const store = db.store();
  const plan = await planRekey(store, LG_PAIR, { allowPlaceDuplicates: true });
  assert.deepEqual(plan.pairs[0]!.citations, { move: 1, keep: 0 });
  await runRekey(store, { pairs: LG_PAIR, apply: true, expect: plan.rows, placeDuplicates: true });
  assert.equal(cite.master_product_id, survivor.id);
});

/* ------------------------------------------------------------------------------------------ */
/* DOS/Rate#3649: --citation-repoint repairs merges an older run finished without citations   */
/* ------------------------------------------------------------------------------------------ */

const REPOINT = [{ archivedSlug: 'lg-as60ghwg0abae', survivorSlug: 'lg-as60ghwg0' }];

/** A merge the old job finished (old master archived with rekeyed_into), then citations stranded. */
async function finishedMergeFixture() {
  const fixture = citationFixture();
  await runRekey(fixture.db.store(), {
    pairs: LG_PAIR,
    apply: true,
    expect: (await planRekey(fixture.db.store(), LG_PAIR)).rows,
  });
  fixture.db.writes.length = 0;
  return fixture;
}

test('#3649 --citation-repoint args: its own mode, strict entries', () => {
  const args = parseRekeyArgs(['--citation-repoint', 'a-b=c-d, e=f']);
  assert.deepEqual(args.citationRepoints, [
    { archivedSlug: 'a-b', survivorSlug: 'c-d' },
    { archivedSlug: 'e', survivorSlug: 'f' },
  ]);
  assert.deepEqual(args.pairs, []);
  assert.equal(args.apply, false);
  const apply = parseRekeyArgs(['--citation-repoint', 'a=b', '--apply', '--expect', '2']);
  assert.equal(apply.apply, true);
  assert.equal(apply.expect, 2);
  assert.throws(() => parseRekeyArgs(['--citation-repoint']), /needs a value/);
  assert.throws(() => parseRekeyArgs(['--citation-repoint', 'a']), /archived_slug=survivor_slug/);
  assert.throws(() => parseRekeyArgs(['--citation-repoint', 'a=a']), /points at itself/);
  assert.throws(() => parseRekeyArgs(['--citation-repoint', 'A b=c']), /is not a slug/);
  assert.throws(
    () => parseRekeyArgs(['--citation-repoint', 'a=b,a=c']),
    /archived slug is repeated/
  );
  assert.throws(
    () => parseRekeyArgs(['--citation-repoint', 'a=b', '--pairs', 'x:y:z=x:y:w']),
    /stands alone/
  );
  assert.throws(
    () => parseRekeyArgs(['--citation-repoint', 'a=b', '--place-duplicates']),
    /stands alone/
  );
  assert.throws(
    () => parseRekeyArgs(['--citation-repoint', 'a=b', '--revert', 'x.json']),
    /takes no other flag/
  );
  assert.throws(
    () => parseRekeyArgs(['--citation-repoint', 'a=b', '--citation-repoint', 'c=d']),
    /repeated/
  );
});

test('#3649 --citation-repoint: the dry run prints each row, apply moves only the citation', async () => {
  const { db, survivor, old } = await finishedMergeFixture();
  const lost = db.addCitation(old, 'src-rtings');
  const dup = db.addCitation(old, 'src-a');
  db.addCitation(survivor, 'src-a');
  const store = db.store();
  const plan = await planCitationRepoints(store, REPOINT);
  assert.equal(plan.pairs[0]!.status, 'repair', plan.pairs[0]!.reason ?? '');
  assert.equal(plan.rows, 1);
  const text = formatRekeyPlan(plan);
  assert.match(text, /REPAIR lg:as60ghwg0abae:unknown -> lg:as60ghwg0:unknown/);
  assert.match(
    text,
    new RegExp(`citation ${lost.id} source src-rtings \\[published\\]: move to the survivor`)
  );
  assert.match(text, new RegExp(`citation ${dup.id} source src-a \\[published\\]: stays`));
  // The dry run of runRekey writes nothing.
  const dry = await runRekey(store, { pairs: [], citationRepoints: REPOINT, apply: false });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(db.writes, []);
  // Apply writes the one citation and nothing else (no slugs, listings, statuses, stats).
  const before = JSON.stringify([db.masters, db.items, db.listings, db.alerts]);
  const snapshots = memorySnapshots.length;
  const result = await runRekey(store, {
    pairs: [],
    citationRepoints: REPOINT,
    apply: true,
    expect: 1,
  });
  assert.equal(result.written, 1);
  assert.deepEqual(db.writes, [`citation:${lost.id}`]);
  assert.equal(JSON.stringify([db.masters, db.items, db.listings, db.alerts]), before);
  assert.equal(lost.master_product_id, survivor.id);
  assert.equal(lost.item_id, survivor.item_id);
  assert.equal(dup.master_product_id, old.id);
  // The snapshot recorded the row and its revert puts it back.
  const snapshot = memorySnapshots[snapshots]!;
  assert.deepEqual(
    snapshot.pairs[0]!.citations!.map(c => [c.id, c.master_product_id]),
    [[lost.id, old.id]]
  );
  assert.match(
    formatRevertPlan(buildRevertPlan(snapshot), snapshot),
    /expert_citations: 1 citation/
  );
  // A second run has nothing left to move.
  const again = await planCitationRepoints(store, REPOINT);
  assert.equal(again.pairs[0]!.status, 'noop');
  assert.equal(again.rows, 0);
});

test('#3649 --expect mismatch stops a --citation-repoint apply before any write', async () => {
  const { db, old } = await finishedMergeFixture();
  db.addCitation(old, 'src-rtings');
  await assert.rejects(
    runRekey(db.store(), { pairs: [], citationRepoints: REPOINT, apply: true, expect: 2 }),
    /--expect 2 does not match the plan \(1 row write\(s\)\)/
  );
  assert.deepEqual(db.writes, []);
});

test('#3649 --citation-repoint blocks what is not a finished merge of that pair', async () => {
  const blockedBy = async (db: FakeDb, repoints = REPOINT) => {
    const plan = await planCitationRepoints(db.store(), repoints);
    assert.equal(plan.pairs[0]!.status, 'blocked');
    await assert.rejects(
      runRekey(db.store(), { pairs: [], citationRepoints: repoints, apply: true, expect: 0 }),
      /blocked/
    );
    assert.deepEqual(db.writes, []);
    return plan.pairs[0]!.reason!;
  };
  // Not merged yet: the old master is still published.
  const live = citationFixture();
  live.db.addCitation(live.old, 'src-rtings');
  assert.match(await blockedBy(live.db), /is not archived/);
  // Archived, but merged into another master (the marker does not match).
  const wrong = await finishedMergeFixture();
  (wrong.db.master('lg:as60ghwg0abae:unknown') as { metadata: unknown }).metadata = {
    rekeyed_into: 'lg:other:unknown',
  };
  assert.match(await blockedBy(wrong.db), /was not merged into lg:as60ghwg0:unknown/);
  // Unknown slugs.
  const missing = await finishedMergeFixture();
  assert.match(
    await blockedBy(missing.db, [{ archivedSlug: 'nope', survivorSlug: 'lg-as60ghwg0' }]),
    /no master has the slug nope/
  );
  assert.match(
    await blockedBy(missing.db, [{ archivedSlug: 'lg-as60ghwg0abae', survivorSlug: 'nope' }]),
    /no master has the slug nope/
  );
  // The survivor is no longer published.
  const hidden = await finishedMergeFixture();
  (hidden.db.master('lg:as60ghwg0:unknown') as { status: string }).status = 'draft';
  assert.match(await blockedBy(hidden.db), /is not published/);
});

test('#3649 two --citation-repoint entries into one survivor never carry the same source twice', async () => {
  const db = new FakeDb();
  const survivor = db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const oldA = db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  const oldB = db.addMaster('lg:as60ghwg0xyz:unknown', { listings: 1 });
  const pairs = [
    { oldKey: 'lg:as60ghwg0abae:unknown', newKey: 'lg:as60ghwg0:unknown' },
    { oldKey: 'lg:as60ghwg0xyz:unknown', newKey: 'lg:as60ghwg0:unknown' },
  ];
  await runRekey(db.store(), {
    pairs,
    apply: true,
    expect: (await planRekey(db.store(), pairs)).rows,
  });
  db.addCitation(oldA, 'src-same');
  db.addCitation(oldB, 'src-same');
  const repoints = [
    { archivedSlug: 'lg-as60ghwg0abae', survivorSlug: 'lg-as60ghwg0' },
    { archivedSlug: 'lg-as60ghwg0xyz', survivorSlug: 'lg-as60ghwg0' },
  ];
  const plan = await planCitationRepoints(db.store(), repoints);
  assert.deepEqual(
    plan.pairs.map(p => p.citations),
    [
      { move: 1, keep: 0 },
      { move: 0, keep: 1 },
    ]
  );
  await runRekey(db.store(), { pairs: [], citationRepoints: repoints, apply: true, expect: 1 });
  assert.deepEqual(db.citationSources(survivor), ['src-same:published']);
});

test('#3649 the CLI entry accepts --citation-repoint without pairs (it got past the pair check)', async () => {
  const names = ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_KEY'];
  const saved = names.map(name => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  try {
    // No database env here: the run stops at the client, after the argument checks.
    await assert.rejects(
      rekeyPreviousSlugs({ pairs: [], citationRepoints: REPOINT, apply: false }),
      /Missing SUPABASE_URL/
    );
    await assert.rejects(rekeyPreviousSlugs({ pairs: [], apply: false }), /no re-key pairs given/);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('#3649 a stranded citation on a finished merge still meets the merge guards', async () => {
  const { db, old } = await finishedMergeFixture();
  db.addCitation(old, 'src-rtings');
  // An Item-direct review on the archived Item is a row the merge does not move: blocked, not planned.
  db.itemRefs.set(old.item_id!, { itemReviews: 1 });
  assert.match(await blockedReason(db), /rows that a merge does not move: 1 Item-direct review/);
});

test('#3649 an archived master only gives its citations to the survivor it was merged into', async () => {
  const db = new FakeDb();
  const target = db.addMaster('lg:as60ghwg0:unknown', { listings: 1 });
  const old = db.addMaster('lg:as60ghwg0abae:unknown', { listings: 1 });
  await runRekey(db.store(), {
    pairs: LG_PAIR,
    apply: true,
    expect: (await planRekey(db.store(), LG_PAIR)).rows,
  });
  // A merged into `target`; another master shares target's Item, and A's old slug is already on it.
  const sibling = db.addSibling(target, 'lg:as60ghwg0xyz:unknown');
  const stranded = db.addCitation(old, 'src-rtings');
  const elsewhere = [{ oldKey: 'lg:as60ghwg0abae:unknown', newKey: sibling.model_key }];
  const plan = await planRekey(db.store(), elsewhere);
  assert.ok(!plan.pairs[0]!.steps.some(s => s.kind === 'move_expert_citations'));
  assert.equal(plan.pairs[0]!.citations, undefined);
  assert.equal(stranded.master_product_id, old.id);
  // Against the recorded survivor the same citation is carried.
  const home = await planRekey(db.store(), LG_PAIR);
  assert.deepEqual(home.pairs[0]!.citations, { move: 1, keep: 0 });
});
