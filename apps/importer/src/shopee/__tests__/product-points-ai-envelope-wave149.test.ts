/**
 * DOS/Rate#5390 (Wave 149): validate PostgREST write envelopes, awaitResolvedResult
 * accessor-then and revoked Proxy handling, deterministic selectIn chunking,
 * and CLI auth envelopes in `product-points-ai.ts`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  runProductPointsAiJob,
  validateWorkerAuthResponse,
  type StoredProductPointRow,
} from '../jobs/product-points-ai.js';
import type { ReviewAiClient } from '../jobs/review-ai-points.js';
import type { RateSupabaseClient } from '../types.js';

const NOW = new Date('2026-12-26T12:00:00.000Z');
const CAT_PHONES = 'c0000000-0000-4000-8000-000000000001';
const MASTER_ONE = '11111111-1111-4111-8111-111111111111';
const MASTER_TWO = '22222222-2222-4222-8222-222222222222';
const MASTER_STALE = '33333333-3333-4333-8333-333333333333';
const INSERT_UUID_1 = '99999999-9999-4999-8999-000000000001';
const INSERT_UUID_2 = '99999999-9999-4999-8999-000000000002';

interface RecordedOp {
  readonly op: 'select' | 'insert' | 'delete';
  readonly table: string;
  readonly selectCols?: string;
  readonly payload?: unknown;
  readonly ids?: readonly string[];
  readonly inCol?: string;
}

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom on ${key}`);
    },
  });
  return target;
}

class CustomEnvelope {
  error: null = null;
  data: unknown = [{ id: INSERT_UUID_1 }];
  status = 201;
}

class CustomRow {
  id = INSERT_UUID_1;
}

class PrototypeAccessorThenable {
  constructor(private readonly result: unknown) {}

  get then(): (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => void {
    const res = this.result;
    return onFulfilled => {
      onFulfilled(res);
    };
  }
}

async function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const keys = Object.keys(props);
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, {
      value: props[key],
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
}

function makeFixtureTables(
  opts: {
    includeStale?: boolean;
    staleRowCount?: number;
    includeDue?: boolean;
    twoDueMasters?: boolean;
    oldDueAiCount?: number;
    twoClusters?: boolean;
  } = {}
): Record<string, Array<Record<string, unknown>>> {
  const includeStale = opts.includeStale ?? false;
  const staleRowCount = opts.staleRowCount ?? 1;
  const includeDue = opts.includeDue ?? true;
  const twoDueMasters = opts.twoDueMasters ?? false;
  const oldDueAiCount = opts.oldDueAiCount ?? 1;
  const twoClusters = opts.twoClusters ?? false;

  const productPoints: StoredProductPointRow[] = [];

  if (includeStale) {
    for (let i = 0; i < staleRowCount; i += 1) {
      productPoints.push({
        id: `ai-stale-${String(i).padStart(4, '0')}`,
        master_id: MASTER_STALE,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'Pin cu stale',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-11-01T00:00:00.000Z',
        last_seen: '2026-11-02T00:00:00.000Z',
        method: 'ai',
        updated_at: '2026-11-03T00:00:00.000Z',
      });
    }
  }

  const dueMasters = includeDue ? (twoDueMasters ? [MASTER_ONE, MASTER_TWO] : [MASTER_ONE]) : [];

  for (const mId of dueMasters) {
    productPoints.push({
      id: `code-${mId.slice(0, 4)}-1`,
      master_id: mId,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'pin trau dung ca ngay',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-12-20T00:00:00.000Z',
      last_seen: '2026-12-21T00:00:00.000Z',
      method: 'code',
      updated_at: '2026-12-25T12:00:00.000Z',
    });
    const aiCount = mId === MASTER_ONE ? oldDueAiCount : 1;
    for (let i = 0; i < aiCount; i += 1) {
      productPoints.push({
        id: `ai-old-${mId.slice(0, 4)}-${String(i).padStart(4, '0')}`,
        master_id: mId,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'Pin cu',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-20T00:00:00.000Z',
        last_seen: '2026-12-21T00:00:00.000Z',
        method: 'ai',
        updated_at: '2026-12-24T12:00:00.000Z',
      });
    }
  }

  const masters = dueMasters.map(id => ({ id, category_id: CAT_PHONES }));
  const listings = dueMasters.map((id, idx) => ({
    id: `prod-${idx + 1}`,
    cluster_id: id,
    origin: 'crawl',
  }));

  const reviews: Array<Record<string, unknown>> = [];
  const reviewPoints: Array<Record<string, unknown>> = [];
  for (let mIdx = 0; mIdx < dueMasters.length; mIdx += 1) {
    const prodId = `prod-${mIdx + 1}`;
    const rA = `rev-${mIdx + 1}-a`;
    const rB = `rev-${mIdx + 1}-b`;
    reviews.push(
      {
        id: rA,
        product_id: prodId,
        origin: 'crawl',
        reviewer_type: 'buyer',
        helpfulness_weight: 1,
        created_at: '2026-12-20T00:00:00.000Z',
        platform_created_at: '2026-12-20T00:00:00.000Z',
        review_flags: { include_in_rating: true, verdict: 'clean' },
      },
      {
        id: rB,
        product_id: prodId,
        origin: 'crawl',
        reviewer_type: 'buyer',
        helpfulness_weight: 1,
        created_at: '2026-12-21T00:00:00.000Z',
        platform_created_at: '2026-12-21T00:00:00.000Z',
        review_flags: { include_in_rating: true, verdict: 'clean' },
      }
    );
    reviewPoints.push(
      {
        id: `rp-${mIdx + 1}-1a`,
        review_id: rA,
        criterion_key: 'battery',
        kind: 'pro',
        body: 'pin trau dung ca ngay',
        method: 'writer',
      },
      {
        id: `rp-${mIdx + 1}-1b`,
        review_id: rB,
        criterion_key: 'battery',
        kind: 'pro',
        body: 'pin trau dung ca ngay',
        method: 'writer',
      }
    );
    if (twoClusters) {
      reviewPoints.push(
        {
          id: `rp-${mIdx + 1}-2a`,
          review_id: rA,
          criterion_key: 'camera',
          kind: 'pro',
          body: 'camera chup anh sac net',
          method: 'writer',
        },
        {
          id: `rp-${mIdx + 1}-2b`,
          review_id: rB,
          criterion_key: 'camera',
          kind: 'pro',
          body: 'camera chup anh sac net',
          method: 'writer',
        }
      );
    }
  }

  return {
    product_points: productPoints as unknown as Array<Record<string, unknown>>,
    master_products: masters,
    categories: [{ id: CAT_PHONES, slug: 'smartphones' }],
    products: listings,
    reviews,
    review_points: reviewPoints,
  };
}

function makeFakeAi(twoMasters = false, twoClusters = false): ReviewAiClient {
  const masters = twoMasters ? [MASTER_ONE, MASTER_TWO] : [MASTER_ONE];
  return {
    async createBatch() {
      return { id: 'batch-wave149' };
    },
    async batchStatus() {
      return 'ended';
    },
    async *results() {
      for (let i = 0; i < masters.length; i += 1) {
        const groups = twoClusters
          ? [
              { cluster_keys: [`battery:pro:rp-${i + 1}-1a`], sentence: 'Pin trau dung ca ngay' },
              {
                cluster_keys: [`camera:pro:rp-${i + 1}-2a`],
                sentence: 'Camera chup anh sac net',
              },
            ]
          : [{ cluster_keys: [`battery:pro:rp-${i + 1}-1a`], sentence: 'Pin trau dung ca ngay' }];
        yield {
          custom_id: masters[i]!,
          result: {
            type: 'succeeded',
            message: {
              stop_reason: 'end_turn',
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    groups,
                    verdict: 'Pin trau dung ca ngay.',
                  }),
                },
              ],
              usage: {},
            },
          },
        };
      }
    },
    async cancelBatch() {},
  };
}

function makeMockClient(
  writeHandler: (op: RecordedOp) => unknown,
  opts: {
    includeStale?: boolean;
    staleRowCount?: number;
    includeDue?: boolean;
    twoDueMasters?: boolean;
    oldDueAiCount?: number;
    twoClusters?: boolean;
    rawWriteReturn?: boolean;
    strictBuilderChains?: boolean;
    insertReturnedRows?: Record<string, unknown>[];
  } = {}
): {
  client: RateSupabaseClient;
  ops: RecordedOp[];
  tables: Record<string, Array<Record<string, unknown>>>;
} {
  const tables = makeFixtureTables(opts);
  const ops: RecordedOp[] = [];

  const wrapResult = (result: unknown): unknown =>
    opts.rawWriteReturn ? result : Promise.resolve(result);

  const makeSelectBuilder = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    const builder = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        rows = rows.filter(r => r[col] === val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        const set = new Set(vals);
        rows = rows.filter(r => set.has(r[col]));
        return builder;
      },
      gt: (col: string, val: string) => {
        rows = rows.filter(r => String(r[col] ?? '') > val);
        return builder;
      },
      order: (col: string) => {
        rows = [...rows].sort((a, b) => (String(a[col] ?? '') < String(b[col] ?? '') ? -1 : 1));
        return builder;
      },
      limit: (n: number) => {
        ops.push({ op: 'select', table });
        return Promise.resolve({
          data: rows.slice(0, Math.min(n, 1000)),
          error: null,
          status: 200,
        });
      },
    };
    return builder;
  };

  const client = {
    from: (table: string) => ({
      ...makeSelectBuilder(table),
      insert: (payload: Record<string, unknown>[]) => ({
        select: (cols: string) => {
          if (opts.strictBuilderChains) {
            assert.equal(cols, 'id', 'insert must chain .select("id")');
          }
          const rec: RecordedOp = { op: 'insert', table, selectCols: cols, payload };
          ops.push(rec);
          if (opts.insertReturnedRows && table === 'product_points') {
            tables.product_points!.push(...opts.insertReturnedRows);
          }
          return wrapResult(writeHandler(rec));
        },
        eq: () => {
          throw new Error('Unexpected .eq() chained onto insert');
        },
      }),
      delete: () => ({
        in: (col: string, ids: string[]) => {
          if (opts.strictBuilderChains) {
            assert.equal(col, 'id', 'delete must chain .in("id", ...)');
          }
          const rec: RecordedOp = { op: 'delete', table, inCol: col, ids: [...ids] };
          ops.push(rec);
          const wrapped = wrapResult(writeHandler(rec));
          if (
            opts.strictBuilderChains &&
            wrapped &&
            typeof wrapped === 'object' &&
            wrapped instanceof Promise
          ) {
            return Object.assign(wrapped, {
              select: () => {
                throw new Error('Unexpected .select() chained onto delete');
              },
              eq: () => {
                throw new Error('Unexpected .eq() chained onto delete');
              },
            });
          }
          return wrapped;
        },
        select: () => {
          throw new Error('Unexpected .select() chained onto delete');
        },
        eq: () => {
          throw new Error('Unexpected .eq() chained onto delete');
        },
      }),
    }),
  };

  return { client: client as unknown as RateSupabaseClient, ops, tables };
}

describe('product-points-ai Wave 149 PostgREST write envelope validation (#5390)', () => {
  it('accepts valid insert and delete envelopes while preserving .insert().select("id") and .delete().in() chains', async () => {
    const validCases: Array<{
      label: string;
      insertValue: unknown;
      deleteValue: unknown;
      insertedRowId?: string;
    }> = [
      {
        label: 'omitted status with { data, error: null } / { error: null }',
        insertValue: { data: [{ id: INSERT_UUID_1 }], error: null },
        deleteValue: { error: null },
      },
      {
        label: 'HTTP 200 insert / HTTP 200 delete with data: null',
        insertValue: { data: [{ id: INSERT_UUID_1 }], error: null, status: 200 },
        deleteValue: { data: null, error: null, status: 200 },
      },
      {
        label: 'HTTP 201 insert / HTTP 204 delete with data: null',
        insertValue: { data: [{ id: INSERT_UUID_1 }], error: null, status: 201 },
        deleteValue: { data: null, error: null, status: 204 },
      },
      {
        label: 'HTTP 201 insert / HTTP 200 delete with data: []',
        insertValue: { data: [{ id: INSERT_UUID_1 }], error: null, status: 201 },
        deleteValue: { data: [], error: null, status: 200 },
      },
      {
        label: 'HTTP 201 insert / HTTP 200 delete with valid plain row array',
        insertValue: { data: [{ id: INSERT_UUID_1 }], error: null, status: 201 },
        deleteValue: { data: [{ id: 'ai-old-1111-0000' }], error: null, status: 200 },
      },
      {
        label: 'status: undefined on both insert and delete',
        insertValue: { data: [{ id: INSERT_UUID_1 }], error: null, status: undefined },
        deleteValue: { data: null, error: null, status: undefined },
      },
      {
        label: 'null-prototype envelope and rows',
        insertValue: nullProto({
          data: [nullProto({ id: INSERT_UUID_1 })],
          error: null,
          status: 201,
        }),
        deleteValue: nullProto({ data: null, error: null, status: 204 }),
      },
      {
        label: 'uppercase UUID returned by insert is protected from subsequent replacement delete',
        insertValue: { data: [{ id: INSERT_UUID_1.toUpperCase() }], error: null, status: 201 },
        deleteValue: { data: null, error: null, status: 204 },
        insertedRowId: INSERT_UUID_1.toLowerCase(),
      },
    ];

    for (const c of validCases) {
      const { client, ops } = makeMockClient(
        op => (op.op === 'insert' ? c.insertValue : c.deleteValue),
        {
          includeStale: true,
          strictBuilderChains: true,
          insertReturnedRows: c.insertedRowId
            ? [
                {
                  id: c.insertedRowId,
                  master_id: MASTER_ONE,
                  method: 'ai',
                  updated_at: NOW.toISOString(),
                },
              ]
            : undefined,
        }
      );

      const res = await runProductPointsAiJob(client, {
        apply: true,
        now: NOW,
        aiClient: makeFakeAi(),
      });
      assert.equal(res.inserted, 1, `case "${c.label}" inserted`);
      assert.equal(res.deleted, 2, `case "${c.label}" deleted (stale + old due AI)`);
      const deleteIds = ops.filter(o => o.op === 'delete').flatMap(o => o.ids ?? []);
      assert.ok(
        !deleteIds.includes(INSERT_UUID_1.toLowerCase()),
        `case "${c.label}" must not delete newly inserted row`
      );
    }
  });

  it('aborts insert BEFORE calling delete on disallowed or invalid HTTP statuses (allowNoContent: false)', async () => {
    const hostileStatuses: unknown[] = [
      0,
      -0,
      -1,
      99,
      100,
      101,
      199,
      202,
      203,
      204,
      205,
      206,
      299,
      300,
      301,
      302,
      304,
      400,
      401,
      403,
      404,
      409,
      422,
      429,
      500,
      502,
      503,
      504,
      600,
      999,
      Number.MAX_SAFE_INTEGER,
      200.5,
      201.1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '200',
      '201',
      '204',
      '',
      '201\n',
      '\u0000',
      null,
      true,
      false,
      {},
      [],
      201n,
    ];

    for (const status of hostileStatuses) {
      const { client, ops } = makeMockClient(op => {
        if (op.op === 'insert') {
          return { data: [{ id: INSERT_UUID_1 }], error: null, status };
        }
        return { data: null, error: null, status: 204 };
      });
      await assert.rejects(
        () =>
          runProductPointsAiJob(client, {
            apply: true,
            now: NOW,
            aiClient: makeFakeAi(),
          }),
        /product_points AI insert for .*: PostgREST returned (?:invalid )?HTTP status/,
        `expected insert status ${String(status)} to fail closed`
      );
      assert.equal(
        ops.filter(o => o.op === 'delete').length,
        0,
        `insert failure on status ${String(status)} must NEVER proceed to delete`
      );
    }
  });

  it('aborts insert BEFORE calling delete on malformed envelopes, falsy errors, throwing getters, Proxies, and corrupted insert return rows', async () => {
    const makeRevoked = () => {
      const { proxy, revoke } = Proxy.revocable({ data: [{ id: INSERT_UUID_1 }], error: null }, {});
      revoke();
      return proxy;
    };

    const ownProtoEnvelope = { data: [{ id: INSERT_UUID_1 }], error: null };
    Object.defineProperty(ownProtoEnvelope, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const ownProtoRow = { id: INSERT_UUID_1 };
    Object.defineProperty(ownProtoRow, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const throwingLengthArray = new Proxy([{ id: INSERT_UUID_1 }], {
      get(target, prop, receiver) {
        if (prop === 'length') {
          throw new Error('length exploded');
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const throwingIndexArray: unknown[] = [{ id: INSERT_UUID_1 }];
    withThrowingGetter(throwingIndexArray, '0');

    const cases: Array<{
      label: string;
      makeValue: () => unknown;
      rawWriteReturn?: boolean;
      expectedPattern?: RegExp;
    }> = [
      { label: 'null', makeValue: () => null },
      { label: 'undefined', makeValue: () => undefined },
      { label: 'string', makeValue: () => 'ok' },
      { label: 'number 201', makeValue: () => 201 },
      { label: 'boolean true', makeValue: () => true },
      { label: 'symbol', makeValue: () => Symbol('env') },
      { label: 'bigint', makeValue: () => 1n },
      { label: 'function', makeValue: () => () => null },
      { label: 'array envelope', makeValue: () => [{ id: INSERT_UUID_1 }] },
      {
        label: 'Date envelope',
        makeValue: () => Object.assign(new Date(), { data: [{ id: INSERT_UUID_1 }], error: null }),
      },
      {
        label: 'Map envelope',
        makeValue: () => Object.assign(new Map(), { data: [{ id: INSERT_UUID_1 }], error: null }),
      },
      {
        label: 'Set envelope',
        makeValue: () => Object.assign(new Set(), { data: [{ id: INSERT_UUID_1 }], error: null }),
      },
      { label: 'class instance envelope', makeValue: () => new CustomEnvelope() },
      { label: 'own __proto__ envelope', makeValue: () => ownProtoEnvelope },
      { label: 'empty {}', makeValue: () => ({}) },
      { label: '{ status: 201 } missing error & data', makeValue: () => ({ status: 201 }) },
      { label: '{ error: undefined }', makeValue: () => ({ error: undefined }) },
      { label: '{ error: null } missing data', makeValue: () => ({ error: null }) },
      {
        label: '{ data: undefined, error: null }',
        makeValue: () => ({ data: undefined, error: null }),
      },
      {
        label: '{ data: null, error: null, status: 201 }',
        makeValue: () => ({ data: null, error: null, status: 201 }),
      },
      { label: 'falsy error ""', makeValue: () => ({ data: [{ id: INSERT_UUID_1 }], error: '' }) },
      { label: 'falsy error 0', makeValue: () => ({ data: [{ id: INSERT_UUID_1 }], error: 0 }) },
      { label: 'falsy error -0', makeValue: () => ({ data: [{ id: INSERT_UUID_1 }], error: -0 }) },
      {
        label: 'falsy error false',
        makeValue: () => ({ data: [{ id: INSERT_UUID_1 }], error: false }),
      },
      {
        label: 'falsy error NaN',
        makeValue: () => ({ data: [{ id: INSERT_UUID_1 }], error: Number.NaN }),
      },
      { label: 'falsy error 0n', makeValue: () => ({ data: [{ id: INSERT_UUID_1 }], error: 0n }) },
      {
        label: 'throwing error getter',
        makeValue: () =>
          withThrowingGetter({ data: [{ id: INSERT_UUID_1 }] } as Record<string, unknown>, 'error'),
      },
      {
        label: 'throwing data getter',
        makeValue: () => withThrowingGetter({ error: null } as Record<string, unknown>, 'data'),
      },
      {
        label: 'throwing status getter',
        makeValue: () =>
          withThrowingGetter(
            { data: [{ id: INSERT_UUID_1 }], error: null } as Record<string, unknown>,
            'status'
          ),
      },
      {
        label: 'throwing error.message getter',
        makeValue: () => ({
          data: [{ id: INSERT_UUID_1 }],
          error: withThrowingGetter({} as Record<string, unknown>, 'message'),
        }),
        expectedPattern: /product_points AI insert for .*: unknown error/,
      },
      {
        label: 'HTTP 200 with empty array [] (404-array rewrite)',
        makeValue: () => ({ data: [], error: null, status: 200 }),
      },
      {
        label: 'too many rows returned',
        makeValue: () => ({
          data: [{ id: INSERT_UUID_1 }, { id: INSERT_UUID_2 }],
          error: null,
          status: 201,
        }),
      },
      {
        label: 'valid row plus corrupt extra row (length mismatch)',
        makeValue: () => ({
          data: [{ id: INSERT_UUID_1 }, { id: 'not-a-uuid' }],
          error: null,
          status: 201,
        }),
      },
      {
        label: 'non-array data string',
        makeValue: () => ({ data: 'ok', error: null, status: 201 }),
      },
      {
        label: 'non-array data object',
        makeValue: () => ({ data: { id: INSERT_UUID_1 }, error: null, status: 201 }),
      },
      {
        label: 'sparse data array',
        makeValue: () => ({ data: new Array(1), error: null, status: 201 }),
      },
      {
        label: 'data array with throwing length getter',
        makeValue: () => ({ data: throwingLengthArray, error: null, status: 201 }),
      },
      {
        label: 'data array with throwing index getter',
        makeValue: () => ({ data: throwingIndexArray, error: null, status: 201 }),
      },
      {
        label: 'non-plain row null',
        makeValue: () => ({ data: [null], error: null, status: 201 }),
      },
      {
        label: 'non-plain row Date',
        makeValue: () => ({ data: [new Date()], error: null, status: 201 }),
      },
      {
        label: 'non-plain row class instance',
        makeValue: () => ({ data: [new CustomRow()], error: null, status: 201 }),
      },
      {
        label: 'row with own __proto__',
        makeValue: () => ({ data: [ownProtoRow], error: null, status: 201 }),
      },
      {
        label: 'row missing id',
        makeValue: () => ({ data: [{}], error: null, status: 201 }),
      },
      {
        label: 'row with throwing id getter',
        makeValue: () => ({
          data: [withThrowingGetter({} as Record<string, unknown>, 'id')],
          error: null,
          status: 201,
        }),
      },
      {
        label: 'row with invalid UUID',
        makeValue: () => ({ data: [{ id: 'not-a-uuid' }], error: null, status: 201 }),
      },
      {
        label: 'row with revoked Proxy',
        makeValue: () => ({ data: [makeRevoked()], error: null, status: 201 }),
      },
      { label: 'revoked Proxy (sync)', makeValue: makeRevoked, rawWriteReturn: true },
      {
        label: 'revoked Proxy (post-settle Promise)',
        makeValue: () => {
          const { proxy, revoke } = Proxy.revocable(
            { data: [{ id: INSERT_UUID_1 }], error: null },
            {}
          );
          const p = Promise.resolve(proxy);
          revoke();
          return p;
        },
        rawWriteReturn: true,
      },
      {
        label: 'throwing getPrototypeOf Proxy (sync)',
        makeValue: () =>
          new Proxy(
            { data: [{ id: INSERT_UUID_1 }], error: null },
            {
              getPrototypeOf() {
                throw new Error('getPrototypeOf boom');
              },
            }
          ),
        rawWriteReturn: true,
      },
      {
        label: 'throwing ownKeys Proxy (sync)',
        makeValue: () =>
          new Proxy(
            { data: [{ id: INSERT_UUID_1 }], error: null },
            {
              ownKeys() {
                throw new Error('ownKeys boom');
              },
            }
          ),
        rawWriteReturn: true,
      },
      {
        label: 'throwing getOwnPropertyDescriptor Proxy (sync)',
        makeValue: () =>
          new Proxy(
            { data: [{ id: INSERT_UUID_1 }], error: null },
            {
              getOwnPropertyDescriptor() {
                throw new Error('getOwnPropertyDescriptor boom');
              },
            }
          ),
        rawWriteReturn: true,
      },
    ];

    for (const c of cases) {
      const { client, ops } = makeMockClient(
        op => (op.op === 'insert' ? c.makeValue() : { data: null, error: null, status: 204 }),
        { rawWriteReturn: c.rawWriteReturn }
      );
      await assert.rejects(
        () =>
          runProductPointsAiJob(client, {
            apply: true,
            now: NOW,
            aiClient: makeFakeAi(),
          }),
        c.expectedPattern ?? /product_points AI insert for /,
        `expected insert case "${c.label}" to reject`
      );
      assert.equal(
        ops.filter(o => o.op === 'delete').length,
        0,
        `insert failure "${c.label}" must NEVER proceed to delete`
      );
    }
  });

  it('rejects duplicate UUIDs (exact and case-insensitive) on multi-row insert before calling delete', async () => {
    for (const duplicateRows of [
      [{ id: INSERT_UUID_1 }, { id: INSERT_UUID_1 }],
      [{ id: INSERT_UUID_1 }, { id: INSERT_UUID_1.toUpperCase() }],
    ]) {
      const { client, ops } = makeMockClient(
        op =>
          op.op === 'insert'
            ? { data: duplicateRows, error: null, status: 201 }
            : { data: null, error: null, status: 204 },
        { twoClusters: true }
      );
      await assert.rejects(
        () =>
          runProductPointsAiJob(client, {
            apply: true,
            now: NOW,
            aiClient: makeFakeAi(false, true),
          }),
        /product_points AI insert for .*: PostgREST insert returned duplicate UUID/
      );
      assert.equal(ops.filter(o => o.op === 'delete').length, 0);
    }
  });

  it('fails closed on stale AI delete AND replacement AI delete for disallowed statuses (including 201-203, 205), malformed envelopes, bad 200/204 data, and stops before chunk 2 or next master', async () => {
    const ownProtoRow = { id: 'ai-old-1' };
    Object.defineProperty(ownProtoRow, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const deleteCases: Array<{
      label: string;
      makeValue: () => unknown;
      rawWriteReturn?: boolean;
    }> = [
      { label: 'HTTP 0', makeValue: () => ({ data: null, error: null, status: 0 }) },
      { label: 'HTTP -0', makeValue: () => ({ data: null, error: null, status: -0 }) },
      { label: 'HTTP 100', makeValue: () => ({ data: null, error: null, status: 100 }) },
      { label: 'HTTP 201', makeValue: () => ({ data: null, error: null, status: 201 }) },
      { label: 'HTTP 202', makeValue: () => ({ data: null, error: null, status: 202 }) },
      { label: 'HTTP 203', makeValue: () => ({ data: null, error: null, status: 203 }) },
      { label: 'HTTP 205', makeValue: () => ({ data: null, error: null, status: 205 }) },
      { label: 'HTTP 206', makeValue: () => ({ data: null, error: null, status: 206 }) },
      { label: 'HTTP 302', makeValue: () => ({ data: null, error: null, status: 302 }) },
      { label: 'HTTP 401', makeValue: () => ({ data: null, error: null, status: 401 }) },
      { label: 'HTTP 403', makeValue: () => ({ data: null, error: null, status: 403 }) },
      { label: 'HTTP 404', makeValue: () => ({ data: null, error: null, status: 404 }) },
      { label: 'HTTP 429', makeValue: () => ({ data: null, error: null, status: 429 }) },
      { label: 'HTTP 500', makeValue: () => ({ data: null, error: null, status: 500 }) },
      { label: 'HTTP 503', makeValue: () => ({ data: null, error: null, status: 503 }) },
      { label: 'status float', makeValue: () => ({ data: null, error: null, status: 204.5 }) },
      { label: 'status string', makeValue: () => ({ data: null, error: null, status: '204' }) },
      { label: 'status null', makeValue: () => ({ data: null, error: null, status: null }) },
      {
        label: 'HTTP 204 with unexpected array payload',
        makeValue: () => ({ data: [], error: null, status: 204 }),
      },
      {
        label: 'HTTP 204 with unexpected row payload',
        makeValue: () => ({ data: [{ id: 'old-1' }], error: null, status: 204 }),
      },
      {
        label: 'HTTP 200 with non-array data string',
        makeValue: () => ({ data: 'deleted', error: null, status: 200 }),
      },
      {
        label: 'HTTP 200 with non-array data object',
        makeValue: () => ({ data: { id: 'old-1' }, error: null, status: 200 }),
      },
      {
        label: 'HTTP 200 with sparse data array',
        makeValue: () => ({ data: new Array(1), error: null, status: 200 }),
      },
      {
        label: 'HTTP 200 with non-plain row Date',
        makeValue: () => ({ data: [new Date()], error: null, status: 200 }),
      },
      {
        label: 'HTTP 200 with non-plain row null',
        makeValue: () => ({ data: [null], error: null, status: 200 }),
      },
      {
        label: 'HTTP 200 with own __proto__ row',
        makeValue: () => ({ data: [ownProtoRow], error: null, status: 200 }),
      },
      {
        label: 'HTTP 200 with more deleted rows than chunk size',
        makeValue: () => ({
          data: Array.from({ length: 151 }, (_, i) => ({ id: `extra-${i}` })),
          error: null,
          status: 200,
        }),
      },
      { label: 'empty {}', makeValue: () => ({}) },
      { label: 'null', makeValue: () => null },
      { label: 'array', makeValue: () => [] },
      { label: 'Date instance', makeValue: () => new Date() },
      { label: 'Map instance', makeValue: () => new Map() },
      { label: 'Set instance', makeValue: () => new Set() },
      { label: 'class instance', makeValue: () => new CustomEnvelope() },
      { label: 'falsy error ""', makeValue: () => ({ data: null, error: '' }) },
      { label: 'falsy error 0', makeValue: () => ({ data: null, error: 0 }) },
      { label: 'falsy error false', makeValue: () => ({ data: null, error: false }) },
      { label: 'falsy error NaN', makeValue: () => ({ data: null, error: Number.NaN }) },
      {
        label: 'throwing status getter',
        makeValue: () =>
          withThrowingGetter({ data: null, error: null } as Record<string, unknown>, 'status'),
      },
      {
        label: 'throwing error getter',
        makeValue: () => withThrowingGetter({ data: null } as Record<string, unknown>, 'error'),
      },
      {
        label: 'throwing data getter',
        makeValue: () => withThrowingGetter({ error: null } as Record<string, unknown>, 'data'),
      },
      {
        label: 'revoked Proxy (sync)',
        makeValue: () => {
          const { proxy, revoke } = Proxy.revocable({ data: null, error: null }, {});
          revoke();
          return proxy;
        },
        rawWriteReturn: true,
      },
    ];

    // 1) Stale AI delete (200 stale rows => 2 chunks; failing chunk 1 aborts before chunk 2 and due masters)
    for (const c of deleteCases) {
      const { client, ops } = makeMockClient(
        op => {
          if (op.op === 'delete') return c.makeValue();
          return { data: [{ id: INSERT_UUID_1 }], error: null, status: 201 };
        },
        {
          includeStale: true,
          staleRowCount: 200,
          includeDue: true,
          rawWriteReturn: c.rawWriteReturn,
        }
      );
      await assert.rejects(
        () =>
          runProductPointsAiJob(client, {
            apply: true,
            now: NOW,
            aiClient: makeFakeAi(),
          }),
        /product_points stale delete for /,
        `expected stale delete case "${c.label}" to reject`
      );
      assert.equal(
        ops.filter(o => o.op === 'delete').length,
        1,
        `stale delete failure "${c.label}" must abort before chunk 2`
      );
      assert.equal(
        ops.filter(o => o.op === 'insert').length,
        0,
        `stale delete failure "${c.label}" must abort before due master insert`
      );
    }

    // 2) Replacement AI delete (200 old AI rows on MASTER_ONE => 2 chunks, plus MASTER_TWO)
    for (const c of deleteCases) {
      const { client, ops } = makeMockClient(
        op => {
          if (op.op === 'delete') return c.makeValue();
          return { data: [{ id: INSERT_UUID_1 }], error: null, status: 201 };
        },
        {
          includeStale: false,
          includeDue: true,
          twoDueMasters: true,
          oldDueAiCount: 200,
          rawWriteReturn: c.rawWriteReturn,
        }
      );
      await assert.rejects(
        () =>
          runProductPointsAiJob(client, {
            apply: true,
            now: NOW,
            aiClient: makeFakeAi(true),
          }),
        /product_points AI delete for /,
        `expected replacement delete case "${c.label}" to reject`
      );
      assert.equal(
        ops.filter(o => o.op === 'delete').length,
        1,
        `replacement delete failure "${c.label}" must abort before chunk 2`
      );
      assert.equal(
        ops.filter(o => o.op === 'insert').length,
        1,
        `replacement delete failure "${c.label}" must abort before MASTER_TWO`
      );
    }
  });

  it('rejects empty {} and inherited row id even when Object.prototype is polluted', async () => {
    await withPollutedObjectPrototype(
      {
        error: null,
        data: [{ id: INSERT_UUID_1 }],
        status: 201,
        id: INSERT_UUID_1,
      },
      async () => {
        const emptyEnvelopeCase = makeMockClient(op => (op.op === 'insert' ? {} : { error: null }));
        await assert.rejects(
          () =>
            runProductPointsAiJob(emptyEnvelopeCase.client, {
              apply: true,
              now: NOW,
              aiClient: makeFakeAi(),
            }),
          /product_points AI insert for .*: PostgREST returned an empty response envelope/
        );
        assert.equal(emptyEnvelopeCase.ops.filter(o => o.op === 'delete').length, 0);

        const inheritedIdCase = makeMockClient(op =>
          op.op === 'insert' ? { data: [{}], error: null, status: 201 } : { error: null }
        );
        await assert.rejects(
          () =>
            runProductPointsAiJob(inheritedIdCase.client, {
              apply: true,
              now: NOW,
              aiClient: makeFakeAi(),
            }),
          /product_points AI insert for .*: PostgREST insert returned missing id at index 0/
        );
        assert.equal(inheritedIdCase.ops.filter(o => o.op === 'delete').length, 0);
      }
    );
  });

  it('supports accessor-only then getters in awaitResolvedResult and fails closed on throwing/non-function/setter-only then traps', async () => {
    // 1) Own accessor-only `get then()` returning a function works on insert and delete
    const ownAccessorClient = makeMockClient(
      op => {
        const resolved =
          op.op === 'insert'
            ? { data: [{ id: INSERT_UUID_1 }], error: null, status: 201 }
            : { data: null, error: null, status: 204 };
        const thenable: Record<string, unknown> = {};
        Object.defineProperty(thenable, 'then', {
          enumerable: true,
          configurable: true,
          get() {
            return (onFulfilled: (v: unknown) => void) => {
              onFulfilled(resolved);
            };
          },
        });
        return thenable;
      },
      { rawWriteReturn: true }
    );
    const ownRes = await runProductPointsAiJob(ownAccessorClient.client, {
      apply: true,
      now: NOW,
      aiClient: makeFakeAi(),
    });
    assert.equal(ownRes.inserted, 1);
    assert.equal(ownRes.deleted, 1);

    // 2) Prototype accessor-only `get then()` works on insert and delete
    const protoAccessorClient = makeMockClient(
      op =>
        new PrototypeAccessorThenable(
          op.op === 'insert'
            ? { data: [{ id: INSERT_UUID_1 }], error: null, status: 201 }
            : { data: null, error: null, status: 204 }
        ),
      { rawWriteReturn: true }
    );
    const protoRes = await runProductPointsAiJob(protoAccessorClient.client, {
      apply: true,
      now: NOW,
      aiClient: makeFakeAi(),
    });
    assert.equal(protoRes.inserted, 1);
    assert.equal(protoRes.deleted, 1);

    // 3) Hostile accessor `then` traps fail closed before calling delete
    const hostileThenables: Array<{ label: string; make: () => unknown; pattern: RegExp }> = [
      {
        label: 'throwing accessor then getter',
        make: () =>
          withThrowingGetter(
            { data: [{ id: INSERT_UUID_1 }], error: null } as Record<string, unknown>,
            'then'
          ),
        pattern:
          /product_points AI insert for .*: PostgREST returned a malformed response envelope/,
      },
      {
        label: 'accessor then getter returning non-function',
        make: () => {
          const obj: Record<string, unknown> = { data: [{ id: INSERT_UUID_1 }], error: null };
          Object.defineProperty(obj, 'then', {
            enumerable: true,
            configurable: true,
            get: () => 42,
          });
          return obj;
        },
        pattern:
          /product_points AI insert for .*: PostgREST returned a malformed response envelope/,
      },
      {
        label: 'setter-only then accessor',
        make: () => {
          const obj: Record<string, unknown> = { data: [{ id: INSERT_UUID_1 }], error: null };
          Object.defineProperty(obj, 'then', {
            enumerable: true,
            configurable: true,
            set: () => undefined,
          });
          return obj;
        },
        pattern:
          /product_points AI insert for .*: PostgREST returned a malformed response envelope/,
      },
      {
        label: 'throwing then() method',
        make: () => ({
          then() {
            throw new Error('then method exploded');
          },
        }),
        pattern: /then method exploded/,
      },
    ];

    for (const h of hostileThenables) {
      const { client, ops } = makeMockClient(
        op => (op.op === 'insert' ? h.make() : { data: null, error: null, status: 204 }),
        { rawWriteReturn: true }
      );
      await assert.rejects(
        () =>
          runProductPointsAiJob(client, {
            apply: true,
            now: NOW,
            aiClient: makeFakeAi(),
          }),
        h.pattern,
        `expected hostile thenable "${h.label}" to reject`
      );
      assert.equal(ops.filter(o => o.op === 'delete').length, 0);
    }
  });

  it('fails closed with real @supabase/supabase-js client on POST 404-empty (204 rewrite), 404-[], 404-text, 503, 429, 205 without calling DELETE, and on DELETE outages', async () => {
    const tables = makeFixtureTables({ includeStale: false, includeDue: true });

    const postFailResponses: Array<{ label: string; makeResponse: () => Response }> = [
      { label: '503 empty', makeResponse: () => new Response(null, { status: 503 }) },
      { label: '429 empty', makeResponse: () => new Response(null, { status: 429 }) },
      { label: '205 empty', makeResponse: () => new Response(null, { status: 205 }) },
      {
        label: '404 empty (postgrest-js rewrite to 204)',
        makeResponse: () => new Response(null, { status: 404 }),
      },
      {
        label: '404 JSON array [] (postgrest-js rewrite to 200/[])',
        makeResponse: () =>
          new Response('[]', {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: '404 JSON error object',
        makeResponse: () =>
          new Response(JSON.stringify({ message: 'Not Found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: '404 text body',
        makeResponse: () => new Response('Not Found', { status: 404 }),
      },
    ];

    for (const { label, makeResponse } of postFailResponses) {
      const seenWriteMethods: string[] = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            const tableName = parsedUrl.pathname.split('/').pop() ?? '';
            const method = (init?.method ?? 'GET').toUpperCase();
            if (method === 'POST' || method === 'DELETE') {
              seenWriteMethods.push(method);
              return makeResponse();
            }
            const idParams = parsedUrl.searchParams.getAll('id');
            if (idParams.some(v => v.startsWith('gt.'))) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            const data = tables[tableName] ?? [];
            return new Response(JSON.stringify(data), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      await assert.rejects(
        () =>
          runProductPointsAiJob(realClient as unknown as RateSupabaseClient, {
            apply: true,
            now: NOW,
            aiClient: makeFakeAi(),
          }),
        /product_points AI insert for /,
        `expected real supabase client POST ${label} to fail closed`
      );
      assert.deepEqual(
        seenWriteMethods,
        ['POST'],
        `real supabase client POST ${label} must NEVER call DELETE`
      );
    }

    // Real client DELETE receiving outage/disallowed statuses fails closed
    for (const { label, makeResponse } of [
      { label: '503 empty', makeResponse: () => new Response(null, { status: 503 }) },
      { label: '429 empty', makeResponse: () => new Response(null, { status: 429 }) },
      { label: '205 empty', makeResponse: () => new Response(null, { status: 205 }) },
      { label: '201 empty', makeResponse: () => new Response(null, { status: 201 }) },
      {
        label: '404 JSON error',
        makeResponse: () =>
          new Response(JSON.stringify({ message: 'Not Found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      },
    ]) {
      const seenWriteMethods: string[] = [];
      const realDeleteFailClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            const tableName = parsedUrl.pathname.split('/').pop() ?? '';
            const method = (init?.method ?? 'GET').toUpperCase();
            if (method === 'POST') {
              seenWriteMethods.push(method);
              return new Response(JSON.stringify([{ id: INSERT_UUID_1 }]), {
                status: 201,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (method === 'DELETE') {
              seenWriteMethods.push(method);
              return makeResponse();
            }
            const idParams = parsedUrl.searchParams.getAll('id');
            if (idParams.some(v => v.startsWith('gt.'))) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            const data = tables[tableName] ?? [];
            return new Response(JSON.stringify(data), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      await assert.rejects(
        () =>
          runProductPointsAiJob(realDeleteFailClient as unknown as RateSupabaseClient, {
            apply: true,
            now: NOW,
            aiClient: makeFakeAi(),
          }),
        /product_points AI delete for /,
        `expected real supabase client DELETE ${label} to fail closed`
      );
      assert.deepEqual(seenWriteMethods, ['POST', 'DELETE']);
    }

    // Real client happy path: POST 201 [{ id }] + DELETE 204
    const happyMethods: string[] = [];
    const realHappyClient = createClient('https://example.supabase.co', 'anon-test-key', {
      auth: { autoRefreshToken: false, persistSession: false },
      global: {
        fetch: async (input, init) => {
          const reqUrl = typeof input === 'string' ? input : (input as Request).url;
          const parsedUrl = new URL(reqUrl);
          const tableName = parsedUrl.pathname.split('/').pop() ?? '';
          const method = (init?.method ?? 'GET').toUpperCase();
          if (method === 'POST') {
            happyMethods.push(method);
            return new Response(JSON.stringify([{ id: INSERT_UUID_1 }]), {
              status: 201,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (method === 'DELETE') {
            happyMethods.push(method);
            return new Response(null, { status: 204 });
          }
          const idParams = parsedUrl.searchParams.getAll('id');
          if (idParams.some(v => v.startsWith('gt.'))) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          let data = tables[tableName] ?? [];
          if (tableName === 'product_points' && parsedUrl.searchParams.get('method') === 'eq.ai') {
            data = data.filter(r => r.method === 'ai');
          }
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    }).schema('rate');

    const happyRes = await runProductPointsAiJob(realHappyClient as unknown as RateSupabaseClient, {
      apply: true,
      now: NOW,
      aiClient: makeFakeAi(),
    });
    assert.equal(happyRes.inserted, 1);
    assert.equal(happyRes.deleted, 1);
    assert.deepEqual(happyMethods, ['POST', 'DELETE']);
  });
});

describe('product-points-ai Wave 149 selectIn deterministic sorting & non-array rejection (#5390)', () => {
  it('sorts and deduplicates IDs deterministically before chunking selectIn calls (> 150 IDs)', async () => {
    // 180 due masters in reverse/interleaved order so selectIn splits into 150 + 30 chunks
    const masterIds = Array.from(
      { length: 180 },
      (_, i) => `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    const reversedMasterIds = [...masterIds].reverse();

    const storedPoints: StoredProductPointRow[] = reversedMasterIds.flatMap((mId, idx) => [
      {
        id: `code-${String(idx).padStart(4, '0')}-a`,
        master_id: mId,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'pin trau',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-20T00:00:00.000Z',
        last_seen: '2026-12-21T00:00:00.000Z',
        method: 'code',
        updated_at: '2026-12-25T12:00:00.000Z',
      },
      // Duplicate master reference to verify deduplication in selectIn
      {
        id: `code-${String(idx).padStart(4, '0')}-b`,
        master_id: mId,
        criterion_key: 'camera',
        kind: 'pro',
        label: 'camera dep',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-20T00:00:00.000Z',
        last_seen: '2026-12-21T00:00:00.000Z',
        method: 'code',
        updated_at: '2026-12-25T12:00:00.000Z',
      },
    ]);

    const masterInChunks: string[][] = [];
    const client = {
      from(table: string) {
        let rows: Array<Record<string, unknown>> =
          table === 'product_points'
            ? (storedPoints as unknown as Array<Record<string, unknown>>)
            : [];
        let seenGt = false;
        const builder = {
          select: () => builder,
          eq: (col: string, val: unknown) => {
            rows = rows.filter(r => r[col] === val);
            return builder;
          },
          in: (col: string, vals: string[]) => {
            if (table === 'master_products' && col === 'id' && !seenGt) {
              masterInChunks.push([...vals]);
            }
            const set = new Set(vals);
            rows = rows.filter(r => set.has(String(r[col] ?? '')));
            return builder;
          },
          gt: (col: string, val: string) => {
            seenGt = true;
            rows = rows.filter(r => String(r[col] ?? '') > val);
            return builder;
          },
          order: (col: string) => {
            rows = [...rows].sort((a, b) => (String(a[col] ?? '') < String(b[col] ?? '') ? -1 : 1));
            return builder;
          },
          limit: (n: number) =>
            Promise.resolve({ data: rows.slice(0, Math.min(n, 1000)), error: null, status: 200 }),
        };
        return builder;
      },
    } as unknown as RateSupabaseClient;

    const res = await runProductPointsAiJob(client, { apply: false, now: NOW });
    assert.equal(res.dueMasters, 180);
    assert.equal(masterInChunks.length, 2, '180 IDs must split into 2 chunks (150 + 30)');
    assert.equal(masterInChunks[0]!.length, 150);
    assert.equal(masterInChunks[1]!.length, 30);
    const expectedSorted = [...masterIds].sort();
    assert.deepEqual(masterInChunks[0], expectedSorted.slice(0, 150));
    assert.deepEqual(masterInChunks[1], expectedSorted.slice(150));
  });

  it('rejects non-array PostgREST responses during selectIn reads', async () => {
    for (const badData of [null, 'not-an-array', 123, {}]) {
      const tables = makeFixtureTables();
      const client = {
        from(table: string) {
          let rows = [...(tables[table] ?? [])];
          const builder = {
            select: () => builder,
            eq: (col: string, val: unknown) => {
              rows = rows.filter(r => r[col] === val);
              return builder;
            },
            in: (col: string, vals: unknown[]) => {
              const set = new Set(vals);
              rows = rows.filter(r => set.has(r[col]));
              return builder;
            },
            gt: (col: string, val: string) => {
              rows = rows.filter(r => String(r[col] ?? '') > val);
              return builder;
            },
            order: (col: string) => {
              rows = [...rows].sort((a, b) =>
                String(a[col] ?? '') < String(b[col] ?? '') ? -1 : 1
              );
              return builder;
            },
            limit: (n: number) => {
              if (table === 'master_products') {
                return Promise.resolve({ data: badData, error: null, status: 200 });
              }
              return Promise.resolve({
                data: rows.slice(0, Math.min(n, 1000)),
                error: null,
                status: 200,
              });
            },
          };
          return builder;
        },
      } as unknown as RateSupabaseClient;

      await assert.rejects(
        () => runProductPointsAiJob(client, { apply: false, now: NOW }),
        /master_products: PostgREST returned non-array data/,
        `expected non-array data ${String(badData)} to reject`
      );
    }
  });
});

describe('product-points-ai Wave 149 CLI auth envelope validation (#5390)', () => {
  it('accepts valid plain and null-prototype rate_worker auth envelopes', () => {
    const valid = validateWorkerAuthResponse({
      data: {
        session: { access_token: 'tok-123' },
        user: { id: 'u-1', role: 'rate_worker' },
      },
      error: null,
    });
    assert.equal(valid.role, 'rate_worker');
    assert.equal(valid.session.access_token, 'tok-123');
    assert.equal(valid.user.id, 'u-1');

    const withStatus200 = validateWorkerAuthResponse({
      data: nullProto({
        session: nullProto({ access_token: 'tok-456' }),
        user: nullProto({ id: 'u-2', role: ' rate_worker ' }),
      }),
      error: null,
      status: 200,
    });
    assert.equal(withStatus200.role, 'rate_worker');

    const withStatus201 = validateWorkerAuthResponse({
      data: {
        session: { access_token: 'tok-789' },
        user: { id: 'u-3', role: 'rate_worker' },
      },
      error: null,
      status: 201,
    });
    assert.equal(withStatus201.role, 'rate_worker');
  });

  it('rejects malformed auth envelopes, non-plain objects, revoked Proxies, throwing getters, falsy errors, bad statuses, and non-worker roles', async () => {
    const makeRevoked = () => {
      const { proxy, revoke } = Proxy.revocable(
        {
          data: { session: { access_token: 'tok' }, user: { role: 'rate_worker' } },
          error: null,
        },
        {}
      );
      revoke();
      return proxy;
    };

    const ownProtoAuth = {
      data: { session: { access_token: 'tok' }, user: { role: 'rate_worker' } },
      error: null,
    };
    Object.defineProperty(ownProtoAuth, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const invalidCases: Array<{ label: string; value: unknown }> = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'string', value: 'ok' },
      { label: 'number', value: 200 },
      { label: 'array', value: [] },
      { label: 'Date', value: new Date() },
      { label: 'Map', value: new Map() },
      { label: 'Set', value: new Set() },
      { label: 'class instance', value: new CustomEnvelope() },
      { label: 'revoked Proxy envelope', value: makeRevoked() },
      { label: 'own __proto__ envelope', value: ownProtoAuth },
      { label: 'empty {}', value: {} },
      {
        label: 'auth Error object',
        value: {
          data: { session: null, user: null },
          error: new Error('Invalid login credentials'),
        },
      },
      {
        label: 'falsy error ""',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: '' },
      },
      {
        label: 'falsy error 0',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: 0 },
      },
      {
        label: 'falsy error -0',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: -0 },
      },
      {
        label: 'falsy error false',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: false },
      },
      {
        label: 'falsy error NaN',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: Number.NaN },
      },
      {
        label: 'falsy error 0n',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: 0n },
      },
      {
        label: 'status 202',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: null, status: 202 },
      },
      {
        label: 'status 203',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: null, status: 203 },
      },
      {
        label: 'status 204',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: null, status: 204 },
      },
      {
        label: 'status 205',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: null, status: 205 },
      },
      {
        label: 'status 401',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: null, status: 401 },
      },
      {
        label: 'status 503',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: null, status: 503 },
      },
      {
        label: 'status string',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: null, status: '200' },
      },
      { label: 'missing data', value: { error: null } },
      { label: 'null data', value: { data: null, error: null } },
      { label: 'array data', value: { data: [], error: null } },
      { label: 'revoked Proxy data', value: { data: makeRevoked(), error: null } },
      { label: 'missing session', value: { data: { user: { role: 'rate_worker' } }, error: null } },
      {
        label: 'null session',
        value: { data: { session: null, user: { role: 'rate_worker' } }, error: null },
      },
      {
        label: 'array session',
        value: { data: { session: [], user: { role: 'rate_worker' } }, error: null },
      },
      {
        label: 'Date session',
        value: { data: { session: new Date(), user: { role: 'rate_worker' } }, error: null },
      },
      { label: 'missing user', value: { data: { session: {} }, error: null } },
      { label: 'null user', value: { data: { session: {}, user: null }, error: null } },
      { label: 'array user', value: { data: { session: {}, user: [] }, error: null } },
      { label: 'missing role', value: { data: { session: {}, user: {} }, error: null } },
      {
        label: 'non-string role',
        value: { data: { session: {}, user: { role: 123 } }, error: null },
      },
      {
        label: 'wrong role authenticated',
        value: { data: { session: {}, user: { role: 'authenticated' } }, error: null },
      },
      {
        label: 'role with newline control char',
        value: { data: { session: {}, user: { role: 'rate_worker\n' } }, error: null },
      },
      {
        label: 'role with null byte',
        value: { data: { session: {}, user: { role: 'rate_worker\u0000' } }, error: null },
      },
      {
        label: 'throwing error getter',
        value: withThrowingGetter(
          { data: { session: {}, user: { role: 'rate_worker' } } } as Record<string, unknown>,
          'error'
        ),
      },
      {
        label: 'throwing status getter',
        value: withThrowingGetter(
          { data: { session: {}, user: { role: 'rate_worker' } }, error: null } as Record<
            string,
            unknown
          >,
          'status'
        ),
      },
      {
        label: 'throwing data getter',
        value: withThrowingGetter({ error: null } as Record<string, unknown>, 'data'),
      },
      {
        label: 'throwing session getter',
        value: {
          data: withThrowingGetter(
            { user: { role: 'rate_worker' } } as Record<string, unknown>,
            'session'
          ),
          error: null,
        },
      },
      {
        label: 'throwing user getter',
        value: {
          data: withThrowingGetter({ session: {} } as Record<string, unknown>, 'user'),
          error: null,
        },
      },
      {
        label: 'throwing role getter',
        value: {
          data: {
            session: {},
            user: withThrowingGetter({} as Record<string, unknown>, 'role'),
          },
          error: null,
        },
      },
    ];

    for (const { label, value } of invalidCases) {
      assert.throws(
        () => validateWorkerAuthResponse(value),
        /Sign-in as the rate_worker user failed|not rate_worker/,
        `expected auth case "${label}" to throw`
      );
    }

    await withPollutedObjectPrototype(
      {
        data: { session: { access_token: 'forged' }, user: { role: 'rate_worker' } },
        session: { access_token: 'forged' },
        user: { role: 'rate_worker' },
        role: 'rate_worker',
      },
      () => {
        assert.throws(() => validateWorkerAuthResponse({ error: null }), /missing auth data/);
        assert.throws(() => validateWorkerAuthResponse({ data: {}, error: null }), /no session/);
        assert.throws(
          () => validateWorkerAuthResponse({ data: { session: {} }, error: null }),
          /missing or malformed auth user/
        );
        assert.throws(
          () => validateWorkerAuthResponse({ data: { session: {}, user: {} }, error: null }),
          /not rate_worker/
        );
      }
    );
  });
});
