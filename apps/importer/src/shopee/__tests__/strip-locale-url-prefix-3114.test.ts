/**
 * DOS/Rate#3114: strip-locale-url-prefix removes a leading /vi, /en or /cs segment from own-site
 * URLs (rate.vn, www.rate.vn) in expert_citations.source_url and item_relations.source_url,
 * behind a dry run, an expected count, a snapshot, per-row conditions and a unique-key check.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStripSnapshot,
  createSupabaseStripStore,
  formatStripPlan,
  parseStripArgs,
  parseStripSnapshot,
  planRevert,
  planStrip,
  rowKey,
  runRevert,
  runStrip,
  stripLocalePrefix,
  URL_TARGETS,
  type StripSnapshot,
  type StripStore,
  type UrlTable,
  type UrlTarget,
} from '../jobs/strip-locale-url-prefix.js';
import { onlyHint } from '../only-filter.js';
import type { RateSupabaseClient } from '../types.js';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** An in-memory pair of tables with the unique key of expert_citations.source_url. */
function fakeStore(rows: Record<UrlTable, Array<{ id: string; url: string }>>) {
  const tables: Record<UrlTable, Array<{ id: string; url: string }>> = {
    expert_citations: rows.expert_citations.map(r => ({ ...r })),
    item_relations: rows.item_relations.map(r => ({ ...r })),
  };
  const updates: Array<{ table: string; id: string; old: string; next: string }> = [];
  let beforeUpdate: ((table: string, id: string) => void) | undefined;
  const store: StripStore = {
    async listCandidateRows(target) {
      return tables[target.table]
        .filter(r => /rate\.vn/i.test(r.url))
        .map(r => ({ table: target.table, id: r.id, url: r.url }));
    },
    async findIdByUrl(target, url) {
      return tables[target.table].find(r => r.url === url)?.id ?? null;
    },
    async readUrl(target, id) {
      return tables[target.table].find(r => r.id === id)?.url ?? null;
    },
    async updateUrl(target, id, oldUrl, newUrl) {
      beforeUpdate?.(target.table, id);
      const row = tables[target.table].find(r => r.id === id);
      if (!row || row.url !== oldUrl) return false;
      if (target.uniqueUrl && tables[target.table].some(r => r.url === newUrl)) {
        throw new Error('duplicate key value violates unique constraint');
      }
      row.url = newUrl;
      updates.push({ table: target.table, id, old: oldUrl, next: newUrl });
      return true;
    },
  };
  return {
    store,
    tables,
    updates,
    onUpdate(fn: (table: string, id: string) => void) {
      beforeUpdate = fn;
    },
  };
}

const own = (p: string) => `https://rate.vn${p}`;

test('stripLocalePrefix: the prefix variants', () => {
  const cases: ReadonlyArray<readonly [string, string | null]> = [
    [own('/vi/chains/starbucks'), own('/chains/starbucks')],
    [own('/vi'), own('/')],
    [own('/vi/'), own('/')],
    [own('/en/x?y'), own('/x?y')],
    [own('/cs#z'), own('/#z')],
    [own('/vi?utm=1'), own('/?utm=1')],
    [
      own('/vi/air-purifiers/lg-as60ghwg0abae#benchmark'),
      own('/air-purifiers/lg-as60ghwg0abae#benchmark'),
    ],
    ['http://www.rate.vn/en/phones', 'http://www.rate.vn/phones'],
    ['HTTPS://RATE.VN/vi/x', 'HTTPS://RATE.VN/x'],
    // One leading segment only.
    [own('/vi/vi/x'), own('/vi/x')],
    // Nothing to strip.
    [own('/chains/starbucks'), null],
    [own('/'), null],
    [own(''), null],
    [own('/vietnam/x'), null],
    [own('/vi-VN/x'), null],
    [own('/VI/x'), null],
    [own('/de/x'), null],
    [own('/x/vi/y'), null],
    ['https://rate.vn', null],
  ];
  for (const [url, expected] of cases) assert.equal(stripLocalePrefix(url), expected, url);
});

test('stripLocalePrefix: other hosts are never touched', () => {
  for (const url of [
    'https://example.com/vi/x',
    'https://rate.vn.example.com/vi/x',
    'https://notrate.vn/vi/x',
    'https://rate.vn@example.com/vi/x',
    'https://example.com/?next=https://rate.vn/vi/x',
    'https://sub.rate.vn/vi/x',
    'https://rate.vn:8443/vi/x',
    'ftp://rate.vn/vi/x',
    '//rate.vn/vi/x',
    'rate.vn/vi/x',
    '/vi/chains/starbucks',
    '',
  ]) {
    assert.equal(stripLocalePrefix(url), null, url);
  }
});

test('parseStripArgs: strict, apply needs expect, revert is its own mode', () => {
  assert.deepEqual(parseStripArgs([]), { apply: false });
  assert.deepEqual(parseStripArgs(['--apply', '--expect', '75']), { apply: true, expect: 75 });
  assert.deepEqual(parseStripArgs(['--apply', '--expect', '1', '--snapshot-dir', 'x']), {
    apply: true,
    expect: 1,
    snapshotDir: 'x',
  });
  assert.deepEqual(parseStripArgs(['--revert', 'a.json']), { apply: false, revert: 'a.json' });
  assert.deepEqual(parseStripArgs(['--revert', 'a.json', '--apply', '--expect', '2']), {
    apply: true,
    expect: 2,
    revert: 'a.json',
  });
  for (const bad of [
    ['--apply'],
    ['--expect', '3'],
    ['--apply', '--expect', 'x'],
    ['--apply', '--expect', '-1'],
    ['--apply', '--apply', '--expect', '1'],
    ['--apply', '--expect', '1', '--expect', '1'],
    ['--snapshot-dir', 'x'],
    ['--revert', 'a.json', '--snapshot-dir', 'x'],
    ['--expect=1'],
    ['--table', 'products'],
    ['--revert'],
    ['stray'],
  ]) {
    assert.throws(() => parseStripArgs(bad), bad.join(' '));
  }
});

test('planStrip: lists every affected row of both tables and nothing else', async () => {
  const { store } = fakeStore({
    expert_citations: [
      { id: ID(1), url: own('/vi/air-purifiers/lg#benchmark') },
      { id: ID(2), url: own('/air-purifiers/other#benchmark') },
      { id: ID(3), url: 'https://example.com/vi/x' },
    ],
    item_relations: [
      { id: ID(11), url: own('/vi/chains/starbucks') },
      { id: ID(12), url: own('/en/chains/starbucks') },
      { id: ID(13), url: 'https://rate.vn.example.com/vi/x' },
      { id: ID(14), url: null as unknown as string },
    ].filter(r => r.url !== null),
  });
  const plan = await planStrip(store);
  assert.equal(plan.changes.length, 3);
  assert.equal(plan.blocked.length, 0);
  assert.deepEqual(
    plan.changes.map(r => [r.table, r.id, r.column, r.oldUrl, r.newUrl]),
    [
      [
        'expert_citations',
        ID(1),
        'source_url',
        own('/vi/air-purifiers/lg#benchmark'),
        own('/air-purifiers/lg#benchmark'),
      ],
      [
        'item_relations',
        ID(11),
        'source_url',
        own('/vi/chains/starbucks'),
        own('/chains/starbucks'),
      ],
      [
        'item_relations',
        ID(12),
        'source_url',
        own('/en/chains/starbucks'),
        own('/chains/starbucks'),
      ],
    ]
  );
  const text = formatStripPlan(plan);
  assert.match(text, /expert_citations 0{8}-0000-4000-8000-000000000001 source_url/);
  assert.match(text, /total: 3 to change, 0 blocked \(expert_citations: 1, item_relations: 2\)/);
});

test('planStrip: a unique-key collision is blocked, a non-unique column is not checked', async () => {
  const { store } = fakeStore({
    expert_citations: [
      // The new URL already belongs to another row.
      { id: ID(1), url: own('/vi/phones/a') },
      { id: ID(2), url: own('/phones/a') },
      // Two planned rows produce the same new URL.
      { id: ID(3), url: own('/vi/phones/b') },
      { id: ID(4), url: own('/en/phones/b') },
      // Free.
      { id: ID(5), url: own('/vi/phones/c') },
    ],
    // item_relations.source_url has no unique key: a repeated URL is fine.
    item_relations: [
      { id: ID(11), url: own('/vi/chains/starbucks') },
      { id: ID(12), url: own('/chains/starbucks') },
    ],
  });
  const plan = await planStrip(store);
  assert.deepEqual(plan.blocked.map(r => r.id).sort(), [ID(1), ID(3), ID(4)].sort());
  assert.match(plan.blocked.find(r => r.id === ID(1))!.blocked!, /row .*0002 already holds/);
  assert.match(plan.blocked.find(r => r.id === ID(3))!.blocked!, /produces the same new URL/);
  assert.deepEqual(plan.changes.map(r => r.id).sort(), [ID(11), ID(5)].sort());
  assert.match(formatStripPlan(plan), /BLOCKED expert_citations/);
  assert.equal(URL_TARGETS.find(t => t.table === 'item_relations')!.uniqueUrl, false);
});

test('dry run writes nothing and takes no snapshot', async () => {
  const { store, updates } = fakeStore({
    expert_citations: [{ id: ID(1), url: own('/vi/x') }],
    item_relations: [{ id: ID(11), url: own('/vi/y') }],
  });
  let snapshots = 0;
  const result = await runStrip(
    store,
    { apply: false },
    {
      writeSnapshot: async () => {
        snapshots += 1;
        return 'x';
      },
    }
  );
  assert.equal(result.dryRun, true);
  assert.equal(result.plan.changes.length, 2);
  assert.equal(snapshots, 0);
  assert.equal(updates.length, 0);
});

test('apply: an expect mismatch refuses before any snapshot or write', async () => {
  const { store, updates } = fakeStore({
    expert_citations: [{ id: ID(1), url: own('/vi/x') }],
    item_relations: [{ id: ID(11), url: own('/vi/y') }],
  });
  let snapshots = 0;
  const deps = {
    writeSnapshot: async () => {
      snapshots += 1;
      return 'x';
    },
  };
  for (const expect of [0, 1, 3, 75]) {
    await assert.rejects(
      runStrip(store, { apply: true, expect }, deps),
      /does not match the plan \(2 row\(s\)\): nothing written/
    );
  }
  assert.equal(snapshots, 0);
  assert.equal(updates.length, 0);
});

test('apply: a blocked row stops the run before any write', async () => {
  const { store, updates } = fakeStore({
    expert_citations: [
      { id: ID(1), url: own('/vi/x') },
      { id: ID(2), url: own('/x') },
    ],
    item_relations: [{ id: ID(11), url: own('/vi/y') }],
  });
  await assert.rejects(
    runStrip(store, { apply: true, expect: 1 }, { writeSnapshot: async () => 'x' }),
    /1 row\(s\) blocked, nothing written/
  );
  assert.equal(updates.length, 0);
});

test('apply: snapshot first, each row conditioned on id and old URL', async () => {
  const { store, tables, updates } = fakeStore({
    expert_citations: [
      { id: ID(1), url: own('/vi/air-purifiers/lg#benchmark') },
      { id: ID(2), url: 'https://example.com/vi/x' },
    ],
    item_relations: [
      { id: ID(11), url: own('/vi/chains/starbucks') },
      { id: ID(12), url: own('/chains/starbucks') },
    ],
  });
  const order: string[] = [];
  let snapshot: StripSnapshot | undefined;
  const result = await runStrip(
    store,
    { apply: true, expect: 2 },
    {
      writeSnapshot: async s => {
        order.push('snapshot');
        snapshot = s;
        // Nothing is written yet when the snapshot is taken.
        assert.equal(tables.expert_citations[0]!.url, own('/vi/air-purifiers/lg#benchmark'));
        return 'purge-backup/x.json';
      },
    }
  );
  assert.equal(result.written, 2);
  assert.equal(result.snapshotPath, 'purge-backup/x.json');
  assert.deepEqual(
    snapshot!.rows.map(r => [r.table, r.id, r.old_url, r.new_url]),
    [
      [
        'expert_citations',
        ID(1),
        own('/vi/air-purifiers/lg#benchmark'),
        own('/air-purifiers/lg#benchmark'),
      ],
      ['item_relations', ID(11), own('/vi/chains/starbucks'), own('/chains/starbucks')],
    ]
  );
  assert.deepEqual(
    updates.map(u => `${u.table}:${u.id}`),
    [`expert_citations:${ID(1)}`, `item_relations:${ID(11)}`]
  );
  // The other host and the clean row are untouched.
  assert.equal(tables.expert_citations[1]!.url, 'https://example.com/vi/x');
  assert.equal(tables.item_relations[1]!.url, own('/chains/starbucks'));
  assert.deepEqual(order, ['snapshot']);
});

test('apply: a snapshot that cannot be written changes nothing', async () => {
  const { store, updates } = fakeStore({
    expert_citations: [{ id: ID(1), url: own('/vi/x') }],
    item_relations: [],
  });
  await assert.rejects(
    runStrip(
      store,
      { apply: true, expect: 1 },
      {
        writeSnapshot: async () => {
          throw new Error('disk full');
        },
      }
    ),
    /snapshot could not be written, nothing changed: disk full/
  );
  assert.equal(updates.length, 0);
  await assert.rejects(
    runStrip(store, { apply: true, expect: 1 }, {}),
    /apply needs a snapshot writer: nothing written/
  );
});

test('apply: a row that changed after the read is skipped and reported, the rest still go', async () => {
  const fake = fakeStore({
    expert_citations: [],
    item_relations: [
      { id: ID(11), url: own('/vi/a') },
      { id: ID(12), url: own('/vi/b') },
      { id: ID(13), url: own('/vi/c') },
    ],
  });
  fake.onUpdate((table, id) => {
    if (id === ID(12))
      fake.tables[table as UrlTable].find(r => r.id === id)!.url = own('/vi/edited');
  });
  await assert.rejects(
    runStrip(fake.store, { apply: true, expect: 3 }, { writeSnapshot: async () => 'x.json' }),
    /1 row\(s\) changed after the plan and were skipped: item_relations 0{8}-0000-4000-8000-000000000012 \(changed so far: 2; snapshot x\.json/
  );
  assert.deepEqual(
    fake.tables.item_relations.map(r => r.url),
    [own('/a'), own('/vi/edited'), own('/c')]
  );
});

test('apply: a database error stops the run and says how far it got', async () => {
  const fake = fakeStore({
    expert_citations: [],
    item_relations: [
      { id: ID(11), url: own('/vi/a') },
      { id: ID(12), url: own('/vi/b') },
    ],
  });
  const original = fake.store.updateUrl;
  let calls = 0;
  fake.store.updateUrl = async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('update item_relations: boom');
    return original(...args);
  };
  await assert.rejects(
    runStrip(fake.store, { apply: true, expect: 2 }, { writeSnapshot: async () => 's.json' }),
    /boom \(changed so far: 1; snapshot s\.json/
  );
});

test('apply with zero rows needs expect 0 and takes no snapshot', async () => {
  const { store } = fakeStore({ expert_citations: [], item_relations: [] });
  let snapshots = 0;
  const result = await runStrip(
    store,
    { apply: true, expect: 0 },
    {
      writeSnapshot: async () => {
        snapshots += 1;
        return 'x';
      },
    }
  );
  assert.equal(result.written, 0);
  assert.equal(snapshots, 0);
});

test('revert round trip: strip, then restore the exact old URLs', async () => {
  const fake = fakeStore({
    expert_citations: [{ id: ID(1), url: own('/vi/air-purifiers/lg#benchmark') }],
    item_relations: [
      { id: ID(11), url: own('/vi/chains/starbucks') },
      { id: ID(12), url: own('/cs/chains/waynes-coffee?x=1') },
    ],
  });
  const before = JSON.stringify(fake.tables);
  let snapshot: StripSnapshot | undefined;
  await runStrip(
    fake.store,
    { apply: true, expect: 3 },
    {
      writeSnapshot: async s => {
        snapshot = s;
        return 'x.json';
      },
    }
  );
  assert.notEqual(JSON.stringify(fake.tables), before);
  // The snapshot survives JSON and validation.
  const reread = parseStripSnapshot(JSON.parse(JSON.stringify(snapshot)));
  // Dry run first: nothing written.
  const dry = await runRevert(fake.store, reread, { apply: false });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.plan.reverts.length, 3);
  assert.notEqual(JSON.stringify(fake.tables), before);
  await assert.rejects(
    runRevert(fake.store, reread, { apply: true, expect: 2 }),
    /does not match the revert plan \(3 row\(s\)\)/
  );
  const result = await runRevert(fake.store, reread, { apply: true, expect: 3 });
  assert.equal(result.written, 3);
  assert.equal(JSON.stringify(fake.tables), before);
  // Idempotent: a second revert has nothing to restore.
  const again = await planRevert(fake.store, reread);
  assert.equal(again.reverts.length, 0);
  assert.ok(again.rows.every(r => r.reason === 'already holds the old URL'));
  await runRevert(fake.store, reread, { apply: true, expect: 0 });
});

test('revert never overwrites a row that changed since the strip, and checks the unique key', async () => {
  const fake = fakeStore({
    expert_citations: [
      { id: ID(1), url: own('/vi/a') },
      { id: ID(2), url: own('/vi/b') },
    ],
    item_relations: [{ id: ID(11), url: own('/vi/c') }],
  });
  let snapshot: StripSnapshot | undefined;
  await runStrip(
    fake.store,
    { apply: true, expect: 3 },
    {
      writeSnapshot: async s => {
        snapshot = s;
        return 'x.json';
      },
    }
  );
  // A later edit of one row, a deleted row, and a new row that now holds an old URL.
  fake.tables.item_relations[0]!.url = own('/changed-since');
  fake.tables.expert_citations = fake.tables.expert_citations.filter(r => r.id !== ID(2));
  fake.tables.expert_citations.push({ id: ID(9), url: own('/vi/a') });
  const plan = await planRevert(fake.store, snapshot!);
  const byId = new Map(plan.rows.map(r => [r.row.id, r]));
  assert.equal(byId.get(ID(1))!.verdict, 'blocked');
  assert.match(byId.get(ID(1))!.reason!, /unique and row .*9 holds the old URL/);
  assert.equal(byId.get(ID(2))!.reason, 'the row no longer exists');
  assert.equal(byId.get(ID(11))!.reason, 'the URL changed since the strip');
  await assert.rejects(
    runRevert(fake.store, snapshot!, { apply: true, expect: 0 }),
    /1 row\(s\) blocked, nothing written/
  );
  assert.equal(fake.tables.item_relations[0]!.url, own('/changed-since'));
});

test('parseStripSnapshot refuses anything the job did not write', () => {
  const good: StripSnapshot = {
    kind: 'strip-locale-url-prefix',
    createdAt: '2026-12-06T10:00:00.000Z',
    rows: [
      {
        table: 'item_relations',
        column: 'source_url',
        id: ID(1),
        old_url: own('/vi/x'),
        new_url: own('/x'),
      },
    ],
  };
  assert.deepEqual(parseStripSnapshot(JSON.parse(JSON.stringify(good))), good);
  const row = good.rows[0]!;
  const bad: unknown[] = [
    null,
    [],
    { ...good, kind: 'other' },
    { ...good, createdAt: 'yesterday' },
    { ...good, rows: 'x' },
    { ...good, rows: [{ ...row, table: 'products' }] },
    { ...good, rows: [{ ...row, column: 'title' }] },
    { ...good, rows: [{ ...row, id: 'not-a-uuid' }] },
    { ...good, rows: [{ ...row, new_url: 'https://evil.example/x' }] },
    {
      ...good,
      rows: [{ ...row, old_url: 'https://evil.example/vi/x', new_url: 'https://evil.example/x' }],
    },
    { ...good, rows: [{ ...row, new_url: own('/vi/x') }] },
    { ...good, rows: [row, row] },
    { ...good, rows: [null] },
  ];
  for (const b of bad) assert.throws(() => parseStripSnapshot(b), JSON.stringify(b).slice(0, 60));
  assert.equal(buildStripSnapshot({ rows: [], changes: [], blocked: [] }).rows.length, 0);
});

/** A fake Supabase client: records the chained calls and answers from fixed data. */
function fakeSupabase(
  answer: (call: { table: string; ops: Array<[string, unknown[]]> }) => unknown
) {
  const calls: Array<{ table: string; ops: Array<[string, unknown[]]> }> = [];
  const client = {
    from(table: string) {
      const call = { table, ops: [] as Array<[string, unknown[]]> };
      calls.push(call);
      const builder: Record<string, unknown> = {};
      for (const name of ['select', 'update', 'eq', 'ilike', 'gt', 'order', 'limit']) {
        builder[name] = (...args: unknown[]) => {
          call.ops.push([name, args]);
          return builder;
        };
      }
      builder.then = (resolve: (v: unknown) => unknown) => resolve(answer(call));
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

test('the Supabase store: reads only the allow-listed columns, conditions every update', async () => {
  const target = URL_TARGETS.find(t => t.table === 'expert_citations') as UrlTarget;
  const { client, calls } = fakeSupabase(call => {
    if (call.ops.some(([n]) => n === 'update')) return { data: [{ id: ID(1) }], error: null };
    return { data: [{ id: ID(1), source_url: own('/vi/x') }], error: null };
  });
  const store = createSupabaseStripStore(client);
  assert.deepEqual(await store.listCandidateRows(target), [
    { table: 'expert_citations', id: ID(1), url: own('/vi/x') },
  ]);
  assert.equal(await store.updateUrl(target, ID(1), own('/vi/x'), own('/x')), true);
  const update = calls.find(c => c.ops.some(([n]) => n === 'update'))!;
  assert.deepEqual(update.ops.find(([n]) => n === 'update')![1], [{ source_url: own('/x') }]);
  assert.deepEqual(
    update.ops.filter(([n]) => n === 'eq').map(([, args]) => args),
    [
      ['id', ID(1)],
      ['source_url', own('/vi/x')],
    ]
  );
  assert.equal(update.table, 'expert_citations');
});

test('the Supabase store: zero changed rows returns false; multi-row or null data fails closed', async () => {
  const target = URL_TARGETS[1] as UrlTarget;
  {
    const { client } = fakeSupabase(() => ({ data: [], error: null }));
    assert.equal(
      await createSupabaseStripStore(client).updateUrl(target, ID(1), own('/vi/x'), own('/x')),
      false
    );
  }
  {
    const { client } = fakeSupabase(() => ({ data: [{ id: ID(1) }, { id: ID(2) }], error: null }));
    await assert.rejects(
      createSupabaseStripStore(client).updateUrl(target, ID(1), own('/vi/x'), own('/x')),
      /update item_relations .*updated 2 rows/
    );
  }
  {
    const { client } = fakeSupabase(() => ({ data: null, error: null }));
    await assert.rejects(
      createSupabaseStripStore(client).updateUrl(target, ID(1), own('/vi/x'), own('/x')),
      /update item_relations .*non-array data/
    );
  }
  const { client } = fakeSupabase(() => ({
    data: null,
    error: { message: 'boom', code: '42P01' },
  }));
  await assert.rejects(
    createSupabaseStripStore(client).updateUrl(target, ID(1), own('/vi/x'), own('/x')),
    /update item_relations .*boom/
  );
});

test('the Supabase store pages by id and refuses a partial read', async () => {
  const target = URL_TARGETS[1] as UrlTarget;
  const page = (from: number) =>
    Array.from({ length: 500 }, (_, i) => ({
      id: ID(from + i),
      source_url: own(`/vi/p${from + i}`),
    }));
  let n = 0;
  const { client, calls } = fakeSupabase(() => {
    n += 1;
    return { data: n === 1 ? page(1) : n === 2 ? page(501).slice(0, 7) : [], error: null };
  });
  const rows = await createSupabaseStripStore(client).listCandidateRows(target);
  assert.equal(rows.length, 507);
  const second = calls[1]!.ops.find(([name]) => name === 'gt')!;
  assert.deepEqual(second[1], ['id', ID(500)]);
  assert.ok(
    calls.every(c => c.ops.some(([name, args]) => name === 'ilike' && args[1] === '%rate.vn%'))
  );
  // More rows than the cap: stop instead of planning on a partial read.
  let pages = 0;
  const big = fakeSupabase(() => {
    pages += 1;
    return { data: page(pages * 1000), error: null };
  });
  await assert.rejects(
    createSupabaseStripStore(big.client).listCandidateRows(target),
    /refusing to plan on a partial read/
  );
});

test('apply refuses more rows than a snapshot (and so a revert) can hold', async () => {
  const many = Array.from({ length: 5001 }, (_, i) => ({ id: ID(i + 1), url: own(`/vi/p${i}`) }));
  const { store, updates } = fakeStore({ expert_citations: [], item_relations: many });
  await assert.rejects(
    runStrip(store, { apply: true, expect: 5001 }, { writeSnapshot: async () => 'x.json' }),
    /exceed the 5000 a snapshot can hold/
  );
  assert.equal(updates.length, 0);
});

test('parseStripSnapshot treats ids that differ only in letter case as one row', () => {
  const id = '0000000a-0000-4000-8000-00000000000a';
  const row = {
    table: 'item_relations',
    column: 'source_url',
    id,
    old_url: own('/vi/x'),
    new_url: own('/x'),
  };
  const snap = { kind: 'strip-locale-url-prefix', createdAt: '2026-12-06T10:00:00.000Z' };
  assert.throws(
    () => parseStripSnapshot({ ...snap, rows: [row, { ...row, id: id.toUpperCase() }] }),
    /repeats/
  );
  assert.equal(
    parseStripSnapshot({ ...snap, rows: [{ ...row, id: id.toUpperCase() }] }).rows[0]!.id,
    id
  );
});

test('#3558 --only pins the plan to the rows the dry run printed', async () => {
  const { store, tables, updates } = fakeStore({
    expert_citations: [{ id: ID(1), url: own('/vi/air-purifiers/lg#benchmark') }],
    item_relations: [
      { id: ID(11), url: own('/vi/chains/starbucks') },
      { id: ID(12), url: own('/en/chains/starbucks') },
    ],
  });
  const only = [`expert_citations:${ID(1)}`, `item_relations:${ID(12)}`];
  const plan = await planStrip(store, only);
  assert.deepEqual(
    plan.changes.map(r => `${r.table}:${r.id}`),
    only
  );
  const dry = await runStrip(store, { apply: false, only });
  assert.equal(dry.written, 0);
  const done = await runStrip(
    store,
    { apply: true, expect: 2, only },
    { writeSnapshot: async () => '/memory/snapshot.json' }
  );
  assert.equal(done.written, 2);
  assert.equal(updates.length, 2);
  // The unpinned row that also qualified is left as it was.
  assert.equal(tables.item_relations.find(r => r.id === ID(11))!.url, own('/vi/chains/starbucks'));
});

test('#3558 --only: an unknown key is reported', async () => {
  const { store } = fakeStore({
    expert_citations: [{ id: ID(1), url: own('/vi/x') }],
    item_relations: [],
  });
  await assert.rejects(
    planStrip(store, [`expert_citations:${ID(1)}`, `item_relations:${ID(99)}`]),
    new RegExp(
      `--only names no row of expert_citations or item_relations: item_relations:${ID(99)}`
    )
  );
});

test('#3558 parseStripArgs reads --only and refuses a blank entry or --revert', () => {
  assert.deepEqual(parseStripArgs(['--only', 'expert_citations:a, item_relations:b']), {
    apply: false,
    only: ['expert_citations:a', 'item_relations:b'],
  });
  for (const bad of [
    ['--only'],
    ['--only', 'a,,b'],
    ['--only', 'a', '--only', 'b'],
    ['--only', 'a', '--revert', 's.json'],
  ]) {
    assert.throws(() => parseStripArgs(bad), Error, bad.join(' '));
  }
});

test('#3558 the pin line parses back to the same plan; a pinned row that collides with an unpinned one stays blocked', async () => {
  const { store } = fakeStore({
    expert_citations: [
      { id: ID(1), url: own('/vi/a#x') },
      { id: ID(2), url: own('/a#x') },
      { id: ID(3), url: own('/vi/b#x') },
    ],
    item_relations: [],
  });
  const dry = await planStrip(store);
  const line = onlyHint(dry.changes.map(c => rowKey(c.table, c.id)));
  assert.ok(line);
  const args = parseStripArgs(line.split(' '));
  const pinned = await planStrip(store, args.only);
  assert.deepEqual(
    pinned.changes.map(c => c.id),
    dry.changes.map(c => c.id)
  );
  // Pinning only the row whose target URL already exists keeps it blocked, never written.
  const clash = await planStrip(store, [`expert_citations:${ID(1)}`]);
  assert.equal(clash.changes.length, 0);
  assert.equal(clash.blocked.length, 1);
});
