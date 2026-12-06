/**
 * DOS/Rate#3028: the guarded clear-zero-count-stars job. A fake rate client serves `products` and
 * `items`, applies `update ... eq ... select` to its rows, and records writes and RPC calls.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildStarSnapshot,
  clearZeroCountStarsWith,
  createFileSnapshotWriter,
  parseClearStarsArgs,
  planClearStars,
  type ClearStarsArgs,
  type SnapshotWriter,
  type StarSnapshot,
} from '../jobs/clear-zero-count-stars.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

interface Tables {
  products: Row[];
  items: Row[];
}

interface FakeOpts {
  failUpdateOn?: string;
  failRpcOn?: string;
  /** Called with the listing id right before an update matches its rows. */
  beforeUpdate?: (id: string, tables: Tables) => void;
  readError?: string;
}

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fakeClient(tables: Tables, opts: FakeOpts = {}) {
  const writes: string[] = [];
  const conditions: string[] = [];
  const rpcs: string[] = [];
  const reads: string[] = [];
  const client = {
    rpc(name: string, params: Record<string, string>) {
      const key = `${name}(${Object.values(params).join(',')})`;
      rpcs.push(key);
      if (opts.failRpcOn === key)
        return Promise.resolve({ data: null, error: { message: 'rpc boom' } });
      return Promise.resolve({ data: null, error: null });
    },
    from(table: keyof Tables) {
      const rows = tables[table];
      const eq: Array<[string, unknown]> = [];
      const gt: Array<[string, number]> = [];
      let inFilter: [string, unknown[]] | null = null;
      let updateValues: Row | null = null;
      let limit = Infinity;
      const matching = () =>
        rows
          .filter(r => eq.every(([c, v]) => String(r[c]) === String(v)))
          .filter(r => gt.every(([c, v]) => Number(r[c]) > v))
          .filter(r => !inFilter || inFilter[1].includes(r[inFilter[0]]));
      const builder = {
        select(_cols: string) {
          if (updateValues === null) return builder;
          const values = updateValues;
          const id = String(eq.find(([c]) => c === 'id')?.[1] ?? '');
          conditions.push(`${table}:${id}:${eq.map(([c, v]) => `${c}=${String(v)}`).join(',')}`);
          opts.beforeUpdate?.(id, tables);
          if (opts.failUpdateOn === id) {
            return Promise.resolve({ data: null, error: { message: 'boom' } });
          }
          const hit = matching();
          for (const r of hit) Object.assign(r, values);
          writes.push(`${table}:${hit.map(r => String(r.id)).join(',')}:${JSON.stringify(values)}`);
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null });
        },
        in(c: string, v: unknown[]) {
          inFilter = [c, v];
          return builder;
        },
        update(values: Row) {
          updateValues = values;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
        gt(c: string, v: number) {
          gt.push([c, v]);
          return builder;
        },
        order(_c: string, _o: unknown) {
          return builder;
        },
        limit(n: number) {
          limit = n;
          return builder;
        },
        then(onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void) {
          reads.push(table);
          if (opts.readError) {
            return Promise.resolve({ data: null, error: { message: opts.readError } }).then(
              onFulfilled,
              onRejected
            );
          }
          const data = matching()
            .slice(0, limit)
            .map(r => ({ ...r }));
          return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes, conditions, rpcs, reads };
}

const fresh = (): Tables => ({
  products: [
    // Star without reviews: the job's target. Two listings of one master and Item.
    {
      id: U(1),
      origin: 'crawl',
      rating_star: '5.00',
      rating_count: 0,
      cluster_id: U(101),
      item_id: U(201),
    },
    {
      id: U(2),
      origin: 'crawl',
      rating_star: '4.50',
      rating_count: 0,
      cluster_id: U(101),
      item_id: U(201),
    },
    {
      id: U(3),
      origin: 'crawl',
      rating_star: '5.00',
      rating_count: 0,
      cluster_id: U(102),
      item_id: U(202),
    },
    // Not targets: has reviews, no star, user-sourced origin.
    {
      id: U(4),
      origin: 'crawl',
      rating_star: '4.80',
      rating_count: 12,
      cluster_id: U(103),
      item_id: U(203),
    },
    {
      id: U(5),
      origin: 'crawl',
      rating_star: '0.00',
      rating_count: 0,
      cluster_id: U(103),
      item_id: U(203),
    },
    {
      id: U(6),
      origin: 'user',
      rating_star: '5.00',
      rating_count: 0,
      cluster_id: U(104),
      item_id: U(204),
    },
  ],
  items: [
    { id: U(201), slug: 'item-one' },
    { id: U(202), slug: 'item-two' },
  ],
});

const baseArgs = (over: Partial<ClearStarsArgs> = {}): ClearStarsArgs => ({
  apply: false,
  ...over,
});

const memoryWriter = () => {
  const snapshots: StarSnapshot[] = [];
  const writer: SnapshotWriter = async s => {
    snapshots.push(s);
    return '/memory/snapshot.json';
  };
  return { writer, snapshots };
};

test('parseClearStarsArgs is strict', () => {
  assert.deepEqual(parseClearStarsArgs([]), { apply: false });
  assert.deepEqual(parseClearStarsArgs(['--apply', '--expect', '7', '--snapshot-dir', 'snap']), {
    apply: true,
    expect: 7,
    snapshotDir: 'snap',
  });
  assert.deepEqual(parseClearStarsArgs(['--expect', '7']), { apply: false, expect: 7 });
  assert.throws(() => parseClearStarsArgs(['--apply']), /--apply needs --expect/);
  assert.throws(() => parseClearStarsArgs(['--snapshot-dir', 'x']), /only goes with --apply/);
  assert.throws(() => parseClearStarsArgs(['--expect=7']), /Unknown argument/);
  assert.throws(() => parseClearStarsArgs(['--expect', '7x']), /whole number/);
  assert.throws(() => parseClearStarsArgs(['--expect', '-1']), /whole number/);
  assert.throws(() => parseClearStarsArgs(['--expect']), /--expect needs a value/);
  assert.throws(
    () => parseClearStarsArgs(['--expect', '1', '--expect', '1']),
    /--expect is repeated/
  );
  assert.throws(
    () => parseClearStarsArgs(['--apply', '--apply', '--expect', '1']),
    /--apply is repeated/
  );
  assert.throws(() => parseClearStarsArgs(['--slugs', 'a']), /Unknown argument/);
  assert.throws(
    () => parseClearStarsArgs(['--apply', '--expect', '1', '--snapshot-dir', ' ']),
    /--snapshot-dir is empty/
  );
  assert.throws(() => parseClearStarsArgs('nope' as unknown as string[]), /must be an array/);
});

test('planClearStars lists only crawled listings with a star and zero reviews', async () => {
  const { client } = fakeClient(fresh());
  const plan = await planClearStars(client);
  assert.deepEqual(
    plan.listings.map(l => [l.id, l.star, l.itemSlug]),
    [
      [U(1), '5.00', 'item-one'],
      [U(2), '4.50', 'item-one'],
      [U(3), '5.00', 'item-two'],
    ]
  );
  assert.deepEqual(plan.masterIds, [U(101), U(102)]);
  assert.deepEqual(plan.itemIds, [U(201), U(202)]);
  assert.deepEqual(plan.skipped, []);
});

test('planClearStars reports a row it cannot read and refuses a huge match', async () => {
  const tables = fresh();
  tables.products.push({
    id: U(7),
    origin: 'crawl',
    rating_star: '123.456789',
    rating_count: 0,
    cluster_id: null,
    item_id: null,
  });
  const plan = await planClearStars(fakeClient(tables).client);
  assert.equal(plan.listings.length, 3);
  assert.deepEqual(plan.skipped, [{ id: U(7), reason: 'rating_star is not a plain number' }]);

  const big = fresh();
  for (let i = 0; i < 501; i += 1) {
    big.products.push({
      id: U(1000 + i),
      origin: 'crawl',
      rating_star: '5.00',
      rating_count: 0,
      cluster_id: null,
      item_id: null,
    });
  }
  await assert.rejects(planClearStars(fakeClient(big).client), /More than 500 listings match/);
});

test('dry run writes nothing, takes no snapshot and calls no RPC', async () => {
  const tables = fresh();
  const { client, writes, rpcs } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  const result = await clearZeroCountStarsWith(client, baseArgs(), writer);
  assert.equal(result.written, 0);
  assert.equal(result.snapshotPath, null);
  assert.equal(result.plan.listings.length, 3);
  assert.deepEqual(writes, []);
  assert.deepEqual(rpcs, []);
  assert.deepEqual(snapshots, []);
  assert.equal(tables.products[0]!.rating_star, '5.00');
});

test('apply with a wrong --expect stops before the snapshot and any write', async () => {
  const tables = fresh();
  const { client, writes, rpcs } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  await assert.rejects(
    clearZeroCountStarsWith(client, baseArgs({ apply: true, expect: 7 }), writer),
    /--expect 7 does not match the plan \(3 listing\(s\)\): nothing written/
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(rpcs, []);
  assert.deepEqual(snapshots, []);
});

test('apply takes the snapshot first, clears the stars with guards, then refreshes masters before Items', async () => {
  const tables = fresh();
  const { client, writes, conditions, rpcs } = fakeClient(tables);
  const order: string[] = [];
  const snapshots: StarSnapshot[] = [];
  const writer: SnapshotWriter = async s => {
    order.push(`snapshot(writes so far: ${writes.length}, rpcs so far: ${rpcs.length})`);
    snapshots.push(s);
    return '/memory/snap.json';
  };
  const result = await clearZeroCountStarsWith(
    client,
    baseArgs({ apply: true, expect: 3 }),
    writer
  );
  assert.deepEqual(order, ['snapshot(writes so far: 0, rpcs so far: 0)']);
  assert.equal(result.written, 3);
  assert.equal(result.refreshed, 4);
  assert.equal(result.snapshotPath, '/memory/snap.json');
  assert.deepEqual(
    tables.products.map(p => p.rating_star),
    [0, 0, 0, '4.80', '0.00', '5.00']
  );
  // Every update repeats the old star and the zero count as conditions.
  assert.deepEqual(conditions, [
    `products:${U(1)}:id=${U(1)},origin=crawl,rating_star=5.00,rating_count=0`,
    `products:${U(2)}:id=${U(2)},origin=crawl,rating_star=4.50,rating_count=0`,
    `products:${U(3)}:id=${U(3)},origin=crawl,rating_star=5.00,rating_count=0`,
  ]);
  assert.deepEqual(rpcs, [
    `refresh_master_market_stats(${U(101)})`,
    `refresh_master_market_stats(${U(102)})`,
    `refresh_item_stats(${U(201)})`,
    `refresh_item_stats(${U(202)})`,
  ]);
  const snap = snapshots[0]!;
  assert.equal(snap.job, 'clear-zero-count-stars');
  assert.deepEqual(
    snap.listings.map(l => [l.id, l.ratingStar, l.ratingCount, l.masterId, l.itemId]),
    [
      [U(1), '5.00', 0, U(101), U(201)],
      [U(2), '4.50', 0, U(101), U(201)],
      [U(3), '5.00', 0, U(102), U(202)],
    ]
  );
});

test('a listing that gained a review after the plan is not overwritten and stops the run', async () => {
  const tables = fresh();
  const { client, rpcs } = fakeClient(tables, {
    beforeUpdate: (id, t) => {
      if (id === U(2)) t.products[1]!.rating_count = 3;
    },
  });
  const { writer } = memoryWriter();
  await assert.rejects(
    clearZeroCountStarsWith(client, baseArgs({ apply: true, expect: 3 }), writer),
    new RegExp(`Listing ${U(2)} changed since the read .*stopped \\(1 written before it, snapshot `)
  );
  assert.equal(tables.products[0]!.rating_star, 0);
  assert.equal(tables.products[1]!.rating_star, '4.50');
  assert.equal(tables.products[2]!.rating_star, '5.00');
  // The stopped run still refreshes the master and Item of the one listing it cleared (a re-run
  // would no longer list it).
  assert.deepEqual(rpcs, [
    `refresh_master_market_stats(${U(101)})`,
    `refresh_item_stats(${U(201)})`,
  ]);
});

test('a listing whose star changed after the plan is not overwritten', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, {
    beforeUpdate: (id, t) => {
      if (id === U(1)) t.products[0]!.rating_star = '3.00';
    },
  });
  const { writer } = memoryWriter();
  await assert.rejects(
    clearZeroCountStarsWith(client, baseArgs({ apply: true, expect: 3 }), writer),
    /changed since the read .*\(0 written before it, snapshot /
  );
  assert.equal(tables.products[0]!.rating_star, '3.00');
});

test('a failed update names the listing and what was written before it', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, { failUpdateOn: U(3) });
  const { writer } = memoryWriter();
  await assert.rejects(
    clearZeroCountStarsWith(client, baseArgs({ apply: true, expect: 3 }), writer),
    new RegExp(`Updating listing ${U(3)} failed: boom \\(2 written before it, snapshot `)
  );
});

test('a failed refresh does not stop the other refreshes and is reported with the snapshot', async () => {
  const tables = fresh();
  const { client, rpcs } = fakeClient(tables, {
    failRpcOn: `refresh_master_market_stats(${U(101)})`,
  });
  const { writer } = memoryWriter();
  await assert.rejects(
    clearZeroCountStarsWith(client, baseArgs({ apply: true, expect: 3 }), writer),
    /3 star\(s\) cleared, snapshot \/memory\/snapshot\.json, but 1 refresh\(es\) failed; .*refresh_master_market_stats\(.*101\): rpc boom/
  );
  assert.equal(rpcs.length, 4);
  assert.equal(tables.products[0]!.rating_star, 0);
});

test('a snapshot that cannot be written stops the run before any write', async () => {
  const tables = fresh();
  const { client, writes, rpcs } = fakeClient(tables);
  const writer: SnapshotWriter = async () => {
    throw new Error('disk full');
  };
  await assert.rejects(
    clearZeroCountStarsWith(client, baseArgs({ apply: true, expect: 3 }), writer),
    /disk full/
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(rpcs, []);
  assert.equal(tables.products[0]!.rating_star, '5.00');
});

test('apply refuses when a matching row could not be read cleanly', async () => {
  const tables = fresh();
  tables.products.push({
    id: U(7),
    origin: 'crawl',
    rating_star: '123.456789',
    rating_count: 0,
    cluster_id: null,
    item_id: null,
  });
  const { client, writes } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  await assert.rejects(
    clearZeroCountStarsWith(client, baseArgs({ apply: true, expect: 3 }), writer),
    /1 listing\(s\) could not be read cleanly: nothing written/
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(snapshots, []);
});

test('apply with nothing to clear and --expect 0 writes nothing and no snapshot', async () => {
  const tables = fresh();
  tables.products = tables.products.filter(p => Number(p.rating_count) > 0);
  const { client, writes, rpcs } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  const result = await clearZeroCountStarsWith(
    client,
    baseArgs({ apply: true, expect: 0 }),
    writer
  );
  assert.equal(result.written, 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(rpcs, []);
  assert.deepEqual(snapshots, []);
});

test('a read error fails the run', async () => {
  const { client } = fakeClient(fresh(), { readError: 'no access' });
  await assert.rejects(
    clearZeroCountStarsWith(client, baseArgs(), async () => '/x'),
    /Failed to read products: no access/
  );
});

test('buildStarSnapshot carries the restore values', () => {
  const snap = buildStarSnapshot(
    {
      listings: [
        { id: U(1), star: '5.00', masterId: U(101), itemId: U(201), itemSlug: 'item-one' },
      ],
      skipped: [],
      masterIds: [U(101)],
      itemIds: [U(201)],
    },
    new Date('2026-12-06T00:00:00.000Z')
  );
  assert.equal(snap.createdAt, '2026-12-06T00:00:00.000Z');
  assert.deepEqual(snap.listings[0], {
    id: U(1),
    ratingStar: '5.00',
    ratingCount: 0,
    masterId: U(101),
    itemId: U(201),
    itemSlug: 'item-one',
  });
});

test('the file snapshot writer writes, reads back and never overwrites', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'clear-zero-count-stars-'));
  try {
    const snap = buildStarSnapshot(
      { listings: [], skipped: [], masterIds: [], itemIds: [] },
      new Date('2026-12-06T01:02:03.456Z')
    );
    const writer = createFileSnapshotWriter(dir);
    const file = await writer(snap);
    assert.match(path.basename(file), /^clear-zero-count-stars-2026-12-06T01-02-03-456Z\.json$/);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), JSON.parse(JSON.stringify(snap)));
    await assert.rejects(writer(snap), /EEXIST/);
    assert.equal((await readdir(dir)).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stars that arrive as numbers (what PostgREST sends) are cleared with the same guards', async () => {
  const tables = fresh();
  tables.products = [
    {
      id: U(1),
      origin: 'crawl',
      rating_star: 5,
      rating_count: 0,
      cluster_id: U(101),
      item_id: U(201),
    },
  ];
  const { client, conditions } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  const result = await clearZeroCountStarsWith(
    client,
    baseArgs({ apply: true, expect: 1 }),
    writer
  );
  assert.equal(result.written, 1);
  assert.equal(snapshots[0]!.listings[0]!.ratingStar, '5');
  assert.deepEqual(conditions, [
    `products:${U(1)}:id=${U(1)},origin=crawl,rating_star=5,rating_count=0`,
  ]);
});
