/**
 * DOS/Rate#3081: the guarded set-names-from-seeds job. A fake rate client serves `master_products`
 * and `items`, applies `update ... eq ... select` to its rows, and records every condition.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildNameSnapshot,
  createFileSnapshotWriter,
  itemKeyOf,
  itemNameOf,
  parseNameSnapshot,
  parseSetNamesArgs,
  planRevert,
  planNames,
  seedNamesByKey,
  setNamesFromSeedsWith,
  type NameSnapshot,
  type SetNamesArgs,
  type SnapshotWriter,
} from '../jobs/set-names-from-seeds.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;
interface Tables {
  master_products: Row[];
  items: Row[];
}
interface FakeOpts {
  failUpdateOn?: string;
  /** Called with `<table>:<id>` right before an update matches its rows. */
  beforeUpdate?: (key: string, tables: Tables) => void;
}

function fakeClient(tables: Tables, opts: FakeOpts = {}) {
  const writes: string[] = [];
  /** The `eq` conditions of every update, as `<table>:<id>:<col>=<value>,...`. */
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
          const id = String(eq.find(([c]) => c === 'id')?.[1] ?? '');
          conditions.push(`${table}:${id}:${eq.map(([c, v]) => `${c}=${String(v)}`).join(',')}`);
          opts.beforeUpdate?.(`${table}:${id}`, tables);
          const hit = matching();
          if (opts.failUpdateOn === `${table}:${id}`) {
            return Promise.resolve({ data: null, error: { message: 'boom' } });
          }
          for (const r of hit) Object.assign(r, values);
          if (hit.length > 0) {
            writes.push(
              `${table}:${hit.map(r => String(r.id)).join(',')}:${JSON.stringify(values)}`
            );
          }
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null });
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

const W8 = 'samsung:galaxy-watch8-44mm:32gb';
const W9 = 'samsung:galaxy-watch9-40mm:32gb';
const SEED_NAMES = new Map([
  [W8, 'Samsung Galaxy Watch8 44mm'],
  [W9, 'Samsung Galaxy Watch9 40mm'],
  ['samsung:galaxy-watch8-40mm:32gb', 'Samsung Galaxy Watch8 40mm'],
]);

/** The two survivors of the #3026 re-key: sized keys, unsized names. */
const fresh = (): Tables => ({
  master_products: [
    { id: 'm8', model_key: W8, name: 'Samsung Galaxy Watch8', status: 'published', item_id: 'i8' },
    { id: 'm9', model_key: W9, name: 'Samsung Galaxy Watch9', status: 'published', item_id: 'i9' },
  ],
  items: [
    {
      id: 'i8',
      item_key: 'samsung:galaxy-watch8-44mm',
      name: 'Samsung Galaxy Watch8',
      status: 'published',
    },
    {
      id: 'i9',
      item_key: 'samsung:galaxy-watch9-40mm',
      name: 'Samsung Galaxy Watch9',
      status: 'published',
    },
  ],
});

const baseArgs = (over: Partial<SetNamesArgs> = {}): SetNamesArgs => ({
  keys: [W8, W9],
  apply: false,
  ...over,
});

const memoryWriter = () => {
  const snapshots: NameSnapshot[] = [];
  const writer: SnapshotWriter = async s => {
    snapshots.push(s);
    return '/memory/snapshot.json';
  };
  return { writer, snapshots };
};

test('parseSetNamesArgs is strict', () => {
  assert.deepEqual(parseSetNamesArgs(['--keys', `${W8},${W9}`]), { keys: [W8, W9], apply: false });
  assert.deepEqual(
    parseSetNamesArgs(['--keys', W8, '--apply', '--expect', '2', '--snapshot-dir', 'snap']),
    { keys: [W8], apply: true, expect: 2, snapshotDir: 'snap' }
  );
  assert.throws(() => parseSetNamesArgs([]), /--keys \(or --revert <snapshot>\) is required/);
  assert.throws(() => parseSetNamesArgs(['--keys', W8, '--apply']), /--apply needs --expect/);
  assert.throws(
    () => parseSetNamesArgs(['--keys', W8, '--snapshot-dir', 'x']),
    /only goes with --apply/
  );
  assert.throws(() => parseSetNamesArgs(['--keys', `${W8},${W8}`]), /repeated key/);
  assert.throws(() => parseSetNamesArgs(['--keys', 'not-a-key']), /invalid model key/);
  assert.throws(() => parseSetNamesArgs(['--keys', `${W8},,${W9}`]), /invalid model key/);
  assert.throws(() => parseSetNamesArgs(['--keys', W8, '--keys', W9]), /--keys is repeated/);
  assert.throws(() => parseSetNamesArgs(['--keys', W8, '--expect', '1.5']), /whole number/);
  assert.throws(() => parseSetNamesArgs(['--keys', W8, '--expect=1']), /Unknown argument/);
  assert.throws(() => parseSetNamesArgs(['--keys', W8, '--name', 'x']), /Unknown argument/);
  assert.throws(
    () =>
      parseSetNamesArgs(['--keys', Array.from({ length: 21 }, (_, i) => `a:b:c${i}`).join(',')]),
    /1 to 20 model keys/
  );
});

test('seed names come from the real seeds and ignore hostile rows', () => {
  const names = seedNamesByKey();
  assert.equal(names.get(W8), 'Samsung Galaxy Watch8 44mm');
  assert.equal(names.get(W9), 'Samsung Galaxy Watch9 40mm');
  assert.equal(names.get('samsung:galaxy-watch8-44mm-lte:32gb'), 'Samsung Galaxy Watch8 44mm LTE');
  // Two seeds never share a name, or a rename could make two pages read alike.
  const samsung = [...names].filter(([k]) => k.startsWith('samsung:galaxy-watch'));
  assert.equal(new Set(samsung.map(([, n]) => n)).size, samsung.length);
  const hostile = seedNamesByKey([
    { model_key: 'a:b:c', name: '  ' },
    { model_key: 'a:b:d', name: 'x'.repeat(201) },
    { model_key: 'a:b:e', name: 'bad\u0000name' },
    { model_key: 7, name: 'n' },
    null,
    Object.create({ model_key: 'a:b:f', name: 'inherited' }),
    { model_key: 'a:b:g', name: ' Padded ' },
  ]);
  assert.deepEqual([...hostile], [['a:b:g', 'Padded']]);
  assert.equal(itemKeyOf(W8), 'samsung:galaxy-watch8-44mm');
});

test('plan: the two survivors rename their master and Item, a dry run writes nothing', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const plan = await planNames(client, baseArgs(), SEED_NAMES);
  assert.deepEqual(
    plan.writes.map(w => `${w.table}:${w.id}:${w.from}->${w.to}`),
    [
      'items:i8:Samsung Galaxy Watch8->Samsung Galaxy Watch8 44mm',
      'master_products:m8:Samsung Galaxy Watch8->Samsung Galaxy Watch8 44mm',
      'items:i9:Samsung Galaxy Watch9->Samsung Galaxy Watch9 40mm',
      'master_products:m9:Samsung Galaxy Watch9->Samsung Galaxy Watch9 40mm',
    ]
  );
  assert.deepEqual(plan.skipped, []);
  const result = await setNamesFromSeedsWith(client, baseArgs(), async () => '/x', SEED_NAMES);
  assert.equal(result.written, 0);
  assert.deepEqual(writes, []);
  assert.equal(tables.master_products[0]!.name, 'Samsung Galaxy Watch8');
});

test('apply writes the names, nothing else, with the old name as a condition', async () => {
  const tables = fresh();
  const { client, writes, conditions } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  const result = await setNamesFromSeedsWith(
    client,
    baseArgs({ apply: true, expect: 4 }),
    writer,
    SEED_NAMES
  );
  assert.equal(result.written, 4);
  assert.equal(tables.master_products[0]!.name, 'Samsung Galaxy Watch8 44mm');
  assert.equal(tables.items[1]!.name, 'Samsung Galaxy Watch9 40mm');
  // Only `name` is written; slug, keys and status are untouched.
  assert.ok(
    writes.every(w => /:\{"name":"[^"]+"\}$/.test(w)),
    writes.join('\n')
  );
  assert.deepEqual(conditions, [
    'items:i8:id=i8,name=Samsung Galaxy Watch8',
    'master_products:m8:id=m8,name=Samsung Galaxy Watch8',
    'items:i9:id=i9,name=Samsung Galaxy Watch9',
    'master_products:m9:id=m9,name=Samsung Galaxy Watch9',
  ]);
  assert.equal(tables.master_products[0]!.model_key, W8);
  assert.equal(tables.master_products[0]!.status, 'published');
  // The snapshot is written first and carries the restore names.
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0]!.rows[0]!.restore, { name: 'Samsung Galaxy Watch8' });
  // A second run plans nothing and writes nothing.
  const again = await setNamesFromSeedsWith(
    client,
    baseArgs({ apply: true, expect: 0 }),
    writer,
    SEED_NAMES
  );
  assert.equal(again.written, 0);
  assert.deepEqual(
    again.plan.skipped.map(s => s.reason),
    ['already named', 'already named']
  );
  assert.equal(writes.length, 4);
  assert.equal(snapshots.length, 1);
});

test('--expect that differs from the plan stops before any write or snapshot', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  await assert.rejects(
    setNamesFromSeedsWith(client, baseArgs({ apply: true, expect: 3 }), writer, SEED_NAMES),
    /--expect 3 does not match the plan \(4 row\(s\)\): nothing written/
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(snapshots, []);
});

test('skips: not a seed, no master, Item still on the old key, already named, name taken', async () => {
  const tables = fresh();
  tables.master_products.push(
    {
      id: 'm40',
      model_key: 'samsung:galaxy-watch8-40mm:32gb',
      name: 'Samsung Galaxy Watch8',
      status: 'draft',
      item_id: 'i40',
    },
    {
      id: 'mx',
      model_key: 'samsung:galaxy-watch9-44mm:32gb',
      name: 'x',
      status: 'draft',
      item_id: null,
    }
  );
  tables.items.push({
    id: 'i40',
    item_key: 'samsung:galaxy-watch8',
    name: 'Samsung Galaxy Watch8',
    status: 'draft',
  });
  // Another live master already carries the Watch9 name; an archived one does not count.
  tables.master_products.push(
    {
      id: 'dup',
      model_key: 'other:dup:1',
      name: 'Samsung Galaxy Watch9 40mm',
      status: 'published',
      item_id: 'idup',
    },
    {
      id: 'old',
      model_key: 'other:old:1',
      name: 'Samsung Galaxy Watch8 44mm',
      status: 'archived',
      item_id: 'iold',
    }
  );
  const names = new Map(SEED_NAMES);
  const plan = await planNames(
    fakeClient(tables).client,
    baseArgs({
      keys: [W8, W9, 'samsung:galaxy-watch8-40mm:32gb', 'samsung:galaxy-watch9-44mm:32gb', 'x:y:z'],
    }),
    names
  );
  const skip = Object.fromEntries(plan.skipped.map(s => [s.key, s.reason]));
  assert.match(
    skip['samsung:galaxy-watch9-40mm:32gb']!,
    /another live row already carries the name/
  );
  assert.match(
    skip['samsung:galaxy-watch8-40mm:32gb']!,
    /the Item key is samsung:galaxy-watch8, not samsung:galaxy-watch8-40mm/
  );
  assert.match(skip['samsung:galaxy-watch9-44mm:32gb']!, /not a seed model key/);
  assert.match(skip['x:y:z']!, /not a seed model key/);
  // The archived duplicate does not block the Watch8 rename.
  assert.deepEqual(
    plan.writes.map(w => w.id),
    ['i8', 'm8']
  );
  // No master with the key, a wrong Item key and a master without an Item.
  const names2 = new Map([
    ...names,
    ['samsung:galaxy-watch9-44mm-lte:32gb', 'Samsung Galaxy Watch9 44mm LTE'],
    ['samsung:galaxy-watch9-44mm:32gb', 'Samsung Galaxy Watch9 44mm'],
  ]);
  const plan2 = await planNames(
    fakeClient(tables).client,
    baseArgs({
      keys: [
        'samsung:galaxy-watch9-44mm-lte:32gb',
        'samsung:galaxy-watch8-40mm:32gb',
        'samsung:galaxy-watch9-44mm:32gb',
      ],
    }),
    names2
  );
  assert.deepEqual(
    plan2.skipped.map(s => s.reason.slice(0, 20)),
    ['no master with this ', 'the Item key is sams', 'no Item (item_id is ']
  );
  const noItem = fresh();
  noItem.master_products[0]!.item_id = null;
  const plan3 = await planNames(fakeClient(noItem).client, baseArgs({ keys: [W8] }), SEED_NAMES);
  assert.deepEqual(plan3.skipped, [{ key: W8, reason: 'no Item (item_id is null)' }]);
});

test('an Item shared with other masters, or named differently, is left alone', async () => {
  const shared = fresh();
  shared.master_products.push({
    id: 'sib',
    model_key: 'samsung:galaxy-watch8-44mm:64gb',
    name: 'S',
    status: 'published',
    item_id: 'i8',
  });
  const plan = await planNames(fakeClient(shared).client, baseArgs({ keys: [W8] }), SEED_NAMES);
  assert.deepEqual(
    plan.writes.map(w => w.table),
    ['master_products']
  );
  assert.match(
    plan.notes[0]!,
    /is not backed by this master alone \(2 live master\(s\)\), so its name is left alone/
  );
  const odd = fresh();
  odd.items[0]!.name = 'A hand-edited Item name';
  const plan2 = await planNames(fakeClient(odd).client, baseArgs({ keys: [W8] }), SEED_NAMES);
  assert.deepEqual(
    plan2.writes.map(w => w.table),
    ['master_products']
  );
  assert.match(plan2.notes[0]!, /is not the master's/);
});

test('duplicate masters on one key are skipped', async () => {
  const tables = fresh();
  tables.master_products.push({
    id: 'm8b',
    model_key: W8,
    name: 'Samsung Galaxy Watch8',
    status: 'draft',
    item_id: 'i8',
  });
  const plan = await planNames(fakeClient(tables).client, baseArgs({ keys: [W8] }), SEED_NAMES);
  assert.deepEqual(plan.writes, []);
  assert.deepEqual(plan.skipped, [{ key: W8, reason: '2 masters share this model key' }]);
});

test('a name edited between the plan and the write stops the run', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables, {
    beforeUpdate: (key, t) => {
      if (key === 'master_products:m9') t.master_products[1]!.name = 'Edited by someone';
    },
  });
  const { writer } = memoryWriter();
  await assert.rejects(
    setNamesFromSeedsWith(client, baseArgs({ apply: true, expect: 4 }), writer, SEED_NAMES),
    /master_products samsung:galaxy-watch9-40mm:32gb changed since the read \(0 row\(s\) updated, expected 1\): stopped \(3 written before it\)/
  );
  assert.equal(writes.length, 3);
  assert.equal(tables.master_products[1]!.name, 'Edited by someone');
});

test('a failed update names the table, key and what was written before it', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, { failUpdateOn: 'items:i8' });
  const { writer } = memoryWriter();
  await assert.rejects(
    setNamesFromSeedsWith(client, baseArgs({ apply: true, expect: 4 }), writer, SEED_NAMES),
    /Renaming items samsung:galaxy-watch8-44mm:32gb failed: boom \(0 written before it\)/
  );
});

test('a snapshot that cannot be written stops the run before any write', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const writer: SnapshotWriter = async () => {
    throw new Error('disk full');
  };
  await assert.rejects(
    setNamesFromSeedsWith(client, baseArgs({ apply: true, expect: 4 }), writer, SEED_NAMES),
    /disk full/
  );
  assert.deepEqual(writes, []);
  assert.equal(tables.master_products[0]!.name, 'Samsung Galaxy Watch8');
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
    setNamesFromSeedsWith(broken, baseArgs(), async () => '/x', SEED_NAMES),
    /Failed to read master_products: no access/
  );
});

test('the file snapshot writer writes, reads back and never overwrites', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-names-'));
  try {
    const snap = buildNameSnapshot(
      {
        writes: [{ table: 'items', id: 'i', key: W8, from: 'a', to: 'b' }],
        skipped: [],
        notes: [],
      },
      new Date('2026-12-06T01:02:03.456Z')
    );
    const writer = createFileSnapshotWriter(dir);
    const file = await writer(snap);
    assert.match(path.basename(file), /^set-names-from-seeds-2026-12-06T01-02-03-456Z\.json$/);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), JSON.parse(JSON.stringify(snap)));
    assert.deepEqual(snap.rows[0]!.restore, { name: 'a' });
    await assert.rejects(writer(snap), /EEXIST/);
    assert.equal((await readdir(dir)).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an Item name drops a trailing storage, the master name keeps it', async () => {
  assert.equal(
    itemNameOf('Samsung Galaxy Watch Ultra 47mm 32GB'),
    'Samsung Galaxy Watch Ultra 47mm'
  );
  assert.equal(itemNameOf('Samsung Galaxy Watch8 44mm'), 'Samsung Galaxy Watch8 44mm');
  const key = 'samsung:galaxy-watch-ultra:32gb';
  const tables: Tables = {
    master_products: [
      {
        id: 'mu',
        model_key: key,
        name: 'Samsung Galaxy Watch Ultra',
        status: 'published',
        item_id: 'iu',
      },
    ],
    items: [
      {
        id: 'iu',
        item_key: 'samsung:galaxy-watch-ultra',
        name: 'Samsung Galaxy Watch Ultra',
        status: 'published',
      },
    ],
  };
  const names = new Map([[key, 'Samsung Galaxy Watch Ultra 47mm 32GB']]);
  const plan = await planNames(fakeClient(tables).client, baseArgs({ keys: [key] }), names);
  assert.deepEqual(
    plan.writes.map(w => `${w.table}:${w.to}`),
    [
      'items:Samsung Galaxy Watch Ultra 47mm',
      'master_products:Samsung Galaxy Watch Ultra 47mm 32GB',
    ]
  );
});

test('a run that stops after the Item is finished by a rerun', async () => {
  const tables = fresh();
  const { writer } = memoryWriter();
  const first = fakeClient(tables, { failUpdateOn: 'master_products:m8' });
  await assert.rejects(
    setNamesFromSeedsWith(
      first.client,
      baseArgs({ keys: [W8], apply: true, expect: 2 }),
      writer,
      SEED_NAMES
    ),
    /Renaming master_products .* failed: boom \(1 written before it\)/
  );
  assert.equal(tables.items[0]!.name, 'Samsung Galaxy Watch8 44mm');
  assert.equal(tables.master_products[0]!.name, 'Samsung Galaxy Watch8');
  const rerun = fakeClient(tables);
  const result = await setNamesFromSeedsWith(
    rerun.client,
    baseArgs({ keys: [W8], apply: true, expect: 1 }),
    writer,
    SEED_NAMES
  );
  assert.equal(result.written, 1);
  assert.equal(tables.master_products[0]!.name, 'Samsung Galaxy Watch8 44mm');
});

test("an archived master never lets a live master's Item be renamed", async () => {
  const tables = fresh();
  tables.master_products[0]!.status = 'archived';
  tables.master_products.push({
    id: 'live',
    model_key: 'samsung:galaxy-watch8-44mm:64gb',
    name: 'S',
    status: 'published',
    item_id: 'i8',
  });
  const plan = await planNames(fakeClient(tables).client, baseArgs({ keys: [W8] }), SEED_NAMES);
  assert.ok(plan.writes.every(w => w.table === 'master_products'));
  assert.match(plan.notes[0]!, /not backed by this master alone/);
});

test('two keys cannot be given the same name in one plan, repeated keys count once', async () => {
  const tables = fresh();
  const names = new Map([
    [W8, 'Same Name'],
    [W9, 'Same Name'],
  ]);
  const plan = await planNames(fakeClient(tables).client, baseArgs(), names);
  assert.deepEqual([...new Set(plan.writes.map(w => w.key))], [W8]);
  assert.match(plan.skipped[0]!.reason, /the same plan already gives the name "Same Name" to /);
  const dup = await planNames(fakeClient(fresh()).client, baseArgs({ keys: [W8, W8] }), SEED_NAMES);
  assert.equal(dup.writes.length, 2);
});

test('seed names with a quote or backslash are not used', () => {
  const names = seedNamesByKey([
    { model_key: 'a:b:c', name: 'Bad "name"' },
    { model_key: 'a:b:d', name: 'Bad\\name' },
    { model_key: 'a:b:e', name: 'Fine (60)' },
  ]);
  assert.deepEqual([...names.keys()], ['a:b:e']);
});

test('--revert arguments: exclusive with --keys, dry run by default, --apply needs --expect', () => {
  assert.deepEqual(parseSetNamesArgs(['--revert', 'snap.json']), {
    keys: [],
    revert: 'snap.json',
    apply: false,
  });
  assert.deepEqual(
    parseSetNamesArgs(['--revert', 'snap.json', '--apply', '--expect', '4', '--snapshot-dir', 'd']),
    { keys: [], revert: 'snap.json', apply: true, expect: 4, snapshotDir: 'd' }
  );
  assert.throws(
    () => parseSetNamesArgs(['--revert', 'snap.json', '--keys', W8]),
    /cannot be used together/
  );
  assert.throws(
    () => parseSetNamesArgs(['--revert', 'a', '--revert', 'b']),
    /--revert is repeated/
  );
  assert.throws(() => parseSetNamesArgs(['--revert', 'a', '--apply']), /--apply needs --expect/);
  assert.throws(() => parseSetNamesArgs(['--revert']), /--revert needs a value/);
  assert.throws(() => parseSetNamesArgs(['--revert', ' ']), /--revert is empty/);
});

/** Names the two survivors, returning the tables, the snapshot as the job would write it and a reader. */
async function namedWithSnapshot() {
  const tables = fresh();
  const { writer, snapshots } = memoryWriter();
  await setNamesFromSeedsWith(
    fakeClient(tables).client,
    baseArgs({ apply: true, expect: 4 }),
    writer,
    SEED_NAMES
  );
  const text = JSON.stringify(snapshots[0]);
  return { tables, text, read: async () => text };
}
const revertArgs = (over: Partial<SetNamesArgs> = {}): SetNamesArgs => ({
  keys: [],
  revert: 'snap.json',
  apply: false,
  ...over,
});

test('revert: dry run writes nothing, apply puts the old names back with the new name as a condition', async () => {
  const { tables, read } = await namedWithSnapshot();
  const { client, writes, conditions } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  const dry = await setNamesFromSeedsWith(client, revertArgs(), writer, SEED_NAMES, read);
  assert.equal(dry.written, 0);
  assert.equal(dry.plan.writes.length, 4);
  assert.deepEqual(writes, []);
  assert.equal(tables.master_products[0]!.name, 'Samsung Galaxy Watch8 44mm');

  await assert.rejects(
    setNamesFromSeedsWith(client, revertArgs({ apply: true, expect: 3 }), writer, SEED_NAMES, read),
    /--expect 3 does not match the plan \(4 row\(s\)\): nothing written/
  );
  const done = await setNamesFromSeedsWith(
    client,
    revertArgs({ apply: true, expect: 4 }),
    writer,
    SEED_NAMES,
    read
  );
  assert.equal(done.written, 4);
  assert.equal(tables.master_products[0]!.name, 'Samsung Galaxy Watch8');
  assert.equal(tables.items[1]!.name, 'Samsung Galaxy Watch9');
  assert.ok(writes.every(w => /:\{"name":"[^"]+"\}$/.test(w)));
  // Undone in the reverse of the order written (master before Item), each on the new name.
  assert.deepEqual(conditions, [
    'master_products:m9:id=m9,name=Samsung Galaxy Watch9 40mm',
    'items:i9:id=i9,name=Samsung Galaxy Watch9 40mm',
    'master_products:m8:id=m8,name=Samsung Galaxy Watch8 44mm',
    'items:i8:id=i8,name=Samsung Galaxy Watch8 44mm',
  ]);
  // The revert has its own snapshot, so it can be undone too.
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0]!.rows[0]!.restore, { name: 'Samsung Galaxy Watch9 40mm' });
  // A second revert finds every row at its old name and writes nothing.
  const again = await setNamesFromSeedsWith(
    client,
    revertArgs({ apply: true, expect: 0 }),
    writer,
    SEED_NAMES,
    read
  );
  assert.equal(again.written, 0);
  assert.equal(again.plan.skipped.length, 4);
  assert.match(again.plan.skipped[0]!.reason, /already at the old name/);
});

test('revert: a row edited since, a row never written and a missing row are left alone', async () => {
  const { tables, text } = await namedWithSnapshot();
  tables.master_products[0]!.name = 'Edited by someone';
  tables.items[0]!.name = 'Samsung Galaxy Watch8'; // never written (a failed run)
  tables.items.splice(1, 1); // Watch9 Item gone
  const plan = await planRevert(fakeClient(tables).client, parseNameSnapshot(text));
  assert.deepEqual(
    plan.writes.map(w => `${w.table}:${w.id}`),
    ['master_products:m9']
  );
  const reasons = plan.skipped.map(s => s.reason).join('\n');
  assert.match(reasons, /the name is now "Edited by someone"/);
  assert.match(reasons, /already at the old name/);
  assert.match(reasons, /row i9 not found/);
});

test('revert: a name changed between the plan and the write stops the run', async () => {
  const { tables, read } = await namedWithSnapshot();
  const { client } = fakeClient(tables, {
    beforeUpdate: (key, t) => {
      if (key === 'items:i9') t.items[1]!.name = 'Edited by someone';
    },
  });
  await assert.rejects(
    setNamesFromSeedsWith(
      client,
      revertArgs({ apply: true, expect: 4 }),
      memoryWriter().writer,
      SEED_NAMES,
      read
    ),
    /items samsung:galaxy-watch9-40mm:32gb changed since the read \(0 row\(s\) updated, expected 1\): stopped \(1 written before it\)/
  );
});

test('revert: a snapshot that cannot be read or is not ours is refused before any read or write', async () => {
  const { client, writes } = fakeClient(fresh());
  const { writer } = memoryWriter();
  await assert.rejects(
    setNamesFromSeedsWith(
      client,
      revertArgs({ apply: true, expect: 1 }),
      writer,
      SEED_NAMES,
      async () => {
        throw new Error('ENOENT');
      }
    ),
    /Cannot read the snapshot snap\.json: ENOENT/
  );
  await assert.rejects(
    setNamesFromSeedsWith(client, revertArgs(), writer, SEED_NAMES, async () => '{"job":"x"}'),
    /not a set-names-from-seeds snapshot/
  );
  assert.deepEqual(writes, []);
});

test('parseNameSnapshot refuses anything but the shape this job writes', () => {
  const row = {
    table: 'items',
    id: 'i8',
    key: W8,
    from: 'A',
    to: 'B',
    restore: { name: 'A' },
  };
  const snap = (rows: unknown[], job: string = 'set-names-from-seeds') =>
    JSON.stringify({ job, createdAt: 'now', rows });
  assert.deepEqual(parseNameSnapshot(snap([row])), [
    { table: 'items', id: 'i8', key: W8, from: 'A', to: 'B' },
  ]);
  assert.throws(() => parseNameSnapshot(''), /empty or too large/);
  assert.throws(() => parseNameSnapshot('{nope'), /not valid JSON/);
  assert.throws(() => parseNameSnapshot('[]'), /not a set-names-from-seeds snapshot/);
  assert.throws(() => parseNameSnapshot(snap([row], 'other')), /not a set-names-from-seeds/);
  assert.throws(() => parseNameSnapshot(snap([])), /1 to 100 rows/);
  assert.throws(
    () => parseNameSnapshot(snap(Array.from({ length: 101 }, (_, i) => ({ ...row, id: `i${i}` })))),
    /1 to 100 rows/
  );
  assert.throws(() => parseNameSnapshot(snap([{ ...row, table: 'users' }])), /unknown table/);
  assert.throws(() => parseNameSnapshot(snap([{ ...row, id: '' }])), /no usable id/);
  assert.throws(() => parseNameSnapshot(snap([{ ...row, key: 'nope' }])), /no usable model key/);
  assert.throws(() => parseNameSnapshot(snap([{ ...row, to: 'A' }])), /no usable names/);
  assert.throws(() => parseNameSnapshot(snap([{ ...row, from: 7 }])), /no usable names/);
  assert.throws(
    () => parseNameSnapshot(snap([{ ...row, restore: { name: 'Z' } }])),
    /restore name does not match/
  );
  assert.throws(() => parseNameSnapshot(snap([row, row])), /repeats items i8/);
  assert.throws(() => parseNameSnapshot(snap(['x'])), /is not an object/);
});

test('#3558 --only is the --keys list under the shared name', () => {
  const parsed = parseSetNamesArgs(['--only', `${W8},${W9}`]);
  assert.deepEqual(parsed.keys, [W8, W9]);
  assert.deepEqual(parseSetNamesArgs(['--keys', `${W8},${W9}`]).keys, parsed.keys);
  for (const bad of [
    ['--only'],
    ['--only', W8, '--only', W9],
    ['--only', W8, '--keys', W9],
    ['--only', W8, '--revert', 's.json'],
    ['--only', `${W8},${W8}`],
  ]) {
    assert.throws(() => parseSetNamesArgs(bad), Error, bad.join(' '));
  }
});

test('#3558 --only restricts the plan to the named keys', async () => {
  const { client } = fakeClient(fresh());
  const args = parseSetNamesArgs(['--only', W8]);
  const plan = await planNames(client, args, SEED_NAMES);
  assert.deepEqual(
    plan.writes.map(w => `${w.table}:${w.id}`),
    ['items:i8', 'master_products:m8']
  );
});

test('#3558 --only: an unknown key fails the run before any write, unlike --keys which skips it', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const only = parseSetNamesArgs([
    '--only',
    `${W8},samsung:no-such-watch:1gb`,
    '--apply',
    '--expect',
    '2',
  ]);
  await assert.rejects(
    setNamesFromSeedsWith(client, only, async () => '/x', SEED_NAMES),
    /--only names no seed master: samsung:no-such-watch:1gb/
  );
  assert.deepEqual(writes, []);
  const keys = parseSetNamesArgs(['--keys', `${W8},samsung:no-such-watch:1gb`]);
  const result = await setNamesFromSeedsWith(client, keys, async () => '/x', SEED_NAMES);
  assert.equal(result.plan.skipped.length, 1);
});
