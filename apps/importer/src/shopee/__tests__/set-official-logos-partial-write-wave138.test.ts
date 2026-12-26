/**
 * DOS/Rate#5245 (Wave 138): `createSupabaseLogoStore().writeLogo` and `.restoreLogo` must perform
 * a best-effort CAS-guarded compensating rollback on `master_products` whenever the post-master
 * `items` read or update fails, preventing permanent master/item logo divergence while never
 * clobbering a concurrent writer, masking the primary error, or leaking rollback error secrets.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { PickedLogo } from '../logo-picker.js';
import {
  createSupabaseLogoStore,
  runLogos,
  runRevert,
  type LogoSnapshot,
  type LogoWrite,
} from '../jobs/set-official-logos.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

interface RecordedFilter {
  readonly kind: 'eq' | 'is' | 'in';
  readonly col: string;
  readonly value: unknown;
}

interface RecordedCall {
  readonly index: number;
  readonly table: string;
  readonly op: 'select' | 'update';
  readonly selectCols?: string;
  readonly patch?: Row;
  readonly filters: readonly RecordedFilter[];
  readonly single: boolean;
  returnedRows?: Row[];
}

type OverrideResult =
  { readonly handled: true; readonly response: unknown } | { readonly handled: false };

type CallInterceptor = (
  call: RecordedCall,
  tables: Record<string, Row[]>
) => OverrideResult | Promise<OverrideResult>;

/**
 * In-memory Supabase mock implementing the exact filter and mutation semantics used by
 * `createSupabaseLogoStore`, including the `rate.master_products` BEFORE UPDATE trigger
 * (`trg_rate_master_products_set_updated_at`) that overwrites `updated_at` with server-side
 * microsecond `now()` and returns the requested `RETURNING` columns.
 */
function makeStatefulSupabase(
  initialTables: {
    master_products: Row[];
    items: Row[];
    place_details?: Row[];
  },
  intercept?: CallInterceptor
) {
  const tables: Record<string, Row[]> = {
    master_products: initialTables.master_products.map(r => structuredClone(r)),
    items: initialTables.items.map(r => structuredClone(r)),
    place_details: (initialTables.place_details ?? []).map(r => structuredClone(r)),
  };
  const calls: RecordedCall[] = [];
  let triggerSeq = 0;

  const readColumnValue = (row: Row, col: string): unknown => {
    const arrowIdx = col.indexOf('->>');
    if (arrowIdx !== -1) {
      const jsonCol = col.slice(0, arrowIdx);
      const jsonKey = col.slice(arrowIdx + 3);
      const obj = row[jsonCol];
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const val = (obj as Row)[jsonKey];
        return val === undefined || val === null ? null : String(val);
      }
      return null;
    }
    return row[col];
  };

  const matches = (row: Row, filters: readonly RecordedFilter[]): boolean =>
    filters.every(f => {
      const val = readColumnValue(row, f.col);
      if (f.kind === 'eq') return val === f.value;
      if (f.kind === 'is') return val === f.value;
      if (f.kind === 'in') return Array.isArray(f.value) && f.value.includes(val);
      return false;
    });

  const projectReturnedRow = (row: Row, cols?: string): Row => {
    const names = (cols ?? 'id')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const out: Row = {};
    for (const name of names) {
      if (Object.hasOwn(row, name)) {
        out[name] = structuredClone(row[name]);
      }
    }
    return out;
  };

  const client = {
    from(table: string) {
      let op: 'select' | 'update' = 'select';
      let selectCols: string | undefined;
      let patch: Row | undefined;
      let rangeBounds: [number, number] | undefined;
      let orderCol: string | undefined;
      const filters: RecordedFilter[] = [];

      const execute = async (single: boolean): Promise<unknown> => {
        const call: RecordedCall = {
          index: calls.length,
          table,
          op,
          ...(selectCols !== undefined ? { selectCols } : {}),
          ...(patch !== undefined ? { patch: structuredClone(patch) } : {}),
          filters: filters.map(f => ({ ...f })),
          single,
        };
        calls.push(call);

        if (intercept) {
          const override = await intercept(call, tables);
          if (override.handled) {
            return override.response;
          }
        }

        const list = tables[table] ?? [];
        let matched = list.filter(r => matches(r, filters));

        if (op === 'update') {
          const nextPatch = patch!;
          for (const row of matched) {
            Object.assign(row, structuredClone(nextPatch));
            if (table === 'master_products' || (table === 'items' && 'updated_at' in row)) {
              triggerSeq += 1;
              // Simulate Postgres BEFORE UPDATE trigger stamping server now() with microseconds.
              row.updated_at = `2026-12-26T16:40:00.${String(triggerSeq).padStart(6, '0')}+00:00`;
            }
          }
          const returned = matched.map(r => projectReturnedRow(r, selectCols));
          call.returnedRows = structuredClone(returned);
          return {
            data: returned,
            error: null,
            status: 200,
          };
        }

        if (orderCol) {
          const col = orderCol;
          matched = [...matched].sort((a, b) =>
            String(a[col] ?? '').localeCompare(String(b[col] ?? ''))
          );
        }
        if (rangeBounds) {
          const [from, to] = rangeBounds;
          matched = matched.slice(from, to + 1);
        }

        if (single) {
          const row = matched[0] ? structuredClone(matched[0]) : null;
          return { data: row, error: null, status: 200 };
        }
        return { data: matched.map(r => structuredClone(r)), error: null, status: 200 };
      };

      const chain: Record<string, unknown> = {
        select(cols?: string) {
          selectCols = cols;
          return chain;
        },
        update(nextPatch: Row) {
          op = 'update';
          patch = nextPatch;
          return chain;
        },
        eq(col: string, value: unknown) {
          filters.push({ kind: 'eq', col, value });
          return chain;
        },
        is(col: string, value: unknown) {
          filters.push({ kind: 'is', col, value });
          return chain;
        },
        in(col: string, value: unknown) {
          filters.push({ kind: 'in', col, value });
          return chain;
        },
        order(col: string) {
          orderCol = col;
          return chain;
        },
        range(from: number, to: number) {
          rangeBounds = [from, to];
          return chain;
        },
        maybeSingle() {
          return execute(true);
        },
        then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
          return execute(false).then(resolve, reject);
        },
      };

      return chain;
    },
  };

  return {
    client: client as unknown as RateSupabaseClient,
    tables,
    calls,
  };
}

const LOGO_URL = 'https://acb.com.vn/logo.png';
const PREV_UPDATED_AT = '2026-12-01T00:00:00Z';
const APPLIED_UPDATED_AT = '2026-12-02T00:00:00Z';

function makeWrite(overrides: Partial<LogoWrite> = {}): LogoWrite {
  return {
    masterId: 'm-1',
    itemId: 'i-1',
    entityType: 'service',
    modelKey: 'acb:express:unknown',
    name: 'ACB Express',
    ownerKey: 'banks:acb:standard',
    logoUrl: LOGO_URL,
    imageSource: { kind: 'official_logo', url: LOGO_URL, owner: 'banks:acb:standard' },
    previous: {
      master: {
        images: [],
        thumbnail: null,
        metadata: { note: 'kept' },
        updated_at: PREV_UPDATED_AT,
      },
      item: { images: [], thumbnail: null },
    },
    ...overrides,
  };
}

function makeMasterBeforeApply(extra: Row = {}): Row {
  return {
    id: 'm-1',
    model_key: 'banks:acb:standard',
    name: 'ACB',
    brand: 'ACB',
    entity_type: 'organization',
    status: 'published',
    item_id: 'i-1',
    images: [],
    thumbnail: null,
    metadata: { note: 'kept', source_url: 'https://acb.com.vn' },
    updated_at: PREV_UPDATED_AT,
    ...extra,
  };
}

function makeMasterAfterApply(extra: Row = {}): Row {
  return {
    id: 'm-1',
    item_id: 'i-1',
    images: [LOGO_URL],
    thumbnail: LOGO_URL,
    updated_at: APPLIED_UPDATED_AT,
    metadata: {
      note: 'later',
      image_source: { kind: 'official_logo', url: LOGO_URL, owner: 'banks:acb:standard' },
    },
    ...extra,
  };
}

async function assertRejectsNoSecret(
  fn: () => Promise<unknown>,
  pattern: RegExp,
  label: string
): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, `${label}: expected rejection with Error`);
  assert.match(caught.message, pattern, `${label}: unexpected message "${caught.message}"`);
  assert.doesNotMatch(
    caught.message,
    /SECRET_/,
    `${label}: error message leaked secret: "${caught.message}"`
  );
  if (typeof caught.stack === 'string') {
    assert.doesNotMatch(
      caught.stack,
      /SECRET_/,
      `${label}: error stack leaked secret: "${caught.stack}"`
    );
  }
}

function throwingGetter(key: string, rest: Row = {}): unknown {
  return Object.defineProperty({ ...rest }, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`SECRET_${key}_GETTER`);
    },
  });
}

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function throwingIndexArray(): unknown {
  const arr: unknown[] = [{}];
  return Object.defineProperty(arr, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_INDEX_GETTER');
    },
  });
}

/* ------------------------------------------------------------------------------------------ */
/* writeLogo: rollback on read items / write items failures                                   */
/* ------------------------------------------------------------------------------------------ */

test('#5245 writeLogo: rolls back master_products with exact CAS guards when read items fails', async () => {
  const w = makeWrite();
  const { client, tables, calls } = makeStatefulSupabase(
    {
      master_products: [
        {
          id: 'm-1',
          item_id: 'i-1',
          images: [],
          thumbnail: null,
          metadata: { note: 'kept' },
          updated_at: PREV_UPDATED_AT,
        },
      ],
      items: [{ id: 'i-1', images: [], thumbnail: null }],
    },
    call => {
      if (call.table === 'items' && call.op === 'select') {
        return {
          handled: true,
          response: { data: null, error: { message: 'statement timeout' }, status: 500 },
        };
      }
      return { handled: false };
    }
  );

  await assertRejectsNoSecret(
    () => createSupabaseLogoStore(client).writeLogo(w),
    /^read items: statement timeout$/,
    'writeLogo read items failure'
  );

  // 3 queries: master update -> items maybeSingle (failed) -> master CAS rollback
  assert.equal(calls.length, 3);
  const masterWriteCall = calls[0]!;
  const rollbackCall = calls[2]!;
  assert.equal(masterWriteCall.selectCols, 'id, updated_at');
  const triggerUpdatedAt = masterWriteCall.returnedRows?.[0]?.updated_at;
  assert.equal(typeof triggerUpdatedAt, 'string');
  assert.notEqual(
    triggerUpdatedAt,
    masterWriteCall.patch!.updated_at,
    'trigger-stamped server updated_at differs from client ISO string'
  );

  assert.equal(rollbackCall.table, 'master_products');
  assert.equal(rollbackCall.op, 'update');
  assert.equal(rollbackCall.selectCols, 'id');
  assert.deepEqual(rollbackCall.patch, {
    images: [],
    thumbnail: null,
    metadata: { note: 'kept' },
    updated_at: PREV_UPDATED_AT,
  });
  assert.deepEqual(rollbackCall.filters, [
    { kind: 'eq', col: 'id', value: 'm-1' },
    { kind: 'eq', col: 'updated_at', value: triggerUpdatedAt },
    { kind: 'eq', col: 'thumbnail', value: LOGO_URL },
  ]);
  assert.equal(rollbackCall.returnedRows?.length, 1, 'CAS rollback matched the trigger timestamp');

  // Master logo fields are restored to pre-write state (trigger stamps fresh updated_at); item untouched
  assert.deepEqual(tables.master_products[0]!.images, []);
  assert.equal(tables.master_products[0]!.thumbnail, null);
  assert.deepEqual(tables.master_products[0]!.metadata, { note: 'kept' });
  assert.notEqual(tables.master_products[0]!.updated_at, triggerUpdatedAt);
  assert.deepEqual(tables.items[0], { id: 'i-1', images: [], thumbnail: null });
});

test('#5245 writeLogo: rolls back master_products across write items failure modes (PostgREST error, HTTP 503, bad id, multi-row, network throw)', async () => {
  const cases: ReadonlyArray<{
    label: string;
    respond: () => unknown;
    pattern: RegExp;
  }> = [
    {
      label: 'PostgREST error',
      respond: () => ({ data: null, error: { message: 'deadlock detected' }, status: 500 }),
      pattern: /^write items: deadlock detected$/,
    },
    {
      label: 'HTTP 503',
      respond: () => ({ data: [{ id: 'i-1' }], error: null, status: 503 }),
      pattern: /^write items: PostgREST returned HTTP status 503$/,
    },
    {
      label: 'mismatched returned id',
      respond: () => ({ data: [{ id: 'i-other' }], error: null, status: 200 }),
      pattern: /^write items: PostgREST updated unexpected row id i-other \(expected i-1\)$/,
    },
    {
      label: 'multi-row update',
      respond: () => ({ data: [{ id: 'i-1' }, { id: 'i-2' }], error: null, status: 200 }),
      pattern: /^write items: PostgREST updated 2 rows for single item i-1$/,
    },
    {
      label: 'network rejection',
      respond: () => {
        throw new Error('write items: ECONNRESET');
      },
      pattern: /^write items: ECONNRESET$/,
    },
  ];

  for (const tc of cases) {
    const w = makeWrite();
    let itemUpdateCount = 0;
    const { client, tables, calls } = makeStatefulSupabase(
      {
        master_products: [
          {
            id: 'm-1',
            item_id: 'i-1',
            images: [],
            thumbnail: null,
            metadata: { note: 'kept' },
            updated_at: PREV_UPDATED_AT,
          },
        ],
        items: [{ id: 'i-1', images: [], thumbnail: null }],
      },
      call => {
        if (call.table === 'items' && call.op === 'update') {
          itemUpdateCount += 1;
          if (itemUpdateCount === 1) {
            return { handled: true, response: tc.respond() };
          }
        }
        return { handled: false };
      }
    );

    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(w),
      tc.pattern,
      `writeLogo write items (${tc.label})`
    );

    // 5 queries: master update -> items maybeSingle -> items update (failed) -> items CAS rollback
    // (0 rows, confirming item did not commit) -> master CAS rollback
    assert.equal(calls.length, 5, tc.label);
    const itemWriteCall = calls[2]!;
    const writeToken = (itemWriteCall.patch!.metadata as Row)?.official_logo_write_token;
    assert.equal(typeof writeToken, 'string', tc.label);
    assert.ok((writeToken as string).length > 0, tc.label);

    const itemRollbackCall = calls[3]!;
    assert.equal(itemRollbackCall.table, 'items');
    assert.equal(itemRollbackCall.op, 'update');
    assert.equal(itemRollbackCall.selectCols, 'id');
    assert.deepEqual(itemRollbackCall.patch, { images: [], thumbnail: null, metadata: {} });
    assert.deepEqual(itemRollbackCall.filters, [
      { kind: 'eq', col: 'id', value: 'i-1' },
      { kind: 'eq', col: 'thumbnail', value: LOGO_URL },
      { kind: 'eq', col: 'metadata->>official_logo_write_token', value: writeToken },
    ]);

    const triggerUpdatedAt = calls[0]!.returnedRows?.[0]?.updated_at;
    assert.equal(typeof triggerUpdatedAt, 'string', tc.label);
    assert.notEqual(triggerUpdatedAt, calls[0]!.patch!.updated_at, tc.label);
    assert.deepEqual(calls[4]!.filters, [
      { kind: 'eq', col: 'id', value: 'm-1' },
      { kind: 'eq', col: 'updated_at', value: triggerUpdatedAt },
      { kind: 'eq', col: 'thumbnail', value: LOGO_URL },
    ]);
    assert.equal(calls[4]!.returnedRows?.length, 1, tc.label);
    assert.deepEqual(tables.master_products[0]!.images, []);
    assert.equal(tables.master_products[0]!.thumbnail, null);
    assert.deepEqual(tables.master_products[0]!.metadata, { note: 'kept' });
    assert.deepEqual(tables.items[0], { id: 'i-1', images: [], thumbnail: null });
  }
});

test('#5245 writeLogo: when items update commits before failing (503 / network drop), rolls back both item and master so re-run writes both', async () => {
  for (const mode of ['http_503', 'network_throw'] as const) {
    let failFirstItemWrite = true;
    const { client, tables, calls } = makeStatefulSupabase(
      {
        master_products: [makeMasterBeforeApply()],
        items: [{ id: 'i-1', images: [], thumbnail: null }],
      },
      (call, db) => {
        if (call.table === 'items' && call.op === 'update' && failFirstItemWrite) {
          failFirstItemWrite = false;
          // Simulate DB commit succeeding right before the gateway returns 503 or connection drops.
          Object.assign(db.items![0]!, structuredClone(call.patch!));
          if (mode === 'http_503') {
            return {
              handled: true,
              response: { data: [{ id: 'i-1' }], error: null, status: 503 },
            };
          }
          throw new Error('write items: ECONNRESET after commit');
        }
        return { handled: false };
      }
    );

    const store = createSupabaseLogoStore(client);
    const pickedLogo: PickedLogo = {
      url: LOGO_URL,
      source: 'jsonld',
      format: 'png',
      width: 300,
      height: 300,
      sameSite: true,
    };
    const deps = {
      pickForSite: async () => ({
        reachable: true,
        result: { logo: pickedLogo, candidates: 1, rejected: [] },
      }),
      now: () => new Date('2026-12-10T00:00:00Z'),
      writeSnapshot: async () => '/tmp/fake-snapshot.json',
    };

    const expectedPattern =
      mode === 'http_503'
        ? /write failed at banks:acb:standard: write items: PostgREST returned HTTP status 503/
        : /write failed at banks:acb:standard: write items: ECONNRESET after commit/;

    await assertRejectsNoSecret(
      () => runLogos(store, { apply: true, expect: 1 }, deps),
      expectedPattern,
      `committed items failure (${mode})`
    );

    // Both item and master logo fields were rolled back to pre-write state.
    assert.equal(tables.items[0]!.thumbnail, null, mode);
    assert.deepEqual(tables.items[0]!.images, [], mode);
    assert.equal(tables.master_products[0]!.thumbnail, null, mode);
    assert.deepEqual(tables.master_products[0]!.images, [], mode);
    assert.deepEqual(tables.master_products[0]!.metadata, {
      note: 'kept',
      source_url: 'https://acb.com.vn',
    });

    // Verify item rollback occurred BEFORE master rollback.
    const updateCalls = calls.filter(c => c.op === 'update');
    assert.deepEqual(
      updateCalls.map(c => c.table),
      ['master_products', 'items', 'items', 'master_products'],
      mode
    );

    // Second runLogos cleanly plans and writes BOTH rows.
    const rerun = await runLogos(store, { apply: true, expect: 1 }, deps);
    assert.equal(rerun.written, 1, mode);
    assert.deepEqual(rerun.skipped, [], mode);
    assert.equal(tables.master_products[0]!.thumbnail, LOGO_URL, mode);
    assert.equal(tables.items[0]!.thumbnail, LOGO_URL, mode);
  }
});

test('#5245 writeLogo: when committed items update fails AND item rollback fails, leaves master intact so --revert restores both rows without leaking secrets', async () => {
  const itemRollbackFailures: ReadonlyArray<{ label: string; respond: () => unknown }> = [
    {
      label: 'PostgREST error with secret',
      respond: () => ({
        data: null,
        error: { message: 'SECRET_ITEM_ROLLBACK_DB' },
        status: 500,
      }),
    },
    {
      label: 'network throw with secret',
      respond: () => {
        throw new Error('SECRET_ITEM_ROLLBACK_NET');
      },
    },
    {
      label: 'HTTP 503',
      respond: () => ({ data: [{ id: 'i-1' }], error: null, status: 503 }),
    },
    {
      label: 'throwing getter envelope',
      respond: () => throwingGetter('data', { error: null, status: 200 }),
    },
    {
      label: 'revoked proxy envelope',
      respond: () => revokedProxy(),
    },
    {
      label: 'mismatched returned id',
      respond: () => ({ data: [{ id: 'SECRET_ITEM_OTHER' }], error: null, status: 200 }),
    },
    {
      label: 'multi-row update',
      respond: () => ({ data: [{ id: 'i-1' }, { id: 'i-2' }], error: null, status: 200 }),
    },
  ];

  for (const rb of itemRollbackFailures) {
    let itemUpdateCount = 0;
    let masterUpdateCount = 0;
    let savedSnapshot: LogoSnapshot | null = null;
    const { client, tables } = makeStatefulSupabase(
      {
        master_products: [makeMasterBeforeApply()],
        items: [{ id: 'i-1', images: [], thumbnail: null }],
      },
      (call, db) => {
        if (call.table === 'master_products' && call.op === 'update') {
          masterUpdateCount += 1;
          return { handled: false };
        }
        if (call.table === 'items' && call.op === 'update') {
          itemUpdateCount += 1;
          if (itemUpdateCount === 1) {
            // Primary items write commits, then fails with 503.
            Object.assign(db.items![0]!, structuredClone(call.patch!));
            return {
              handled: true,
              response: { data: [{ id: 'i-1' }], error: null, status: 503 },
            };
          }
          if (itemUpdateCount === 2) {
            // Compensating item rollback fails too.
            return { handled: true, response: rb.respond() };
          }
        }
        return { handled: false };
      }
    );

    const store = createSupabaseLogoStore(client);
    const pickedLogo: PickedLogo = {
      url: LOGO_URL,
      source: 'jsonld',
      format: 'png',
      width: 300,
      height: 300,
      sameSite: true,
    };
    const deps = {
      pickForSite: async () => ({
        reachable: true,
        result: { logo: pickedLogo, candidates: 1, rejected: [] },
      }),
      now: () => new Date('2026-12-10T00:00:00Z'),
      writeSnapshot: async (snap: LogoSnapshot) => {
        savedSnapshot = snap;
        return '/tmp/fake-snapshot.json';
      },
    };

    await assertRejectsNoSecret(
      () => runLogos(store, { apply: true, expect: 1 }, deps),
      /write failed at banks:acb:standard: write items: PostgREST returned HTTP status 503/,
      `item rollback failure (${rb.label})`
    );

    // Master rollback was NOT issued because item rollback could not confirm item cleanliness.
    assert.equal(masterUpdateCount, 1, rb.label);
    assert.equal(itemUpdateCount, 2, rb.label);
    assert.equal(tables.master_products[0]!.thumbnail, LOGO_URL, rb.label);
    assert.equal(tables.items[0]!.thumbnail, LOGO_URL, rb.label);
    assert.ok(savedSnapshot !== null, rb.label);

    // Because master_products kept its logo + image_source, --revert cleanly restores BOTH rows.
    const reverted = await runRevert(store, savedSnapshot!, {
      apply: true,
      expect: 1,
      revert: 'snap.json',
    });
    assert.equal(reverted.restored, 1, rb.label);
    assert.deepEqual(reverted.skipped, [], rb.label);
    assert.equal(tables.master_products[0]!.thumbnail, null, rb.label);
    assert.deepEqual(tables.master_products[0]!.images, [], rb.label);
    assert.equal((tables.master_products[0]!.metadata as Row).image_source, undefined, rb.label);
    assert.equal(tables.items[0]!.thumbnail, null, rb.label);
    assert.deepEqual(tables.items[0]!.images, [], rb.label);
  }
});

test('#5245 writeLogo: CAS 0-row rollback never clobbers a concurrent writer on master_products', async () => {
  for (const mutation of ['updated_at_changed', 'thumbnail_changed'] as const) {
    const concurrentUpdatedAt = '2026-12-26T12:00:00Z';
    const concurrentPhoto = 'https://cdn.example/real-photo.jpg';
    const w = makeWrite();
    let itemUpdateCount = 0;
    const { client, tables, calls } = makeStatefulSupabase(
      {
        master_products: [
          {
            id: 'm-1',
            item_id: 'i-1',
            images: [],
            thumbnail: null,
            metadata: { note: 'kept' },
            updated_at: PREV_UPDATED_AT,
          },
        ],
        items: [{ id: 'i-1', images: [], thumbnail: null }],
      },
      (call, db) => {
        if (call.table === 'items' && call.op === 'update') {
          itemUpdateCount += 1;
          if (itemUpdateCount === 1) {
            // Concurrent writer updates master_products while items update is in flight.
            if (mutation === 'updated_at_changed') {
              db.master_products![0]!.updated_at = concurrentUpdatedAt;
              db.master_products![0]!.metadata = { note: 'concurrent-edit' };
            } else {
              db.master_products![0]!.thumbnail = concurrentPhoto;
              db.master_products![0]!.images = [concurrentPhoto];
            }
            return {
              handled: true,
              response: { data: null, error: { message: 'items write boom' }, status: 500 },
            };
          }
        }
        return { handled: false };
      }
    );

    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(w),
      /^write items: items write boom$/,
      `writeLogo concurrent writer (${mutation})`
    );

    assert.equal(calls.length, 5);
    if (mutation === 'updated_at_changed') {
      assert.equal(tables.master_products[0]!.updated_at, concurrentUpdatedAt);
      assert.deepEqual(tables.master_products[0]!.metadata, { note: 'concurrent-edit' });
    } else {
      assert.equal(tables.master_products[0]!.thumbnail, concurrentPhoto);
      assert.deepEqual(tables.master_products[0]!.images, [concurrentPhoto]);
    }
  }
});

test('#5245 writeLogo: rollback error never masks primary item error and never leaks secrets', async () => {
  const rollbackFailures: ReadonlyArray<{ label: string; respond: () => unknown }> = [
    {
      label: 'PostgREST error with secret',
      respond: () => ({
        data: null,
        error: { message: 'SECRET_ROLLBACK_DB_FAILURE' },
        status: 500,
      }),
    },
    {
      label: 'network throw with secret',
      respond: () => {
        throw new Error('SECRET_ROLLBACK_NETWORK_FAILURE');
      },
    },
    {
      label: 'HTTP 503 with secret payload',
      respond: () => ({ data: [{ id: 'SECRET_ROW' }], error: null, status: 503 }),
    },
    {
      label: 'throwing getter envelope',
      respond: () => throwingGetter('data', { error: null, status: 200 }),
    },
    {
      label: 'revoked proxy envelope',
      respond: () => revokedProxy(),
    },
    {
      label: 'mismatched returned id',
      respond: () => ({ data: [{ id: 'SECRET_OTHER_ID' }], error: null, status: 200 }),
    },
    {
      label: 'multi-row update',
      respond: () => ({ data: [{ id: 'm-1' }, { id: 'm-2' }], error: null, status: 200 }),
    },
  ];

  for (const primaryStage of ['read', 'write'] as const) {
    for (const rb of rollbackFailures) {
      let masterUpdateCount = 0;
      let itemUpdateCount = 0;
      const { client } = makeStatefulSupabase(
        {
          master_products: [
            {
              id: 'm-1',
              item_id: 'i-1',
              images: [],
              thumbnail: null,
              metadata: { note: 'kept' },
              updated_at: PREV_UPDATED_AT,
            },
          ],
          items: [{ id: 'i-1', images: [], thumbnail: null }],
        },
        call => {
          if (call.table === 'master_products' && call.op === 'update') {
            masterUpdateCount += 1;
            if (masterUpdateCount === 2) {
              return { handled: true, response: rb.respond() };
            }
            return { handled: false };
          }
          if (primaryStage === 'read' && call.table === 'items' && call.op === 'select') {
            return {
              handled: true,
              response: { data: null, error: { message: 'primary read failure' }, status: 500 },
            };
          }
          if (primaryStage === 'write' && call.table === 'items' && call.op === 'update') {
            itemUpdateCount += 1;
            if (itemUpdateCount === 1) {
              return {
                handled: true,
                response: { data: null, error: { message: 'primary write failure' }, status: 500 },
              };
            }
            // Second items update is rollbackItemLogo -> succeeds with 0 rows so master rollback runs.
            return { handled: false };
          }
          return { handled: false };
        }
      );

      const expected =
        primaryStage === 'read'
          ? /^read items: primary read failure$/
          : /^write items: primary write failure$/;
      await assertRejectsNoSecret(
        () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
        expected,
        `writeLogo ${primaryStage} + rollback (${rb.label})`
      );
      assert.equal(masterUpdateCount, 2, `rollback attempted for ${primaryStage}/${rb.label}`);
    }
  }
});

test('#5245 writeLogo: does not roll back when item is absent, already pictured, or loses item CAS', async () => {
  // Item absent (maybeSingle -> null)
  {
    const { client, tables, calls } = makeStatefulSupabase({
      master_products: [
        {
          id: 'm-1',
          item_id: 'i-1',
          images: [],
          thumbnail: null,
          metadata: { note: 'kept' },
          updated_at: PREV_UPDATED_AT,
        },
      ],
      items: [],
    });
    const res = await createSupabaseLogoStore(client).writeLogo(makeWrite());
    assert.deepEqual(res, { master: 1, item: 0 });
    assert.equal(calls.length, 2);
    assert.equal(tables.master_products[0]!.thumbnail, LOGO_URL);
  }

  // Item already has a photo when read
  {
    const { client, tables, calls } = makeStatefulSupabase({
      master_products: [
        {
          id: 'm-1',
          item_id: 'i-1',
          images: [],
          thumbnail: null,
          metadata: { note: 'kept' },
          updated_at: PREV_UPDATED_AT,
        },
      ],
      items: [
        {
          id: 'i-1',
          images: ['https://img.example/p.jpg'],
          thumbnail: 'https://img.example/p.jpg',
        },
      ],
    });
    const res = await createSupabaseLogoStore(client).writeLogo(makeWrite());
    assert.deepEqual(res, { master: 1, item: 0 });
    assert.equal(calls.length, 2);
    assert.equal(tables.master_products[0]!.thumbnail, LOGO_URL);
  }

  // Item CAS miss (0 rows updated)
  {
    const { client, tables, calls } = makeStatefulSupabase(
      {
        master_products: [
          {
            id: 'm-1',
            item_id: 'i-1',
            images: [],
            thumbnail: null,
            metadata: { note: 'kept' },
            updated_at: PREV_UPDATED_AT,
          },
        ],
        items: [{ id: 'i-1', images: [], thumbnail: null }],
      },
      call => {
        if (call.table === 'items' && call.op === 'update') {
          return { handled: true, response: { data: [], error: null, status: 200 } };
        }
        return { handled: false };
      }
    );
    const res = await createSupabaseLogoStore(client).writeLogo(makeWrite());
    assert.deepEqual(res, { master: 1, item: 0 });
    assert.equal(calls.length, 3);
    assert.equal(tables.master_products[0]!.thumbnail, LOGO_URL);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* restoreLogo: rollback on restore items failures                                            */
/* ------------------------------------------------------------------------------------------ */

test('#5245 restoreLogo: selects images and rolls back master_products with .is(thumbnail, null) when prev.thumbnail is null', async () => {
  const curImages = [LOGO_URL, 'https://acb.com.vn/secondary.png'];
  const w = makeWrite();
  const { client, tables, calls } = makeStatefulSupabase(
    {
      master_products: [makeMasterAfterApply({ images: curImages })],
      items: [{ id: 'i-1', images: [LOGO_URL], thumbnail: LOGO_URL }],
    },
    call => {
      if (call.table === 'items' && call.op === 'update') {
        return {
          handled: true,
          response: { data: null, error: { message: 'items restore timeout' }, status: 500 },
        };
      }
      return { handled: false };
    }
  );

  await assertRejectsNoSecret(
    () => createSupabaseLogoStore(client).restoreLogo(w),
    /^restore items: items restore timeout$/,
    'restoreLogo items failure (prev.thumbnail === null)'
  );

  // 4 queries: master select -> master restore -> items restore (failed) -> master rollback
  assert.equal(calls.length, 4);
  const initialReadCall = calls[0]!;
  assert.match(initialReadCall.selectCols ?? '', /\bimages\b/);
  const masterRestoreCall = calls[1]!;
  assert.equal(masterRestoreCall.selectCols, 'id, updated_at');
  const triggerUpdatedAt = masterRestoreCall.returnedRows?.[0]?.updated_at;
  assert.equal(typeof triggerUpdatedAt, 'string');
  assert.notEqual(
    triggerUpdatedAt,
    masterRestoreCall.patch!.updated_at,
    'trigger-stamped server updated_at differs from client ISO string'
  );

  const rollbackCall = calls[3]!;
  assert.equal(rollbackCall.table, 'master_products');
  assert.equal(rollbackCall.op, 'update');
  assert.equal(rollbackCall.selectCols, 'id');
  assert.deepEqual(rollbackCall.patch, {
    images: curImages,
    thumbnail: LOGO_URL,
    metadata: {
      note: 'later',
      image_source: { kind: 'official_logo', url: LOGO_URL, owner: 'banks:acb:standard' },
    },
    updated_at: APPLIED_UPDATED_AT,
  });
  assert.deepEqual(rollbackCall.filters, [
    { kind: 'eq', col: 'id', value: 'm-1' },
    { kind: 'eq', col: 'updated_at', value: triggerUpdatedAt },
    { kind: 'is', col: 'thumbnail', value: null },
  ]);
  assert.equal(rollbackCall.returnedRows?.length, 1, 'CAS rollback matched the trigger timestamp');

  // Master logo fields and metadata are rolled back so a subsequent --revert will retry cleanly
  assert.deepEqual(tables.master_products[0]!.images, curImages);
  assert.equal(tables.master_products[0]!.thumbnail, LOGO_URL);
  assert.deepEqual(tables.master_products[0]!.metadata, {
    note: 'later',
    image_source: { kind: 'official_logo', url: LOGO_URL, owner: 'banks:acb:standard' },
  });
  assert.notEqual(tables.master_products[0]!.updated_at, triggerUpdatedAt);
  assert.deepEqual(tables.items[0], { id: 'i-1', images: [LOGO_URL], thumbnail: LOGO_URL });
});

test('#5245 restoreLogo: rolls back master_products with .eq(thumbnail, prev.thumbnail) when prev.thumbnail is non-null', async () => {
  const prevThumb = 'https://acb.com.vn/old-thumb.png';
  const w = makeWrite({
    previous: {
      master: {
        images: [prevThumb],
        thumbnail: prevThumb,
        metadata: { note: 'kept', image_source: { kind: 'manual', url: prevThumb } },
        updated_at: PREV_UPDATED_AT,
      },
      item: { images: [prevThumb], thumbnail: prevThumb },
    },
  });
  const { client, tables, calls } = makeStatefulSupabase(
    {
      master_products: [makeMasterAfterApply()],
      items: [{ id: 'i-1', images: [LOGO_URL], thumbnail: LOGO_URL }],
    },
    call => {
      if (call.table === 'items' && call.op === 'update') {
        return {
          handled: true,
          response: { data: [{ id: 'i-other' }], error: null, status: 200 },
        };
      }
      return { handled: false };
    }
  );

  await assertRejectsNoSecret(
    () => createSupabaseLogoStore(client).restoreLogo(w),
    /^restore items: PostgREST updated unexpected row id i-other \(expected i-1\)$/,
    'restoreLogo items failure (non-null prev.thumbnail)'
  );

  assert.equal(calls.length, 4);
  const triggerUpdatedAt = calls[1]!.returnedRows?.[0]?.updated_at;
  assert.equal(typeof triggerUpdatedAt, 'string');
  assert.deepEqual(calls[3]!.filters, [
    { kind: 'eq', col: 'id', value: 'm-1' },
    { kind: 'eq', col: 'updated_at', value: triggerUpdatedAt },
    { kind: 'eq', col: 'thumbnail', value: prevThumb },
  ]);
  assert.equal(calls[3]!.returnedRows?.length, 1);
  assert.deepEqual(tables.master_products[0]!.images, [LOGO_URL]);
  assert.equal(tables.master_products[0]!.thumbnail, LOGO_URL);
  assert.deepEqual(tables.master_products[0]!.metadata, makeMasterAfterApply().metadata);
});

test('#5245 restoreLogo: defaults omitted images to [w.logoUrl] and fails closed on unreadable images before writing', async () => {
  // Omitted images in mock row -> rollback safely defaults to [w.logoUrl]
  {
    const rowWithoutImages = makeMasterAfterApply();
    delete rowWithoutImages.images;
    const { client, calls } = makeStatefulSupabase(
      {
        master_products: [rowWithoutImages],
        items: [{ id: 'i-1', images: [LOGO_URL], thumbnail: LOGO_URL }],
      },
      call => {
        if (call.table === 'items' && call.op === 'update') {
          return {
            handled: true,
            response: { data: null, error: { message: 'items unavailable' }, status: 503 },
          };
        }
        return { handled: false };
      }
    );

    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^restore items: items unavailable$/,
      'restoreLogo omitted images fallback'
    );
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[3]!.patch!.images, [LOGO_URL]);
  }

  // Unreadable images array -> fails closed BEFORE issuing any master_products update
  {
    const { client, calls } = makeStatefulSupabase(
      {
        master_products: [],
        items: [],
      },
      call => {
        if (call.table === 'master_products' && call.op === 'select') {
          return {
            handled: true,
            response: {
              data: makeMasterAfterApply({ images: throwingIndexArray() }),
              error: null,
              status: 200,
            },
          };
        }
        return { handled: false };
      }
    );

    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^read master_products: PostgREST returned an unreadable images field$/,
      'restoreLogo throwing images array'
    );
    assert.equal(calls.length, 1, 'no update issued when initial read images are unreadable');
  }
});

test('#5245 restoreLogo: CAS 0-row rollback never clobbers a concurrent writer on master_products', async () => {
  for (const mutation of ['updated_at_changed', 'thumbnail_changed'] as const) {
    const concurrentUpdatedAt = '2026-12-26T15:00:00Z';
    const concurrentPhoto = 'https://cdn.example/new-upload.jpg';
    const { client, tables, calls } = makeStatefulSupabase(
      {
        master_products: [makeMasterAfterApply()],
        items: [{ id: 'i-1', images: [LOGO_URL], thumbnail: LOGO_URL }],
      },
      (call, db) => {
        if (call.table === 'items' && call.op === 'update') {
          if (mutation === 'updated_at_changed') {
            db.master_products![0]!.updated_at = concurrentUpdatedAt;
            db.master_products![0]!.metadata = { note: 'concurrent-after-restore' };
          } else {
            db.master_products![0]!.thumbnail = concurrentPhoto;
            db.master_products![0]!.images = [concurrentPhoto];
          }
          return {
            handled: true,
            response: { data: null, error: { message: 'items restore error' }, status: 500 },
          };
        }
        return { handled: false };
      }
    );

    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^restore items: items restore error$/,
      `restoreLogo concurrent writer (${mutation})`
    );

    assert.equal(calls.length, 4);
    if (mutation === 'updated_at_changed') {
      assert.equal(tables.master_products[0]!.updated_at, concurrentUpdatedAt);
      assert.deepEqual(tables.master_products[0]!.metadata, { note: 'concurrent-after-restore' });
    } else {
      assert.equal(tables.master_products[0]!.thumbnail, concurrentPhoto);
      assert.deepEqual(tables.master_products[0]!.images, [concurrentPhoto]);
    }
  }
});

test('#5245 restoreLogo: rollback error never masks primary restore items error and never leaks secrets', async () => {
  const rollbackFailures: ReadonlyArray<{ label: string; respond: () => unknown }> = [
    {
      label: 'PostgREST error with secret',
      respond: () => ({
        data: null,
        error: { message: 'SECRET_RESTORE_ROLLBACK_ERR' },
        status: 500,
      }),
    },
    {
      label: 'network throw with secret',
      respond: () => {
        throw new Error('SECRET_RESTORE_ROLLBACK_NET');
      },
    },
    {
      label: 'HTTP 500',
      respond: () => ({ data: [{ id: 'm-1' }], error: null, status: 500 }),
    },
    {
      label: 'throwing getter envelope',
      respond: () => throwingGetter('data', { error: null, status: 200 }),
    },
    {
      label: 'revoked proxy envelope',
      respond: () => revokedProxy(),
    },
    {
      label: 'mismatched returned id',
      respond: () => ({ data: [{ id: 'SECRET_WRONG_ID' }], error: null, status: 200 }),
    },
    {
      label: 'multi-row update',
      respond: () => ({ data: [{ id: 'm-1' }, { id: 'm-2' }], error: null, status: 200 }),
    },
  ];

  for (const rb of rollbackFailures) {
    let masterUpdateCount = 0;
    const { client } = makeStatefulSupabase(
      {
        master_products: [makeMasterAfterApply()],
        items: [{ id: 'i-1', images: [LOGO_URL], thumbnail: LOGO_URL }],
      },
      call => {
        if (call.table === 'master_products' && call.op === 'update') {
          masterUpdateCount += 1;
          if (masterUpdateCount === 2) {
            return { handled: true, response: rb.respond() };
          }
          return { handled: false };
        }
        if (call.table === 'items' && call.op === 'update') {
          return {
            handled: true,
            response: { data: null, error: { message: 'primary restore items err' }, status: 500 },
          };
        }
        return { handled: false };
      }
    );

    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^restore items: primary restore items err$/,
      `restoreLogo rollback (${rb.label})`
    );
    assert.equal(masterUpdateCount, 2, `rollback attempted for ${rb.label}`);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* End-to-end idempotent re-run recovery: apply and revert                                    */
/* ------------------------------------------------------------------------------------------ */

test('#5245 end-to-end: transient items failure during apply rolls back master so re-run cleanly updates both rows', async () => {
  let failNextItemWrite = true;
  const { client, tables } = makeStatefulSupabase(
    {
      master_products: [makeMasterBeforeApply()],
      items: [{ id: 'i-1', images: [], thumbnail: null }],
    },
    call => {
      if (call.table === 'items' && call.op === 'update' && failNextItemWrite) {
        failNextItemWrite = false;
        return {
          handled: true,
          response: { data: null, error: { message: 'transient items 503' }, status: 503 },
        };
      }
      return { handled: false };
    }
  );

  const store = createSupabaseLogoStore(client);
  const pickedLogo: PickedLogo = {
    url: LOGO_URL,
    source: 'jsonld',
    format: 'png',
    width: 300,
    height: 300,
    sameSite: true,
  };
  let savedSnapshot: LogoSnapshot | null = null;
  const deps = {
    pickForSite: async () => ({
      reachable: true,
      result: { logo: pickedLogo, candidates: 1, rejected: [] },
    }),
    now: () => new Date('2026-12-10T00:00:00Z'),
    writeSnapshot: async (snap: LogoSnapshot) => {
      savedSnapshot = snap;
      return '/tmp/fake-snapshot.json';
    },
  };

  // Run 1: fails on items write, rolls back master_products cleanly
  await assertRejectsNoSecret(
    () => runLogos(store, { apply: true, expect: 1 }, deps),
    /write failed at banks:acb:standard: write items: transient items 503/,
    'first apply run fails on items write'
  );
  assert.equal(tables.master_products[0]!.thumbnail, null);
  assert.deepEqual(tables.master_products[0]!.images, []);
  assert.deepEqual(tables.master_products[0]!.metadata, {
    note: 'kept',
    source_url: 'https://acb.com.vn',
  });
  assert.equal(tables.items[0]!.thumbnail, null);

  // Run 2: re-plans from DB (does not skip master!), updates both master and item cleanly
  const second = await runLogos(store, { apply: true, expect: 1 }, deps);
  assert.equal(second.dryRun, false);
  assert.equal(second.written, 1);
  assert.deepEqual(second.skipped, []);
  assert.equal(tables.master_products[0]!.thumbnail, LOGO_URL);
  assert.deepEqual(tables.master_products[0]!.images, [LOGO_URL]);
  assert.equal(tables.items[0]!.thumbnail, LOGO_URL);
  assert.deepEqual(tables.items[0]!.images, [LOGO_URL]);
  assert.ok(savedSnapshot !== null);

  // Now simulate transient failure during --revert on items restore
  let failNextItemRestore = true;
  const revertMock = makeStatefulSupabase(
    {
      master_products: [tables.master_products[0]!],
      items: [tables.items[0]!],
    },
    call => {
      if (call.table === 'items' && call.op === 'update' && failNextItemRestore) {
        failNextItemRestore = false;
        return {
          handled: true,
          response: { data: null, error: { message: 'transient revert 503' }, status: 503 },
        };
      }
      return { handled: false };
    }
  );
  const revertStore = createSupabaseLogoStore(revertMock.client);

  // Revert Run 1: fails on items restore, rolls back master_products so it still holds logo
  await assertRejectsNoSecret(
    () => runRevert(revertStore, savedSnapshot!, { apply: true, expect: 1, revert: 'snap.json' }),
    /^restore items: transient revert 503$/,
    'first revert run fails on items restore'
  );
  assert.equal(revertMock.tables.master_products[0]!.thumbnail, LOGO_URL);
  assert.equal(revertMock.tables.items[0]!.thumbnail, LOGO_URL);

  // Revert Run 2: retries cleanly without skipping, restores both master and item
  const revertSecond = await runRevert(revertStore, savedSnapshot!, {
    apply: true,
    expect: 1,
    revert: 'snap.json',
  });
  assert.equal(revertSecond.dryRun, false);
  assert.equal(revertSecond.restored, 1);
  assert.deepEqual(revertSecond.skipped, []);
  assert.equal(revertMock.tables.master_products[0]!.thumbnail, null);
  assert.deepEqual(revertMock.tables.master_products[0]!.images, []);
  assert.equal((revertMock.tables.master_products[0]!.metadata as Row).image_source, undefined);
  assert.equal(revertMock.tables.items[0]!.thumbnail, null);
  assert.deepEqual(revertMock.tables.items[0]!.images, []);
});

test('#5245 writeLogo & restoreLogo: falls back to client updated_at when RETURNING omits updated_at', async () => {
  // writeLogo fallback when forward master update returns only { id }
  {
    let masterUpdates = 0;
    const { client, calls } = makeStatefulSupabase(
      {
        master_products: [],
        items: [],
      },
      call => {
        if (call.table === 'master_products' && call.op === 'update') {
          masterUpdates += 1;
          return { handled: true, response: { data: [{ id: 'm-1' }], error: null, status: 200 } };
        }
        if (call.table === 'items' && call.op === 'select') {
          return {
            handled: true,
            response: { data: null, error: { message: 'items select err' }, status: 500 },
          };
        }
        return { handled: false };
      }
    );

    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).writeLogo(makeWrite()),
      /^read items: items select err$/,
      'writeLogo fallback updated_at'
    );
    assert.equal(masterUpdates, 2);
    const clientUpdatedAt = calls[0]!.patch!.updated_at;
    assert.deepEqual(calls[2]!.filters, [
      { kind: 'eq', col: 'id', value: 'm-1' },
      { kind: 'eq', col: 'updated_at', value: clientUpdatedAt },
      { kind: 'eq', col: 'thumbnail', value: LOGO_URL },
    ]);
  }

  // restoreLogo fallback when forward master update returns only { id }
  {
    let masterUpdates = 0;
    const { client, calls } = makeStatefulSupabase(
      {
        master_products: [makeMasterAfterApply()],
        items: [{ id: 'i-1', images: [LOGO_URL], thumbnail: LOGO_URL }],
      },
      call => {
        if (call.table === 'master_products' && call.op === 'update') {
          masterUpdates += 1;
          return { handled: true, response: { data: [{ id: 'm-1' }], error: null, status: 200 } };
        }
        if (call.table === 'items' && call.op === 'update') {
          return {
            handled: true,
            response: { data: null, error: { message: 'items restore err' }, status: 500 },
          };
        }
        return { handled: false };
      }
    );

    await assertRejectsNoSecret(
      () => createSupabaseLogoStore(client).restoreLogo(makeWrite()),
      /^restore items: items restore err$/,
      'restoreLogo fallback updated_at'
    );
    assert.equal(masterUpdates, 2);
    assert.equal(calls[3]!.filters.length, 3);
    const clientUpdatedAt = calls[1]!.patch!.updated_at;
    assert.deepEqual(calls[3]!.filters, [
      { kind: 'eq', col: 'id', value: 'm-1' },
      { kind: 'eq', col: 'updated_at', value: clientUpdatedAt },
      { kind: 'is', col: 'thumbnail', value: null },
    ]);
  }
});

test('#5245 writeLogo: overlapping applies sharing an Item never undo each other on compensation', async () => {
  // Master A and Master B share Item i-shared and the same LOGO_URL.
  // Apply A reads empty i-shared; Apply B writes m-B and i-shared and succeeds; then Apply A's
  // items update fails (500/503). Apply A's compensation must guard on its own write token and
  // match 0 rows on i-shared, leaving B's Item logo intact while rolling back m-A.
  const wA = makeWrite({
    masterId: 'm-A',
    itemId: 'i-shared',
    modelKey: 'acb:express:v1',
    name: 'ACB Express v1',
  });
  const wB = makeWrite({
    masterId: 'm-B',
    itemId: 'i-shared',
    modelKey: 'acb:express:v2',
    name: 'ACB Express v2',
  });

  let bStarted = false;
  let bResult: { master: number; item: number } | null = null;
  let itemUpdatesSeen = 0;

  const { client, tables, calls } = makeStatefulSupabase(
    {
      master_products: [
        {
          id: 'm-A',
          item_id: 'i-shared',
          images: [],
          thumbnail: null,
          metadata: { note: 'kept-A' },
          updated_at: PREV_UPDATED_AT,
        },
        {
          id: 'm-B',
          item_id: 'i-shared',
          images: [],
          thumbnail: null,
          metadata: { note: 'kept-B' },
          updated_at: PREV_UPDATED_AT,
        },
      ],
      items: [
        {
          id: 'i-shared',
          images: [],
          thumbnail: null,
          metadata: { existing: 'keep' },
          updated_at: PREV_UPDATED_AT,
        },
      ],
    },
    async call => {
      // Interleave Apply B right when Apply A attempts its items update (after A already read empty i-shared).
      if (call.table === 'items' && call.op === 'update' && !bStarted) {
        bStarted = true;
        bResult = await createSupabaseLogoStore(client).writeLogo(wB);
        // Apply A's items update now fails with 503.
        return {
          handled: true,
          response: { data: null, error: { message: 'apply A items 503' }, status: 503 },
        };
      }
      if (call.table === 'items' && call.op === 'update') {
        itemUpdatesSeen += 1;
      }
      return { handled: false };
    }
  );

  await assertRejectsNoSecret(
    () => createSupabaseLogoStore(client).writeLogo(wA),
    /^write items: apply A items 503$/,
    'overlapping shared-item apply A failure'
  );

  // Apply B succeeded completely for both m-B and i-shared.
  assert.deepEqual(bResult, { master: 1, item: 1 });
  assert.ok(itemUpdatesSeen >= 2, 'Apply B write + Apply A compensation both executed');

  // Apply B's master AND shared Item BOTH retain the logo intact!
  const masterA = tables.master_products.find(r => r.id === 'm-A')!;
  const masterB = tables.master_products.find(r => r.id === 'm-B')!;
  const sharedItem = tables.items[0]!;
  assert.equal(masterB.thumbnail, LOGO_URL);
  assert.deepEqual(masterB.images, [LOGO_URL]);
  assert.equal(sharedItem.thumbnail, LOGO_URL);
  assert.deepEqual(sharedItem.images, [LOGO_URL]);
  assert.equal((sharedItem.metadata as Row).existing, 'keep');

  // Apply A's master was cleanly rolled back; its Item compensation matched 0 rows.
  assert.equal(masterA.thumbnail, null);
  assert.deepEqual(masterA.images, []);
  const aItemRollback = calls.find(
    c =>
      c.table === 'items' &&
      c.op === 'update' &&
      c.filters.some(f => f.col === 'metadata->>official_logo_write_token')
  );
  assert.ok(aItemRollback, 'Apply A ran token-guarded item rollback');
  assert.deepEqual(aItemRollback.returnedRows, [], 'Apply A did not touch Apply B item row');
});

test('#5245 restoreLogo: when items restore commits before failing (503), master rolls back and re-running --revert converges cleanly', async () => {
  let failFirstItemRestore = true;
  const w = makeWrite();
  const snapshot: LogoSnapshot = {
    version: 1,
    createdAt: '2026-12-10T00:00:00Z',
    writes: [w],
  };

  const { client, tables } = makeStatefulSupabase(
    {
      master_products: [makeMasterAfterApply()],
      items: [{ id: 'i-1', images: [LOGO_URL], thumbnail: LOGO_URL }],
    },
    (call, db) => {
      if (call.table === 'items' && call.op === 'update' && failFirstItemRestore) {
        failFirstItemRestore = false;
        // Simulate DB commit succeeding right before gateway returns 503.
        Object.assign(db.items![0]!, structuredClone(call.patch!));
        return {
          handled: true,
          response: { data: [{ id: 'i-1' }], error: null, status: 503 },
        };
      }
      return { handled: false };
    }
  );

  const store = createSupabaseLogoStore(client);

  // Revert Run 1: items restore committed then returned 503 -> master rolls back to holding logo.
  await assertRejectsNoSecret(
    () => runRevert(store, snapshot, { apply: true, expect: 1, revert: 'snap.json' }),
    /^restore items: PostgREST returned HTTP status 503$/,
    'committed items restore 503'
  );
  assert.equal(tables.master_products[0]!.thumbnail, LOGO_URL);
  assert.equal(tables.items[0]!.thumbnail, null);

  // Revert Run 2: converges cleanly (master restored, items update safely matches 0 rows).
  const second = await runRevert(store, snapshot, { apply: true, expect: 1, revert: 'snap.json' });
  assert.equal(second.restored, 1);
  assert.deepEqual(second.skipped, []);
  assert.equal(tables.master_products[0]!.thumbnail, null);
  assert.deepEqual(tables.master_products[0]!.images, []);
  assert.equal((tables.master_products[0]!.metadata as Row).image_source, undefined);
  assert.equal(tables.items[0]!.thumbnail, null);
  assert.deepEqual(tables.items[0]!.images, []);
});
