/**
 * DOS/Rate#2390: the re-key job renames or merges masters and appends the old slugs to
 * `previous_slugs` on the surviving Item. All database access here is an in-memory stand-in.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REKEY_PAIRS_2278_2311,
  appendPreviousSlugs,
  formatRekeyPlan,
  parseRekeyArgs,
  planRekey,
  runRekey,
  slugStemFromKey,
  validateRekeyPairs,
  type ItemRow,
  type MasterRow,
  type RekeyReferences,
  type RekeyStore,
} from '../jobs/rekey-previous-slugs.js';

interface Listing {
  id: string;
  cluster_id: string | null;
  item_id: string | null;
  variant_source: 'auto' | 'manual';
}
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
  writes: string[] = [];
  refreshed: Array<[string, string]> = [];
  failAfterWrites: number | null = null;
  /** Rows the merge does not move, by master id (place_details etc.) or Item id (reviews). */
  masterRefs = new Map<string, Partial<RekeyReferences>>();
  itemRefs = new Map<string, Partial<RekeyReferences>>();
  private n = 0;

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
      countReferences: async (masterId, itemId) => ({
        placeDetails: 0,
        itemReviews: 0,
        itemRelations: 0,
        productPoints: 0,
        reviewPoints: 0,
        ...this.masterRefs.get(masterId),
        ...(itemId ? this.itemRefs.get(itemId) : undefined),
      }),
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
    runRekey({ ...store, countListings: async () => 2 }, { pairs, apply: true, expect: plan.rows }),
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
    ['item_relations', { itemRelations: 1 }, /1 item_relations/],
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
