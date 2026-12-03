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
  type RekeyStore,
} from '../jobs/rekey-previous-slugs.js';

interface Listing {
  id: string;
  cluster_id: string;
  item_id: string | null;
}
interface Alert {
  id: string;
  master_product_id: string;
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
  private n = 0;

  /** A published master with its own Item (key, slug and Item slug follow the key). */
  addMaster(
    modelKey: string,
    opts: { listings?: number; alerts?: number; itemMeta?: Record<string, unknown> } = {}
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
      this.listings.push({ id: `listing-${++this.n}`, cluster_id: master.id, item_id: item.id });
    }
    for (let i = 0; i < (opts.alerts ?? 0); i++) {
      this.alerts.push({ id: `alert-${++this.n}`, master_product_id: master.id });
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
      countListings: async id => this.listings.filter(l => l.cluster_id === id).length,
      countAlerts: async id => this.alerts.filter(a => a.master_product_id === id).length,
      updateItem: async (id, p, expectedKey) => {
        const row = this.items.find(i => i.id === id && i.item_key === expectedKey);
        if (!row) return 0;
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
        for (const l of rows) Object.assign(l, { cluster_id: to, item_id: toItem });
        return rows.length;
      },
      moveAlerts: async (from, to) => {
        const rows = this.alerts.filter(a => a.master_product_id === from);
        if (rows.length > 0) this.guard(`alerts:${from}`);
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
