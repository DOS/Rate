/**
 * DOS/Rate#5689 (Wave 172): error recovery and province CAS revert tests for `set-master-status.ts`:
 * - Post-commit transport errors on `place_details` CAS-revert `place_details.province_code`
 *   before rolling back `master_products.status`, leaving no split state.
 * - Pre-commit transport errors on `place_details` observe 0 rows on province CAS revert,
 *   log "not mutated / no province revert needed", and still roll back `master_products.status`.
 * - Unexpected counts or throwing rollback errors on `place_details` / `master_products` are
 *   redacted and reported without ever masking the original update failure.
 * - Post-commit transport errors on `master_products` read back the committed status and
 *   CAS-revert it (or report rollback skip/failure clearly).
 * - Pre-commit transport errors, unexpected concurrent statuses, unreadable/mismatched/missing
 *   read-back rows, and throwing read-backs on `master_products` report accurately without
 *   masking the original error or issuing unsafe rollbacks.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  setMasterStatusWith,
  type SetStatusArgs,
  type SnapshotWriter,
} from '../jobs/set-master-status.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

interface Tables {
  master_products: Row[];
  items: Row[];
  place_details: Row[];
}

interface UpdateCall {
  readonly table: keyof Tables;
  readonly key: string;
  readonly callCount: number;
  readonly values: Row;
  readonly eq: ReadonlyArray<readonly [string, unknown]>;
}

interface SelectCall {
  readonly table: keyof Tables;
  readonly inCol: string;
  readonly inVals: readonly unknown[];
  readonly callCount: number;
}

interface FakeOpts {
  /** Return an action for a specific update call (return undefined for normal execution). */
  onUpdate?: (
    call: UpdateCall,
    tables: Tables,
    applyMutation: () => Row[]
  ) => Promise<unknown> | unknown;
  /** Return an action for a specific select call (return undefined for normal execution). */
  onSelect?: (call: SelectCall, tables: Tables) => Promise<unknown> | unknown;
}

interface CapturedLog {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly message: string;
  readonly meta?: Record<string, unknown>;
}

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
  const conditions: string[] = [];
  const selectCalls: SelectCall[] = [];
  const updateCounts = new Map<string, number>();
  const selectCounts = new Map<string, number>();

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
          const opKey = `${table}:${key}`;
          const callCount = (updateCounts.get(opKey) ?? 0) + 1;
          updateCounts.set(opKey, callCount);
          conditions.push(`${opKey}:${eq.map(([c, v]) => `${c}=${String(v)}`).join(',')}`);

          const applyMutation = (): Row[] => {
            const hit = matching();
            for (const r of hit) Object.assign(r, values);
            if (table === 'master_products') {
              for (const r of hit) syncItem(tables, r.item_id);
            }
            return hit;
          };

          if (opts.onUpdate) {
            const custom = opts.onUpdate(
              { table, key, callCount, values, eq: [...eq] },
              tables,
              applyMutation
            );
            if (custom !== undefined) {
              return Promise.resolve(custom);
            }
          }

          const hit = applyMutation();
          return Promise.resolve({
            data: hit.map(r => ({ id: r.id ?? r.master_id })),
            error: null,
          });
        },
        in(c: string, v: unknown[]) {
          inFilter = [c, v];
          const opKey = `${table}:${c}`;
          const callCount = (selectCounts.get(opKey) ?? 0) + 1;
          selectCounts.set(opKey, callCount);
          const call: SelectCall = { table, inCol: c, inVals: [...v], callCount };
          selectCalls.push(call);
          if (opts.onSelect) {
            const custom = opts.onSelect(call, tables);
            if (custom !== undefined) {
              return Promise.resolve(custom);
            }
          }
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

  return { client: client as unknown as RateSupabaseClient, conditions, selectCalls };
}

async function captureLogs<T>(
  fn: () => Promise<T>
): Promise<{ readonly result?: T; readonly error?: unknown; readonly logs: CapturedLog[] }> {
  const logs: CapturedLog[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;

  const parse = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    try {
      const parsed = JSON.parse(raw) as Partial<CapturedLog>;
      if (
        (parsed.level === 'info' || parsed.level === 'warn' || parsed.level === 'error') &&
        typeof parsed.event === 'string' &&
        typeof parsed.message === 'string'
      ) {
        logs.push({
          level: parsed.level,
          event: parsed.event,
          message: parsed.message,
          ...(parsed.meta !== undefined ? { meta: parsed.meta } : {}),
        });
      }
    } catch {
      // Ignore non-JSON log lines.
    }
  };

  console.log = (msg: unknown) => parse(msg);
  console.warn = (msg: unknown) => parse(msg);
  console.error = (msg: unknown) => parse(msg);

  try {
    const result = await fn();
    return { result, logs };
  } catch (error) {
    return { error, logs };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

const fresh = (): Tables => ({
  master_products: [
    { id: 'm1', slug: 'hotel-a', status: 'published', item_id: 'i1' },
    { id: 'm2', slug: 'hotel-b', status: 'published', item_id: 'i2' },
  ],
  items: [
    { id: 'i1', status: 'published' },
    { id: 'i2', status: 'published' },
  ],
  place_details: [
    { master_id: 'm1', province_code: 'vn' },
    { master_id: 'm2', province_code: 'vn' },
    { master_id: 'm9', province_code: 'hcm' },
  ],
});

const baseArgs = (over: Partial<SetStatusArgs> = {}): SetStatusArgs => ({
  slugs: ['hotel-a'],
  status: 'draft',
  expectStatus: 'published',
  apply: true,
  expect: 1,
  ...over,
});

const memoryWriter: SnapshotWriter = async () => '/memory/snapshot.json';

/* -------------------------------------------------------------------------- */
/* 1. place_details transport error recovery & CAS province revert            */
/* -------------------------------------------------------------------------- */

test('#5689 post-commit place_details transport error CAS-reverts province before master rollback', async () => {
  const tables = fresh();
  const { client, conditions } = fakeClient(tables, {
    onUpdate(call, _tables, applyMutation) {
      if (call.table === 'place_details' && call.key === 'm1' && call.callCount === 1) {
        // Simulate server commit followed by a transport drop before response arrives.
        applyMutation();
        return Promise.reject(new Error('socket hang up'));
      }
      return undefined;
    },
  });

  const { error, logs } = await captureLogs(() =>
    setMasterStatusWith(client, baseArgs({ province: 'hcm' }), memoryWriter)
  );

  assert.ok(error instanceof Error);
  assert.match(
    error.message,
    /Updating province of hotel-a failed: socket hang up \(master written, 0 written before it\); master status rolled back to published; province reverted to vn/
  );
  assert.equal(tables.place_details[0]!.province_code, 'vn');
  assert.equal(tables.master_products[0]!.status, 'published');
  assert.equal(tables.items[0]!.status, 'published');
  assert.deepEqual(conditions, [
    'master_products:m1:id=m1,status=published',
    'place_details:m1:master_id=m1,province_code=vn',
    'place_details:m1:master_id=m1,province_code=hcm',
    'master_products:m1:id=m1,status=draft',
  ]);
  assert.ok(
    logs.some(
      l =>
        l.level === 'warn' &&
        l.event === 'status.rollback_province' &&
        l.message.includes('reverted province_code hcm -> vn')
    )
  );
  assert.ok(
    logs.some(
      l =>
        l.level === 'warn' &&
        l.event === 'status.rollback' &&
        l.message.includes('rolled back master status draft -> published')
    )
  );
});

test('#5689 pre-commit place_details transport error logs 0-row CAS as not mutated and still rolls back master', async () => {
  const tables = fresh();
  const { client, conditions } = fakeClient(tables, {
    onUpdate(call) {
      if (call.table === 'place_details' && call.key === 'm1' && call.callCount === 1) {
        // Simulate transport failure before DB commit (province_code remains 'vn').
        return Promise.reject(new Error('ECONNRESET before write'));
      }
      return undefined;
    },
  });

  const { error, logs } = await captureLogs(() =>
    setMasterStatusWith(client, baseArgs({ province: 'hcm' }), memoryWriter)
  );

  assert.ok(error instanceof Error);
  assert.match(
    error.message,
    /Updating province of hotel-a failed: ECONNRESET before write \(master written, 0 written before it\); master status rolled back to published; province not mutated \/ no province revert needed \(0 row\(s\) at hcm\)/
  );
  assert.equal(tables.place_details[0]!.province_code, 'vn');
  assert.equal(tables.master_products[0]!.status, 'published');
  assert.equal(tables.items[0]!.status, 'published');
  assert.deepEqual(conditions, [
    'master_products:m1:id=m1,status=published',
    'place_details:m1:master_id=m1,province_code=vn',
    'place_details:m1:master_id=m1,province_code=hcm',
    'master_products:m1:id=m1,status=draft',
  ]);
  assert.ok(
    logs.some(
      l =>
        l.level === 'info' &&
        l.event === 'status.rollback_province' &&
        l.message.includes('not mutated / no province revert needed')
    )
  );
});

test('#5689 place_details rollback unexpected count and throwing rollbacks never mask original error', async () => {
  // Subcase A: province CAS revert returns >1 rows; master rollback still succeeds.
  {
    const tables = fresh();
    const { client } = fakeClient(tables, {
      onUpdate(call) {
        if (call.table === 'place_details' && call.key === 'm1' && call.callCount === 1) {
          return Promise.reject(new Error('timeout writing province'));
        }
        if (call.table === 'place_details' && call.key === 'm1' && call.callCount === 2) {
          return { data: [{ master_id: 'm1' }, { master_id: 'm1' }], error: null };
        }
        return undefined;
      },
    });

    const { error, logs } = await captureLogs(() =>
      setMasterStatusWith(client, baseArgs({ province: 'hcm' }), memoryWriter)
    );
    assert.ok(error instanceof Error);
    assert.match(
      error.message,
      /Updating province of hotel-a failed: timeout writing province \(master written, 0 written before it\); master status rolled back to published; province rollback unexpected count \(2 row\(s\) updated, expected 0 or 1\)/
    );
    assert.equal(tables.master_products[0]!.status, 'published');
    assert.ok(logs.some(l => l.level === 'error' && l.event === 'status.rollback_province_failed'));
  }

  // Subcase B: both province CAS revert and master rollback throw with secret tokens.
  {
    const tables = fresh();
    const { client } = fakeClient(tables, {
      onUpdate(call) {
        if (call.table === 'place_details' && call.key === 'm1' && call.callCount === 1) {
          return Promise.reject(new Error('primary province error'));
        }
        if (call.table === 'place_details' && call.key === 'm1' && call.callCount === 2) {
          return Promise.reject(new Error('province revert denied Bearer secret-prov-token-123'));
        }
        if (call.table === 'master_products' && call.key === 'm1' && call.callCount === 2) {
          return Promise.reject(new Error('master revert denied Bearer secret-master-token-456'));
        }
        return undefined;
      },
    });

    const { error } = await captureLogs(() =>
      setMasterStatusWith(client, baseArgs({ province: 'hcm' }), memoryWriter)
    );
    assert.ok(error instanceof Error);
    assert.match(
      error.message,
      /Updating province of hotel-a failed: primary province error \(master written, 0 written before it\); master status rollback failed: master revert denied Bearer \[REDACTED\]; province rollback failed: province revert denied Bearer \[REDACTED\]/
    );
    assert.ok(!error.message.includes('secret-prov-token-123'));
    assert.ok(!error.message.includes('secret-master-token-456'));
  }
});

/* -------------------------------------------------------------------------- */
/* 2. master_products transport error read-back & post-commit rollback        */
/* -------------------------------------------------------------------------- */

test('#5689 post-commit master_products transport error detects committed status and rolls it back', async () => {
  const tables = fresh();
  const { client, conditions } = fakeClient(tables, {
    onUpdate(call, _tables, applyMutation) {
      if (call.table === 'master_products' && call.key === 'm1' && call.callCount === 1) {
        // Server committed draft, then transport failed while province update was still pending.
        applyMutation();
        return Promise.reject(new Error('ECONNRESET after master commit'));
      }
      return undefined;
    },
  });

  const { error, logs } = await captureLogs(() =>
    setMasterStatusWith(client, baseArgs({ province: 'hcm' }), memoryWriter)
  );

  assert.ok(error instanceof Error);
  assert.match(
    error.message,
    /Updating master hotel-a failed: ECONNRESET after master commit \(0 written before it\); master write had committed; master status rolled back to published/
  );
  assert.equal(tables.master_products[0]!.status, 'published');
  assert.equal(tables.items[0]!.status, 'published');
  assert.equal(tables.place_details[0]!.province_code, 'vn');
  assert.deepEqual(conditions, [
    'master_products:m1:id=m1,status=published',
    'master_products:m1:id=m1,status=draft',
  ]);
  assert.ok(
    logs.some(
      l =>
        l.level === 'warn' &&
        l.event === 'status.rollback' &&
        l.message.includes('after post-commit master update error')
    )
  );
  assert.ok(
    logs.some(
      l =>
        l.level === 'warn' &&
        l.event === 'status.reconcile' &&
        l.message.includes('master write had committed; master status rolled back to published') &&
        l.meta?.observedStatus === 'draft'
    )
  );
});

test('#5689 post-commit master_products error reports rollback failure and skip without masking original error', async () => {
  // Subcase A: rollback throws with a secret token.
  {
    const tables = fresh();
    const secret = ['sb_secret', 'fixture', 'masterrollback999'].join('_');
    const { client } = fakeClient(tables, {
      onUpdate(call, _tables, applyMutation) {
        if (call.table === 'master_products' && call.key === 'm1' && call.callCount === 1) {
          applyMutation();
          return Promise.reject(new Error('gateway 502'));
        }
        if (call.table === 'master_products' && call.key === 'm1' && call.callCount === 2) {
          return Promise.reject(new Error(`rollback error using ${secret}`));
        }
        return undefined;
      },
    });

    const { error } = await captureLogs(() =>
      setMasterStatusWith(client, baseArgs(), memoryWriter)
    );
    assert.ok(error instanceof Error);
    assert.match(
      error.message,
      /Updating master hotel-a failed: gateway 502 \(0 written before it\); master write had committed; master status rollback failed: rollback error using \[REDACTED\]/
    );
    assert.ok(!error.message.includes(secret));
  }

  // Subcase B: concurrent mutation between read-back and CAS rollback causes 0-row rollback skip.
  {
    const tables = fresh();
    const { client } = fakeClient(tables, {
      onUpdate(call, tbl, applyMutation) {
        if (call.table === 'master_products' && call.key === 'm1' && call.callCount === 1) {
          applyMutation();
          return Promise.reject(new Error('gateway 504'));
        }
        if (call.table === 'master_products' && call.key === 'm1' && call.callCount === 2) {
          tbl.master_products[0]!.status = 'archived';
          return undefined;
        }
        return undefined;
      },
    });

    const { error } = await captureLogs(() =>
      setMasterStatusWith(client, baseArgs(), memoryWriter)
    );
    assert.ok(error instanceof Error);
    assert.match(
      error.message,
      /Updating master hotel-a failed: gateway 504 \(0 written before it\); master write had committed; master status rollback skipped \(0 row\(s\) updated, expected 1\)/
    );
    assert.equal(tables.master_products[0]!.status, 'archived');
  }
});

test('#5689 pre-commit master_products transport error reports unchanged status without issuing rollback', async () => {
  const tables = fresh();
  const { client, conditions } = fakeClient(tables, {
    onUpdate(call) {
      if (call.table === 'master_products' && call.key === 'm1' && call.callCount === 1) {
        return Promise.reject(new Error('ETIMEDOUT before commit'));
      }
      return undefined;
    },
  });

  const { error, logs } = await captureLogs(() =>
    setMasterStatusWith(client, baseArgs({ province: 'hcm' }), memoryWriter)
  );

  assert.ok(error instanceof Error);
  assert.match(
    error.message,
    /Updating master hotel-a failed: ETIMEDOUT before commit \(0 written before it\); master status unchanged \(published\)/
  );
  assert.equal(tables.master_products[0]!.status, 'published');
  assert.deepEqual(conditions, ['master_products:m1:id=m1,status=published']);
  assert.ok(
    logs.some(
      l =>
        l.level === 'info' &&
        l.event === 'status.reconcile' &&
        l.message.includes('master status unchanged (published)') &&
        l.meta?.observedStatus === 'published'
    )
  );
});

test('#5689 master_products read-back handles concurrent status, missing row, mismatched id, unreadable status, and throwing read-back', async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly onSelect: NonNullable<FakeOpts['onSelect']>;
    readonly expectedDetail: RegExp;
    readonly expectedEvent: 'status.reconcile' | 'status.reconcile_failed';
    readonly secret?: string;
  }> = [
    {
      label: 'unexpected concurrent status',
      onSelect: () => ({ data: [{ id: 'm1', status: 'archived' }], error: null }),
      expectedDetail: /master status observed as archived \(expected published or draft\)/,
      expectedEvent: 'status.reconcile',
    },
    {
      label: '0 rows on read-back',
      onSelect: () => ({ data: [], error: null }),
      expectedDetail: /master status read-back returned 0 row\(s\), expected 1/,
      expectedEvent: 'status.reconcile',
    },
    {
      label: 'mismatched master id',
      onSelect: () => ({ data: [{ id: 'm999', status: 'draft' }], error: null }),
      expectedDetail: /master status read-back returned mismatched master id/,
      expectedEvent: 'status.reconcile',
    },
    {
      label: 'unreadable status value',
      onSelect: () => ({ data: [{ id: 'm1', status: 'draft\x00bad' }], error: null }),
      expectedDetail: /master status read-back returned unreadable status/,
      expectedEvent: 'status.reconcile',
    },
    {
      label: 'throwing read-back with secret redaction',
      onSelect: () => Promise.reject(new Error('read failed Bearer readback-secret-token-777')),
      expectedDetail: /master status read-back failed: read failed Bearer \[REDACTED\]/,
      expectedEvent: 'status.reconcile_failed',
      secret: 'readback-secret-token-777',
    },
  ];

  for (const tc of cases) {
    const tables = fresh();
    const { client, conditions } = fakeClient(tables, {
      onUpdate(call) {
        if (call.table === 'master_products' && call.key === 'm1' && call.callCount === 1) {
          return Promise.reject(new Error('original master error'));
        }
        return undefined;
      },
      onSelect(call, tbl) {
        if (call.table === 'master_products' && call.inCol === 'id') {
          return tc.onSelect(call, tbl);
        }
        return undefined;
      },
    });

    const { error, logs } = await captureLogs(() =>
      setMasterStatusWith(client, baseArgs(), memoryWriter)
    );

    assert.ok(error instanceof Error, `${tc.label}: expected Error`);
    assert.match(
      error.message,
      /Updating master hotel-a failed: original master error \(0 written before it\); /,
      `${tc.label}: must preserve original error`
    );
    assert.match(error.message, tc.expectedDetail, `${tc.label}: unexpected reconcile detail`);
    if (tc.secret) {
      assert.ok(!error.message.includes(tc.secret), `${tc.label}: secret must be redacted`);
    }
    // None of these read-back states should issue a rollback update.
    assert.deepEqual(
      conditions,
      ['master_products:m1:id=m1,status=published'],
      `${tc.label}: must not issue rollback`
    );
    assert.ok(
      logs.some(l => l.event === tc.expectedEvent),
      `${tc.label}: expected ${tc.expectedEvent} log`
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 3. Multi-row batch isolation                                               */
/* -------------------------------------------------------------------------- */

test('#5689 multi-row run keeps prior committed row intact while recovering failing second row', async () => {
  // Post-commit master error on row 2.
  {
    const tables = fresh();
    const { client } = fakeClient(tables, {
      onUpdate(call, _tables, applyMutation) {
        if (call.table === 'master_products' && call.key === 'm2' && call.callCount === 1) {
          applyMutation();
          return Promise.reject(new Error('row 2 master drop'));
        }
        return undefined;
      },
    });

    await assert.rejects(
      () =>
        setMasterStatusWith(
          client,
          baseArgs({ slugs: ['hotel-a', 'hotel-b'], province: 'hcm', expect: 2 }),
          memoryWriter
        ),
      /Updating master hotel-b failed: row 2 master drop \(1 written before it\); master write had committed; master status rolled back to published/
    );
    assert.equal(tables.master_products[0]!.status, 'draft');
    assert.equal(tables.place_details[0]!.province_code, 'hcm');
    assert.equal(tables.master_products[1]!.status, 'published');
    assert.equal(tables.place_details[1]!.province_code, 'vn');
  }

  // Post-commit province error on row 2.
  {
    const tables = fresh();
    const { client } = fakeClient(tables, {
      onUpdate(call, _tables, applyMutation) {
        if (call.table === 'place_details' && call.key === 'm2' && call.callCount === 1) {
          applyMutation();
          return Promise.reject(new Error('row 2 province drop'));
        }
        return undefined;
      },
    });

    await assert.rejects(
      () =>
        setMasterStatusWith(
          client,
          baseArgs({ slugs: ['hotel-a', 'hotel-b'], province: 'hcm', expect: 2 }),
          memoryWriter
        ),
      /Updating province of hotel-b failed: row 2 province drop \(master written, 1 written before it\); master status rolled back to published; province reverted to vn/
    );
    assert.equal(tables.master_products[0]!.status, 'draft');
    assert.equal(tables.place_details[0]!.province_code, 'hcm');
    assert.equal(tables.master_products[1]!.status, 'published');
    assert.equal(tables.place_details[1]!.province_code, 'vn');
  }
});
