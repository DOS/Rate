import assert from 'node:assert/strict';
import test from 'node:test';
import { findRenamedKeys } from '../renamed-keys.js';
import type { RateSupabaseClient } from '../types.js';

interface MockMasterRow {
  id: string;
  model_key: string;
  rekeyed_from: string | null;
}

interface RecordedMasterQuery {
  kind: 'held' | 'rename';
  inCount: number;
  orders: Array<{ column: string; ascending: boolean }>;
  range: [number, number] | null;
}

function createPagedMasterClient(opts: {
  masters: MockMasterRow[];
  failKind?: 'held' | 'rename';
  failOnOffset?: number;
  errorOnOffset?: { message: string; code?: string };
  ignoreRange?: boolean;
  serverMaxRows?: number;
  includeCount?: boolean;
}) {
  const queries: RecordedMasterQuery[] = [];
  const maxRows = opts.serverMaxRows ?? 1_000;
  const includeCount = opts.includeCount ?? true;

  const client = {
    from(table: string) {
      assert.equal(table, 'master_products');
      return {
        select(cols: string, selectOpts?: { count?: string }) {
          const kind: 'held' | 'rename' = cols.includes('rekeyed_from') ? 'rename' : 'held';
          let inValues: string[] = [];
          const orders: Array<{ column: string; ascending: boolean }> = [];
          let range: [number, number] | null = null;

          const builder = {
            in(_col: string, vals: string[]) {
              inValues = [...vals];
              return builder;
            },
            order(col: string, orderOpts?: { ascending?: boolean }) {
              orders.push({ column: col, ascending: orderOpts?.ascending !== false });
              return builder;
            },
            range(from: number, to: number) {
              range = [from, to];
              return builder;
            },
            then(
              resolve: (value: {
                data: Array<Record<string, unknown>> | null;
                error: { message: string; code?: string } | null;
                count?: number | null;
              }) => unknown
            ) {
              queries.push({
                kind,
                inCount: inValues.length,
                orders: [...orders],
                range,
              });
              const from = range ? range[0] : 0;
              const to = range ? range[1] : Number.MAX_SAFE_INTEGER;
              if (
                opts.failKind === kind &&
                (opts.failOnOffset === undefined || from === opts.failOnOffset)
              ) {
                return Promise.resolve({
                  data: null,
                  error: opts.errorOnOffset ?? { message: 'query failed' },
                }).then(resolve);
              }
              const valSet = new Set(inValues);
              const matched =
                kind === 'held'
                  ? opts.masters.filter(m => valSet.has(m.model_key))
                  : opts.masters.filter(m => m.rekeyed_from !== null && valSet.has(m.rekeyed_from));
              if (orders.length > 0) {
                matched.sort((a, b) => {
                  for (const ord of orders) {
                    const av = String((a as unknown as Record<string, unknown>)[ord.column] ?? '');
                    const bv = String((b as unknown as Record<string, unknown>)[ord.column] ?? '');
                    if (av !== bv) {
                      const cmp = av < bv ? -1 : 1;
                      return ord.ascending ? cmp : -cmp;
                    }
                  }
                  return 0;
                });
              }
              const slice = opts.ignoreRange
                ? matched.slice(0, maxRows)
                : matched.slice(from, Math.min(to + 1, from + maxRows));
              const data = slice.map(m =>
                kind === 'held'
                  ? { model_key: m.model_key }
                  : { model_key: m.model_key, rekeyed_from: m.rekeyed_from }
              );
              const count = includeCount && selectOpts?.count === 'exact' ? matched.length : null;
              return Promise.resolve({ data, error: null, count }).then(resolve);
            },
          };
          return builder;
        },
      };
    },
  } as unknown as RateSupabaseClient;

  return { client, queries };
}

test('findRenamedKeys chunks >150 keys to <=100 and paginates >1,000 split-master rows deterministically (DOS/Rate#4911)', async () => {
  const keys = Array.from({ length: 230 }, (_, i) => `brand:old-${String(i).padStart(3, '0')}:v1`);
  const masters: MockMasterRow[] = [];

  // Mark 5 keys as still held by live masters.
  for (let i = 0; i < 5; i += 1) {
    masters.push({
      id: `held-${String(i).padStart(4, '0')}`,
      model_key: keys[i]!,
      rekeyed_from: null,
    });
  }

  // Split keys[5] (in rename chunk 1) into 1,250 live masters so chunk 1 spans 2 pages (0..999, 1000..1999).
  for (let i = 0; i < 1_250; i += 1) {
    masters.push({
      id: `split-${String(i).padStart(4, '0')}`,
      model_key: `brand:split-${String(i).padStart(4, '0')}:v2`,
      rekeyed_from: keys[5]!,
    });
  }
  // Add renames in rename chunk 2 (key index 110) and chunk 3 (key index 229).
  masters.push({
    id: 'rename-chunk-2',
    model_key: 'brand:new-chunk-2:v2',
    rekeyed_from: keys[110]!,
  });
  masters.push({
    id: 'rename-chunk-3',
    model_key: 'brand:new-chunk-3:v2',
    rekeyed_from: keys[229]!,
  });

  // Reverse masters so the mock proves deterministic (model_key ASC, id ASC) ordering.
  const { client, queries } = createPagedMasterClient({
    masters: [...masters].reverse(),
  });

  const found = await findRenamedKeys(client, keys);

  // Every .in() query must chunk to <= 100 keys with deterministic (model_key ASC, id ASC) order.
  assert.ok(queries.length > 0);
  for (const q of queries) {
    assert.ok(q.inCount <= 100, `expected chunk <= 100, got ${q.inCount}`);
    assert.deepEqual(q.orders, [
      { column: 'model_key', ascending: true },
      { column: 'id', ascending: true },
    ]);
    assert.ok(q.range !== null);
  }

  // Held queries: 230 keys -> [100, 100, 30].
  // Open keys: 225 keys -> chunk 1 (100 keys, 2 pages: 0..999 & 1000..1999), chunk 2 (100), chunk 3 (25).
  assert.deepEqual(
    queries.map(q => [q.kind, q.inCount, q.range]),
    [
      ['held', 100, [0, 999]],
      ['held', 100, [0, 999]],
      ['held', 30, [0, 999]],
      ['rename', 100, [0, 999]],
      ['rename', 100, [1000, 1999]],
      ['rename', 100, [0, 999]],
      ['rename', 25, [0, 999]],
    ]
  );

  // Held keys are never reported as renamed.
  for (let i = 0; i < 5; i += 1) {
    assert.equal(found.has(keys[i]!), false);
  }

  // Zero lost rows across all 1,250 split masters (sorted deterministically).
  const splitTargets = found.get(keys[5]!);
  assert.ok(splitTargets);
  assert.equal(splitTargets.length, 1_250);
  assert.equal(splitTargets[0], 'brand:split-0000:v2');
  assert.equal(splitTargets[1_249], 'brand:split-1249:v2');
  assert.deepEqual(found.get(keys[110]!), ['brand:new-chunk-2:v2']);
  assert.deepEqual(found.get(keys[229]!), ['brand:new-chunk-3:v2']);
});

test('findRenamedKeys handles exact 2,000-row rename boundary and PGRST103 shrink cleanly', async () => {
  const oldKey = 'brand:exact-2000:v1';
  const masters: MockMasterRow[] = Array.from({ length: 2_000 }, (_, i) => ({
    id: `m-${String(i).padStart(4, '0')}`,
    model_key: `brand:target-${String(i).padStart(4, '0')}:v2`,
    rekeyed_from: oldKey,
  }));

  const exactRun = createPagedMasterClient({ masters, includeCount: false });
  const exactFound = await findRenamedKeys(exactRun.client, [oldKey]);
  assert.equal(exactFound.get(oldKey)?.length, 2_000);
  assert.deepEqual(
    exactRun.queries.filter(q => q.kind === 'rename').map(q => q.range),
    [
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ]
  );

  // PGRST103 on offset > 0 ends pagination cleanly and preserves page 1 matches.
  const shrinkRun = createPagedMasterClient({
    masters: masters.slice(0, 1_000),
    includeCount: false,
    failKind: 'rename',
    failOnOffset: 1_000,
    errorOnOffset: { code: 'PGRST103', message: 'Requested range not satisfiable' },
  });
  const shrinkFound = await findRenamedKeys(shrinkRun.client, [oldKey]);
  assert.equal(shrinkFound.get(oldKey)?.length, 1_000);

  // Lowered PostgREST db-max-rows=500 must NOT truncate rows 501+ (both with and without count).
  for (const includeCount of [true, false]) {
    const run500 = createPagedMasterClient({
      masters: masters.slice(0, 1_250),
      serverMaxRows: 500,
      includeCount,
    });
    const found500 = await findRenamedKeys(run500.client, [oldKey, oldKey]);
    assert.equal(
      found500.get(oldKey)?.length,
      1_250,
      `all 1,250 split masters preserved under db-max-rows=500 (includeCount=${includeCount})`
    );
    assert.deepEqual(
      run500.queries.filter(q => q.kind === 'rename').map(q => q.range?.[0]),
      includeCount ? [0, 500, 1000] : [0, 500, 1000, 1250]
    );
  }
});

test('findRenamedKeys stays fail-soft on PGRST103 at offset 0, resists Object.prototype.code pollution, and handles page 2 errors/overflow', async () => {
  const oldKey = 'brand:fail-page2:v1';
  const masters: MockMasterRow[] = Array.from({ length: 1_050 }, (_, i) => ({
    id: `f-${String(i).padStart(4, '0')}`,
    model_key: `brand:live-${String(i).padStart(4, '0')}:v2`,
    rekeyed_from: oldKey,
  }));

  // Empty input makes zero DB calls.
  const emptyRun = createPagedMasterClient({ masters });
  assert.equal((await findRenamedKeys(emptyRun.client, [])).size, 0);
  assert.equal(emptyRun.queries.length, 0);

  // PGRST103 on offset 0 fails soft to empty Map.
  const fail416Offset0 = createPagedMasterClient({
    masters,
    failKind: 'rename',
    failOnOffset: 0,
    errorOnOffset: { code: 'PGRST103', message: 'Requested range not satisfiable' },
  });
  assert.equal((await findRenamedKeys(fail416Offset0.client, [oldKey])).size, 0);

  // Inherited Object.prototype.code = 'PGRST103' must never mask a page 2 DB error.
  const proto = Object.prototype as Record<string, unknown>;
  const hadOwnCode = Object.hasOwn(proto, 'code');
  const prevProtoCode = proto.code;
  proto.code = 'PGRST103';
  try {
    const failPage2 = createPagedMasterClient({
      masters,
      includeCount: false,
      failKind: 'rename',
      failOnOffset: 1_000,
      errorOnOffset: { message: 'timeout on page 2' },
    });
    assert.equal((await findRenamedKeys(failPage2.client, [oldKey])).size, 0);
  } finally {
    if (hadOwnCode) proto.code = prevProtoCode;
    else delete proto.code;
  }

  const infinitePage = createPagedMasterClient({
    masters,
    includeCount: false,
    ignoreRange: true,
  });
  assert.equal((await findRenamedKeys(infinitePage.client, [oldKey])).size, 0);
});
