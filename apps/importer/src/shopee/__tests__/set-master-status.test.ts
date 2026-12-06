/**
 * DOS/Rate#3027: the guarded set-master-status job. A fake rate client serves `master_products`,
 * `items` and `place_details`, applies `update ... eq ... select` to its rows, and records writes.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildStatusSnapshot,
  createFileSnapshotWriter,
  parseSetStatusArgs,
  planStatusChanges,
  setMasterStatusWith,
  type SetStatusArgs,
  type SnapshotWriter,
  type StatusSnapshot,
} from '../jobs/set-master-status.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

interface Tables {
  master_products: Row[];
  items: Row[];
  place_details: Row[];
}

interface FakeOpts {
  failUpdateOn?: string;
  /** Called with `<table>:<key>` right before an update matches its rows: lets a test change a row
   *  between the plan and the write. */
  beforeUpdate?: (key: string, tables: Tables) => void;
}

/** What the database trigger trg_master_products_sync_item does to an Item. */
function syncItem(tables: Tables, itemId: unknown) {
  const siblings = tables.master_products.filter(m => m.item_id === itemId);
  const item = tables.items.find(i => i.id === itemId);
  if (!item) return;
  item.status = siblings.some(m => m.status === 'published')
    ? 'published'
    : siblings.some(m => m.status !== 'archived')
      ? 'draft'
      : 'archived';
}

function fakeClient(tables: Tables, opts: FakeOpts = {}) {
  const writes: string[] = [];
  /** The `eq` conditions of every update, as `<table>:<key>:<col>=<value>,...`. */
  const conditions: string[] = [];
  const client = {
    from(table: keyof Tables) {
      const rows = tables[table];
      const eq: Array<[string, unknown]> = [];
      let inFilter: [string, unknown[]] | null = null;
      let updateValues: Row | null = null;
      const matching = () =>
        rows
          .filter(r => eq.every(([c, v]) => r[c] === v))
          .filter(r => !inFilter || inFilter[1].includes(r[inFilter[0]]));
      const builder = {
        select(_cols: string) {
          if (updateValues === null) return builder;
          const values = updateValues;
          const idCond = eq.find(([c]) => c === 'id' || c === 'master_id');
          const key = String(idCond?.[1] ?? '');
          conditions.push(`${table}:${key}:${eq.map(([c, v]) => `${c}=${String(v)}`).join(',')}`);
          opts.beforeUpdate?.(`${table}:${key}`, tables);
          const hit = matching();
          if (opts.failUpdateOn === `${table}:${key}`) {
            return Promise.resolve({ data: null, error: { message: 'boom' } });
          }
          for (const r of hit) Object.assign(r, values);
          if (table === 'master_products') for (const r of hit) syncItem(tables, r.item_id);
          writes.push(
            `${table}:${hit.map(r => String(r.id ?? r.master_id)).join(',')}:${JSON.stringify(values)}`
          );
          return Promise.resolve({
            data: hit.map(r => ({ id: r.id ?? r.master_id })),
            error: null,
          });
        },
        in(c: string, v: unknown[]) {
          inFilter = [c, v];
          return Promise.resolve({ data: matching().map(r => ({ ...r })), error: null });
        },
        update(values: Row) {
          updateValues = values;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes, conditions };
}

const fresh = (): Tables => ({
  master_products: [
    { id: 'm1', slug: 'hotel-a', status: 'published', item_id: 'i1' },
    { id: 'm2', slug: 'hotel-b', status: 'published', item_id: 'i2' },
    { id: 'm3', slug: 'clinic-c', status: 'published', item_id: 'i3' },
    { id: 'm4', slug: 'already-draft', status: 'draft', item_id: 'i4' },
    { id: 'm5', slug: 'no-details', status: 'published', item_id: 'i5' },
    { id: 'm8', slug: 'no-item', status: 'published', item_id: null },
  ],
  items: [
    { id: 'i1', status: 'published' },
    { id: 'i2', status: 'draft' },
    { id: 'i3', status: 'published' },
    { id: 'i4', status: 'draft' },
    { id: 'i5', status: 'published' },
  ],
  place_details: [
    { master_id: 'm1', province_code: 'vn' },
    { master_id: 'm2', province_code: 'hcm' },
    { master_id: 'm3', province_code: 'hcm' },
    { master_id: 'm4', province_code: 'vn' },
  ],
});

const baseArgs = (over: Partial<SetStatusArgs> = {}): SetStatusArgs => ({
  slugs: ['hotel-a', 'hotel-b'],
  status: 'draft',
  expectStatus: 'published',
  apply: false,
  ...over,
});

const memoryWriter = () => {
  const snapshots: StatusSnapshot[] = [];
  const writer: SnapshotWriter = async s => {
    snapshots.push(s);
    return '/memory/snapshot.json';
  };
  return { writer, snapshots };
};

test('parseSetStatusArgs is strict', () => {
  assert.deepEqual(parseSetStatusArgs(['--slugs', 'a,b', '--status', 'draft']), {
    slugs: ['a', 'b'],
    status: 'draft',
    expectStatus: 'published',
    apply: false,
  });
  assert.deepEqual(
    parseSetStatusArgs([
      '--slugs',
      'a',
      '--status',
      'archived',
      '--province',
      'hanoi',
      '--expect-status',
      'draft',
      '--apply',
      '--expect',
      '1',
      '--snapshot-dir',
      'snap',
    ]),
    {
      slugs: ['a'],
      status: 'archived',
      province: 'hanoi',
      expectStatus: 'draft',
      apply: true,
      expect: 1,
      snapshotDir: 'snap',
    }
  );
  assert.throws(() => parseSetStatusArgs(['--status', 'draft']), /--slugs is required/);
  assert.throws(() => parseSetStatusArgs(['--slugs', 'a']), /--status is required/);
  assert.throws(
    () => parseSetStatusArgs(['--slugs', 'a', '--status', 'published']),
    /--status must be one of draft, archived/
  );
  assert.throws(
    () => parseSetStatusArgs(['--slugs', 'a', '--status', 'draft', '--apply']),
    /--apply needs --expect/
  );
  assert.throws(
    () => parseSetStatusArgs(['--slugs', 'a', '--status', 'draft', '--snapshot-dir', 'x']),
    /only goes with --apply/
  );
  assert.throws(() => parseSetStatusArgs(['--slugs', 'a,a', '--status', 'draft']), /repeated slug/);
  assert.throws(() => parseSetStatusArgs(['--slugs', 'A b', '--status', 'draft']), /invalid slug/);
  assert.throws(() => parseSetStatusArgs(['--slugs', 'a,,b', '--status', 'draft']), /invalid slug/);
  assert.throws(
    () => parseSetStatusArgs(['--slugs', 'a', '--status', 'draft', '--province', 'VN!']),
    /not a province code/
  );
  assert.throws(
    () => parseSetStatusArgs(['--slugs', 'a', '--status', 'draft', '--expect-status', 'draft']),
    /nothing to change/
  );
  assert.throws(
    () => parseSetStatusArgs(['--slugs', 'a', '--status', 'draft', '--expect=1']),
    /Unknown argument/
  );
  assert.throws(
    () => parseSetStatusArgs(['--slugs', 'a', '--status', 'draft', '--expect', '1x']),
    /whole number/
  );
  assert.throws(
    () => parseSetStatusArgs(['--slugs', 'a', '--slugs', 'b', '--status', 'draft']),
    /--slugs is repeated/
  );
  assert.throws(() => parseSetStatusArgs(['--slugs', 'a', '--status']), /--status needs a value/);
  assert.throws(
    () =>
      parseSetStatusArgs([
        '--slugs',
        'a',
        '--status',
        'draft',
        '--apply',
        '--apply',
        '--expect',
        '1',
      ]),
    /--apply is repeated/
  );
  const many = Array.from({ length: 101 }, (_, i) => `s${i}`).join(',');
  assert.throws(() => parseSetStatusArgs(['--slugs', many, '--status', 'draft']), /1 to 100 slugs/);
  assert.throws(() => parseSetStatusArgs('nope' as unknown as string[]), /must be an array/);
});

test('planStatusChanges lists changes and skips with the reason', async () => {
  const { client } = fakeClient(fresh());
  const plan = await planStatusChanges(
    client,
    baseArgs({
      slugs: ['hotel-a', 'hotel-b', 'already-draft', 'missing', 'no-details'],
      province: 'hcm',
    })
  );
  assert.deepEqual(
    plan.rows.map(r => [r.slug, r.provinceCode, r.newProvince, r.itemStatus, r.itemOtherPublished]),
    [
      ['hotel-a', 'vn', 'hcm', 'published', 0],
      ['hotel-b', 'hcm', null, 'draft', 0],
    ]
  );
  const reasons = Object.fromEntries(plan.skipped.map(s => [s.slug, s.reason]));
  assert.match(reasons['already-draft']!, /status is draft, expected published/);
  assert.match(reasons['missing']!, /no master with this slug/);
  assert.match(reasons['no-details']!, /no place_details row/);
});

test('planStatusChanges without --province lists the current province and never changes it', async () => {
  const { client } = fakeClient(fresh());
  const plan = await planStatusChanges(client, baseArgs({ slugs: ['hotel-a', 'no-details'] }));
  assert.deepEqual(
    plan.rows.map(r => [r.slug, r.provinceCode, r.newProvince]),
    [
      ['hotel-a', 'vn', null],
      ['no-details', null, null],
    ]
  );
  assert.equal(plan.skipped.length, 0);
});

test('planStatusChanges counts other published masters on a shared Item, not those in the plan', async () => {
  const tables = fresh();
  tables.master_products.push(
    { id: 'm6', slug: 'hotel-a-twin', status: 'published', item_id: 'i1' },
    { id: 'm7', slug: 'hotel-a-old', status: 'draft', item_id: 'i1' }
  );
  const { client } = fakeClient(tables);
  const one = await planStatusChanges(client, baseArgs({ slugs: ['hotel-a'] }));
  assert.equal(one.rows[0]!.itemOtherPublished, 1);
  const both = await planStatusChanges(client, baseArgs({ slugs: ['hotel-a', 'hotel-a-twin'] }));
  assert.deepEqual(
    both.rows.map(r => r.itemOtherPublished),
    [0, 0]
  );
});

test('dry run writes nothing and takes no snapshot', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  const result = await setMasterStatusWith(client, baseArgs({ province: 'hcm' }), writer);
  assert.equal(result.written, 0);
  assert.equal(result.snapshotPath, null);
  assert.equal(result.plan.rows.length, 2);
  assert.deepEqual(writes, []);
  assert.deepEqual(snapshots, []);
  assert.equal(tables.master_products[0]!.status, 'published');
});

test('apply with a wrong --expect stops before the snapshot and any write', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  await assert.rejects(
    setMasterStatusWith(client, baseArgs({ apply: true, expect: 3 }), writer),
    /--expect 3 does not match the plan \(2 master\(s\)\): nothing written/
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(snapshots, []);
});

test('a skipped slug changes the count, so --expect must name the writable rows', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const { writer } = memoryWriter();
  await assert.rejects(
    setMasterStatusWith(
      client,
      baseArgs({ slugs: ['hotel-a', 'already-draft'], apply: true, expect: 2 }),
      writer
    ),
    /does not match the plan \(1 master/
  );
  assert.deepEqual(writes, []);
  const ok = await setMasterStatusWith(
    client,
    baseArgs({ slugs: ['hotel-a', 'already-draft'], apply: true, expect: 1 }),
    writer
  );
  assert.equal(ok.written, 1);
  assert.equal(tables.master_products[3]!.status, 'draft');
});

test('apply takes the snapshot first, then writes master and province, and the Item follows by trigger', async () => {
  const tables = fresh();
  const { client, writes, conditions } = fakeClient(tables);
  const order: string[] = [];
  const snapshots: StatusSnapshot[] = [];
  const writer: SnapshotWriter = async s => {
    order.push(`snapshot(writes so far: ${writes.length})`);
    snapshots.push(s);
    return '/memory/snap.json';
  };
  const result = await setMasterStatusWith(
    client,
    baseArgs({
      slugs: ['hotel-a', 'clinic-c'],
      status: 'archived',
      province: 'hcm',
      apply: true,
      expect: 2,
    }),
    writer
  );
  assert.deepEqual(order, ['snapshot(writes so far: 0)']);
  assert.equal(result.written, 2);
  assert.equal(result.snapshotPath, '/memory/snap.json');
  assert.equal(tables.master_products[0]!.status, 'archived');
  assert.equal(tables.master_products[2]!.status, 'archived');
  // The job writes no Item: the trigger moved them, and only them.
  assert.equal(writes.filter(w => w.startsWith('items:')).length, 0);
  assert.equal(tables.items[0]!.status, 'archived');
  assert.equal(tables.items[2]!.status, 'archived');
  // Every update repeats the old value as a condition.
  assert.deepEqual(conditions, [
    'master_products:m1:id=m1,status=published',
    'place_details:m1:master_id=m1,province_code=vn',
    'master_products:m3:id=m3,status=published',
  ]);
  assert.equal(tables.place_details[0]!.province_code, 'hcm');
  assert.equal(tables.place_details[2]!.province_code, 'hcm');
  // The unnamed masters and Items are untouched.
  assert.equal(tables.master_products[1]!.status, 'published');
  assert.equal(tables.items[1]!.status, 'draft');
  // hotel-a changes province vn -> hcm; clinic-c is already hcm and keeps its row.
  assert.equal(writes.filter(w => w.startsWith('place_details:')).length, 1);
  const snap = snapshots[0]!;
  assert.equal(snap.job, 'set-master-status');
  assert.equal(snap.newStatus, 'archived');
  assert.deepEqual(
    snap.rows.map(r => [r.slug, r.restore.masterStatus, r.restore.provinceCode]),
    [
      ['hotel-a', 'published', 'vn'],
      ['clinic-c', 'published', 'hcm'],
    ]
  );
});

test('an Item that another published master still backs stays published', async () => {
  const tables = fresh();
  tables.master_products.push({
    id: 'm6',
    slug: 'hotel-a-twin',
    status: 'published',
    item_id: 'i1',
  });
  const { client } = fakeClient(tables);
  const { writer } = memoryWriter();
  const result = await setMasterStatusWith(
    client,
    baseArgs({ slugs: ['hotel-a'], apply: true, expect: 1 }),
    writer
  );
  assert.equal(result.plan.rows[0]!.itemOtherPublished, 1);
  assert.equal(tables.master_products[0]!.status, 'draft');
  assert.equal(tables.items[0]!.status, 'published');
});

test('a master without an Item is skipped, since the status trigger would create one', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const { writer } = memoryWriter();
  const plan = await planStatusChanges(client, baseArgs({ slugs: ['no-item'] }));
  assert.equal(plan.rows.length, 0);
  assert.match(plan.skipped[0]!.reason, /no Item \(item_id is null\)/);
  await assert.rejects(
    setMasterStatusWith(client, baseArgs({ slugs: ['no-item'], apply: true, expect: 1 }), writer),
    /--expect 1 does not match the plan \(0 master/
  );
  assert.deepEqual(writes, []);
});

test('a province no place uses is rejected before anything is read or written', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  await assert.rejects(
    setMasterStatusWith(
      client,
      baseArgs({ slugs: ['hotel-a'], province: 'hcmm', apply: true, expect: 1 }),
      writer
    ),
    /--province hcmm is not used by any place_details row/
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(snapshots, []);
  assert.throws(
    () => parseSetStatusArgs(['--slugs', 'a', '--status', 'draft', '--province', 'vn']),
    /unresolved placeholder/
  );
});

test('a master that changed after the plan is not overwritten and stops the run', async () => {
  const tables = fresh();
  // Between the read and the write, hotel-b was drafted by someone else: its status condition no
  // longer matches, so the update touches nothing. Without that condition this would overwrite it.
  const { client, conditions } = fakeClient(tables, {
    beforeUpdate: (key, t) => {
      if (key === 'master_products:m2') t.master_products[1]!.status = 'archived';
    },
  });
  const { writer } = memoryWriter();
  await assert.rejects(
    setMasterStatusWith(client, baseArgs({ apply: true, expect: 2 }), writer),
    /Master hotel-b changed since the read .*stopped \(1 written before it\)/
  );
  assert.equal(tables.master_products[0]!.status, 'draft');
  assert.equal(tables.master_products[1]!.status, 'archived');
  assert.ok(conditions.includes('master_products:m2:id=m2,status=published'));
});

test('a province that changed after the plan is not overwritten and stops the run', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, {
    beforeUpdate: (key, t) => {
      if (key === 'place_details:m1') t.place_details[0]!.province_code = 'hn';
    },
  });
  const { writer } = memoryWriter();
  await assert.rejects(
    setMasterStatusWith(
      client,
      baseArgs({ slugs: ['hotel-a'], province: 'hcm', apply: true, expect: 1 }),
      writer
    ),
    /Province of hotel-a changed since the read .*master written, 0 written before it/
  );
  assert.equal(tables.place_details[0]!.province_code, 'hn');
});

test('a failed update names the slug and what was written before it', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, { failUpdateOn: 'master_products:m2' });
  const { writer } = memoryWriter();
  await assert.rejects(
    setMasterStatusWith(client, baseArgs({ apply: true, expect: 2 }), writer),
    /Updating master hotel-b failed: boom \(1 written before it\)/
  );
});

test('a failed province update stops after the master was written and says so', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, { failUpdateOn: 'place_details:m1' });
  const { writer } = memoryWriter();
  await assert.rejects(
    setMasterStatusWith(
      client,
      baseArgs({ slugs: ['hotel-a'], province: 'hcm', apply: true, expect: 1 }),
      writer
    ),
    /Updating province of hotel-a failed: boom \(master written, 0 written before it\)/
  );
});

test('a snapshot that cannot be written stops the run before any write', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const writer: SnapshotWriter = async () => {
    throw new Error('disk full');
  };
  await assert.rejects(
    setMasterStatusWith(client, baseArgs({ apply: true, expect: 2 }), writer),
    /disk full/
  );
  assert.deepEqual(writes, []);
  assert.equal(tables.master_products[0]!.status, 'published');
});

test('apply with an empty plan and --expect 0 writes nothing and no snapshot', async () => {
  const { client, writes } = fakeClient(fresh());
  const { writer, snapshots } = memoryWriter();
  const result = await setMasterStatusWith(
    client,
    baseArgs({ slugs: ['already-draft'], apply: true, expect: 0 }),
    writer
  );
  assert.equal(result.written, 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(snapshots, []);
});

test('a read error fails the run', async () => {
  const broken = {
    from: () => ({
      select: () => ({
        in: () => Promise.resolve({ data: null, error: { message: 'no access' } }),
      }),
    }),
  } as unknown as RateSupabaseClient;
  await assert.rejects(
    setMasterStatusWith(broken, baseArgs(), async () => '/x'),
    /Failed to read master_products: no access/
  );
});

test('buildStatusSnapshot carries the restore values and the args', () => {
  const snap = buildStatusSnapshot(
    {
      rows: [
        {
          slug: 'a',
          masterId: 'm',
          itemId: 'i',
          masterStatus: 'published',
          itemStatus: 'published',
          itemOtherPublished: 0,
          provinceCode: 'vn',
          newStatus: 'draft',
          newProvince: 'hcm',
        },
      ],
      skipped: [],
    },
    baseArgs({ province: 'hcm' }),
    new Date('2026-12-06T00:00:00.000Z')
  );
  assert.equal(snap.createdAt, '2026-12-06T00:00:00.000Z');
  assert.equal(snap.newProvince, 'hcm');
  assert.deepEqual(snap.rows[0]!.restore, { masterStatus: 'published', provinceCode: 'vn' });
});

test('the file snapshot writer writes, reads back and never overwrites', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-'));
  try {
    const snap = buildStatusSnapshot(
      { rows: [], skipped: [] },
      baseArgs(),
      new Date('2026-12-06T01:02:03.456Z')
    );
    const writer = createFileSnapshotWriter(dir);
    const file = await writer(snap);
    assert.match(path.basename(file), /^set-master-status-2026-12-06T01-02-03-456Z\.json$/);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), JSON.parse(JSON.stringify(snap)));
    await assert.rejects(writer(snap), /EEXIST/);
    assert.equal((await readdir(dir)).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
