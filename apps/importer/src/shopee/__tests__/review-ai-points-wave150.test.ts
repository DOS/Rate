/**
 * DOS/Rate#5403 (Wave 150): validate PostgREST write/RPC envelopes, query-await
 * safety, deterministic previousShare tie-breaking, and CLI auth envelopes in
 * `review-ai-points.ts`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { reviewTextHash, REVIEW_AI_PROMPT_VERSION } from '../review-ai-prompt.js';
import {
  BatchGoneError,
  runReviewAiPointsJob,
  storeAiRows,
  validateWorkerAuthResponse,
  type AiBatchRow,
  type AiReviewRow,
  type AiStoreRow,
  type BatchResult,
  type ReviewAiClient,
} from '../jobs/review-ai-points.js';
import type { RateSupabaseClient } from '../types.js';

const NOW = new Date('2026-12-26T12:00:00.000Z');
const CAT_PHONES = 'c0000000-0000-4000-8000-000000000001';
const MASTER_ONE = 'a0000000-0000-4000-8000-000000000001';
const reviewId = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LONG_TEXT =
  'Pin xai ca ngay van con 30%, ra nang hoi kho nhin. Camera chup dem on, shop giao nhanh.';

interface RecordedOp {
  readonly op: 'select' | 'insert' | 'update' | 'rpc';
  readonly table: string;
  readonly payload?: unknown;
  readonly filters?: ReadonlyArray<readonly [string, string, unknown]>;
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
  data: unknown = { stored: 1 };
  status = 200;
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

function makeReview(n: number): AiReviewRow {
  return {
    id: reviewId(n),
    product_id: 'l-1',
    origin: 'crawl',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    comment: LONG_TEXT,
    review_flags: { include_in_rating: true, verdict: 'authentic', flag_category: null },
  };
}

function makeStoreRow(n = 1): AiStoreRow {
  return {
    id: reviewId(n),
    text_hash: reviewTextHash(LONG_TEXT),
    prompt_version: REVIEW_AI_PROMPT_VERSION,
    criteria_version: 7,
    category: 'smartphones',
    model: 'dos',
    batch_id: 'batch_wave150',
    failed: false,
    rejected: 0,
    points: [],
  };
}

function makeFixtureTables(
  opts: {
    reviewCount?: number;
    batches?: AiBatchRow[];
    extractions?: Array<Record<string, unknown>>;
  } = {}
): Record<string, Array<Record<string, unknown>>> {
  const reviewCount = opts.reviewCount ?? 1;
  const reviews = Array.from({ length: reviewCount }, (_, i) => ({
    ...makeReview(i + 1),
  })) as unknown as Array<Record<string, unknown>>;

  return {
    reviews,
    review_points: [],
    review_ai_extractions: [...(opts.extractions ?? [])],
    review_ai_batches: [...((opts.batches ?? []) as unknown as Array<Record<string, unknown>>)],
    products: [{ id: 'l-1', cluster_id: MASTER_ONE, origin: 'crawl' }],
    master_products: [{ id: MASTER_ONE, category_id: CAT_PHONES }],
    categories: [{ id: CAT_PHONES, slug: 'smartphones' }],
  };
}

function makeSuccessAi(
  opts: {
    batchId?: string;
    reviewCount?: number;
    withPoints?: boolean;
    throwGoneOnResults?: boolean;
  } = {}
): {
  ai: ReviewAiClient;
  calls: string[];
  canceledIds: string[];
} {
  const batchId = opts.batchId ?? 'batch_wave150';
  const reviewCount = opts.reviewCount ?? 1;
  const withPoints = opts.withPoints ?? true;
  const calls: string[] = [];
  const canceledIds: string[] = [];

  const points = withPoints
    ? [
        {
          kind: 'pro',
          criterion_key: 'battery',
          body: 'Pin dung het ngay',
          evidence: 'Pin xai ca ngay van con',
        },
      ]
    : [];

  const ai: ReviewAiClient = {
    async createBatch() {
      calls.push('createBatch');
      return { id: batchId };
    },
    async batchStatus() {
      calls.push('batchStatus');
      return 'ended';
    },
    async *results() {
      calls.push('results');
      if (opts.throwGoneOnResults) {
        throw new BatchGoneError('dos.ai batch ended failed with no output', 'canceled');
      }
      const perReq = 20;
      const totalReqs = Math.max(1, Math.ceil(reviewCount / perReq));
      for (let reqIdx = 0; reqIdx < totalReqs; reqIdx += 1) {
        const start = reqIdx * perReq;
        const count = Math.min(perReq, reviewCount - start);
        const reviewOutputs = Array.from({ length: count }, (_, j) => ({
          ref: j + 1,
          points,
        }));
        const entry: BatchResult = {
          custom_id: `smartphones-${reqIdx}`,
          result: {
            type: 'succeeded',
            message: {
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: JSON.stringify({ reviews: reviewOutputs }) }],
              usage: { input_tokens: 1000, output_tokens: 200 },
            },
          },
        };
        yield entry;
      }
    },
    async cancelBatch(id) {
      calls.push('cancelBatch');
      canceledIds.push(id);
    },
  };

  return { ai, calls, canceledIds };
}

function makeMockClient(
  writeHandler: (op: RecordedOp) => unknown,
  opts: {
    reviewCount?: number;
    batches?: AiBatchRow[];
    extractions?: Array<Record<string, unknown>>;
    rawWriteReturn?: boolean;
    forbidChainedSelectOnWrite?: boolean;
    applyMutationsToTables?: boolean;
  } = {}
): {
  client: RateSupabaseClient;
  ops: RecordedOp[];
  tables: Record<string, Array<Record<string, unknown>>>;
} {
  const tables = makeFixtureTables(opts);
  const ops: RecordedOp[] = [];

  const wrapWriteResult = (result: unknown): unknown => {
    if (opts.rawWriteReturn) {
      return result;
    }
    const base = Promise.resolve(result);
    if (opts.forbidChainedSelectOnWrite) {
      return Object.assign(base, {
        select: () => {
          throw new Error('Unexpected .select() chained onto write query');
        },
      });
    }
    return base;
  };

  const makeSelectBuilder = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    const filters: Array<[string, string, unknown]> = [];
    const builder = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        filters.push(['eq', col, val]);
        rows = rows.filter(r => r[col] === val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push(['in', col, vals]);
        const set = new Set(vals);
        rows = rows.filter(r => set.has(r[col]));
        return builder;
      },
      gt: (col: string, val: string) => {
        filters.push(['gt', col, val]);
        rows = rows.filter(r => String(r[col] ?? '') > val);
        return builder;
      },
      order: (col: string) => {
        rows = [...rows].sort((a, b) => (String(a[col] ?? '') < String(b[col] ?? '') ? -1 : 1));
        return builder;
      },
      limit: (n: number) => {
        ops.push({ op: 'select', table, filters: [...filters] });
        return Promise.resolve({ data: rows.slice(0, n), error: null, status: 200 });
      },
    };
    return builder;
  };

  const client = {
    from: (table: string) => ({
      ...makeSelectBuilder(table),
      insert: (payload: unknown) => {
        const rec: RecordedOp = { op: 'insert', table, payload };
        ops.push(rec);
        if (opts.applyMutationsToTables && table === 'review_ai_batches') {
          tables.review_ai_batches!.push(
            JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
          );
        }
        return wrapWriteResult(writeHandler(rec));
      },
      update: (patch: unknown) => ({
        eq: (col: string, val: unknown) => {
          const rec: RecordedOp = {
            op: 'update',
            table,
            payload: patch,
            filters: [['eq', col, val]],
          };
          ops.push(rec);
          if (opts.applyMutationsToTables && table === 'review_ai_batches') {
            for (const row of tables.review_ai_batches!) {
              if (row[col] === val) {
                Object.assign(row, patch);
              }
            }
          }
          return wrapWriteResult(writeHandler(rec));
        },
        select: () => {
          throw new Error('Unexpected .select() chained onto update query');
        },
      }),
    }),
    rpc: (name: string, args: unknown) => {
      const rec: RecordedOp = { op: 'rpc', table: name, payload: args };
      ops.push(rec);
      return wrapWriteResult(writeHandler(rec));
    },
  };

  return { client: client as unknown as RateSupabaseClient, ops, tables };
}

const HOSTILE_STATUSES_NO_204: unknown[] = [
  0,
  -0,
  -1,
  99,
  100,
  101,
  199,
  204,
  205,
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
  204.1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  '200',
  '201',
  '204',
  '',
  '200\n',
  '\u0000',
  null,
  true,
  false,
  {},
  [],
  200n,
];

const HOSTILE_STATUSES_ALLOW_204: unknown[] = HOSTILE_STATUSES_NO_204.filter(s => s !== 204);

describe('review-ai-points Wave 150 PostgREST write & RPC envelope validation (#5403)', () => {
  it('accepts valid write and RPC envelopes without altering builder chains', async () => {
    const validCases: Array<{
      label: string;
      insertVal: unknown;
      updateVal: unknown;
      rpcVal: unknown;
      rawWriteReturn?: boolean;
    }> = [
      {
        label: 'minimal { error: null } + rpc data',
        insertVal: { error: null },
        updateVal: { error: null },
        rpcVal: { data: { stored: 1 }, error: null },
      },
      {
        label: 'data-only { data: null } + rpc data-only',
        insertVal: { data: null },
        updateVal: { data: null },
        rpcVal: { data: { stored: 1 } },
      },
      {
        label: 'HTTP 201 insert / HTTP 204 update / HTTP 200 rpc',
        insertVal: { data: null, error: null, status: 201 },
        updateVal: { data: null, error: null, status: 204 },
        rpcVal: { data: { stored: 1 }, error: null, status: 200 },
      },
      {
        label: 'HTTP 200 with 1-row plain array data',
        insertVal: { data: [{ id: 'batch_wave150' }], error: null, status: 200 },
        updateVal: { data: [{ id: 'batch_wave150' }], error: null, status: 200 },
        rpcVal: { data: { stored: 1 }, error: null, status: 200 },
      },
      {
        label: 'status: undefined',
        insertVal: { error: null, status: undefined },
        updateVal: { error: null, status: undefined },
        rpcVal: { data: { stored: 1 }, error: null, status: undefined },
      },
      {
        label: 'null-prototype envelopes',
        insertVal: nullProto({ data: null, error: null, status: 201 }),
        updateVal: nullProto({ data: null, error: null, status: 204 }),
        rpcVal: nullProto({ data: nullProto({ stored: 1 }), error: null, status: 200 }),
      },
      {
        label: 'PrototypeAccessorThenable resolving valid envelopes',
        insertVal: new PrototypeAccessorThenable({ data: null, error: null, status: 201 }),
        updateVal: new PrototypeAccessorThenable({ data: null, error: null, status: 204 }),
        rpcVal: new PrototypeAccessorThenable({ data: { stored: 1 }, error: null, status: 200 }),
        rawWriteReturn: true,
      },
    ];

    for (const c of validCases) {
      const { client, ops } = makeMockClient(
        op => {
          if (op.op === 'insert') return c.insertVal;
          if (op.op === 'update') return c.updateVal;
          return c.rpcVal;
        },
        {
          rawWriteReturn: c.rawWriteReturn,
          forbidChainedSelectOnWrite: true,
          applyMutationsToTables: true,
        }
      );
      const { ai, canceledIds } = makeSuccessAi();
      const res = await runReviewAiPointsJob(client, {
        apply: true,
        enabled: true,
        ai,
        now: NOW,
        wait: async () => {},
      });
      assert.equal(res.sent, 1, `expected case "${c.label}" to send 1`);
      assert.deepEqual(res.collected, ['batch_wave150'], `expected case "${c.label}" to collect`);
      assert.equal(res.stored.stored, 1, `expected case "${c.label}" to store 1`);
      assert.equal(canceledIds.length, 0);
      assert.equal(ops.filter(o => o.op === 'insert').length, 1);
      assert.equal(ops.filter(o => o.op === 'update').length, 2);
      assert.equal(ops.filter(o => o.op === 'rpc').length, 1);
    }
  });

  it('triggers cancelBatch and throws on review_ai_batches insert for hostile statuses including 204', async () => {
    for (const status of HOSTILE_STATUSES_NO_204) {
      const { client, ops } = makeMockClient(op => {
        if (op.op === 'insert') {
          return { data: null, error: null, status };
        }
        return { data: null, error: null, status: 204 };
      });
      const { ai, calls, canceledIds } = makeSuccessAi();
      await assert.rejects(
        () =>
          runReviewAiPointsJob(client, {
            apply: true,
            enabled: true,
            ai,
            now: NOW,
            wait: async () => {},
          }),
        /review_ai_batches insert for batch_wave150: PostgREST returned (?:invalid )?HTTP status.*\. The batch was canceled\./,
        `expected insert status ${String(status)} to trigger cancelBatch and throw`
      );
      assert.deepEqual(calls, ['createBatch', 'cancelBatch']);
      assert.deepEqual(canceledIds, ['batch_wave150']);
      assert.equal(ops.filter(o => o.op === 'rpc').length, 0);
      assert.equal(ops.filter(o => o.op === 'update').length, 0);
    }
  });

  it('triggers cancelBatch and throws on review_ai_batches insert for malformed, falsy-error, Proxy, and throwing-getter envelopes', async () => {
    const makeRevoked = () => {
      const { proxy, revoke } = Proxy.revocable({ data: null, error: null }, {});
      revoke();
      return proxy;
    };

    const ownProtoEnvelope = { data: null, error: null };
    Object.defineProperty(ownProtoEnvelope, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const cases: Array<{
      label: string;
      makeValue: () => unknown;
      rawWriteReturn?: boolean;
      expectedPattern?: RegExp;
    }> = [
      { label: 'null', makeValue: () => null },
      { label: 'undefined', makeValue: () => undefined },
      { label: 'string', makeValue: () => 'ok' },
      { label: 'number', makeValue: () => 201 },
      { label: 'boolean', makeValue: () => true },
      { label: 'symbol', makeValue: () => Symbol('env') },
      { label: 'bigint', makeValue: () => 1n },
      { label: 'function', makeValue: () => () => null },
      { label: 'array', makeValue: () => [] },
      { label: 'Date', makeValue: () => Object.assign(new Date(), { data: null, error: null }) },
      { label: 'Map', makeValue: () => Object.assign(new Map(), { data: null, error: null }) },
      { label: 'class instance', makeValue: () => new CustomEnvelope() },
      { label: 'own __proto__ envelope', makeValue: () => ownProtoEnvelope },
      { label: 'empty {}', makeValue: () => ({}) },
      { label: '{ status: 201 } missing error & data', makeValue: () => ({ status: 201 }) },
      { label: '{ error: undefined }', makeValue: () => ({ error: undefined }) },
      { label: '{ data: undefined }', makeValue: () => ({ data: undefined }) },
      {
        label: '{ data: undefined, error: null }',
        makeValue: () => ({ data: undefined, error: null }),
      },
      {
        label: 'HTTP 200 with empty array data: [] (404-array rewrite)',
        makeValue: () => ({ data: [], error: null, status: 200 }),
      },
      {
        label: 'HTTP 201 with 2 rows (expected 1)',
        makeValue: () => ({ data: [{ id: '1' }, { id: '2' }], error: null, status: 201 }),
      },
      {
        label: 'HTTP 200 with non-array data',
        makeValue: () => ({ data: 'ok', error: null, status: 200 }),
      },
      {
        label: 'HTTP 200 with sparse array data',
        makeValue: () => ({ data: new Array(1), error: null, status: 200 }),
      },
      {
        label: 'HTTP 200 with non-plain row in data',
        makeValue: () => ({ data: [new Date()], error: null, status: 200 }),
      },
      { label: 'falsy error false', makeValue: () => ({ data: null, error: false }) },
      { label: 'falsy error ""', makeValue: () => ({ data: null, error: '' }) },
      { label: 'falsy error 0', makeValue: () => ({ data: null, error: 0 }) },
      { label: 'falsy error -0', makeValue: () => ({ data: null, error: -0 }) },
      { label: 'falsy error NaN', makeValue: () => ({ data: null, error: Number.NaN }) },
      { label: 'falsy error 0n', makeValue: () => ({ data: null, error: 0n }) },
      {
        label: 'throwing error getter',
        makeValue: () => withThrowingGetter({ data: null } as Record<string, unknown>, 'error'),
      },
      {
        label: 'throwing status getter',
        makeValue: () =>
          withThrowingGetter({ data: null, error: null } as Record<string, unknown>, 'status'),
      },
      {
        label: 'throwing data getter',
        makeValue: () => withThrowingGetter({ error: null } as Record<string, unknown>, 'data'),
      },
      {
        label: 'throwing error.message getter',
        makeValue: () => ({
          data: null,
          error: withThrowingGetter({} as Record<string, unknown>, 'message'),
        }),
      },
      { label: 'revoked Proxy (sync)', makeValue: makeRevoked, rawWriteReturn: true },
      {
        label: 'revoked Proxy (post-settle Promise)',
        makeValue: () => {
          const { proxy, revoke } = Proxy.revocable({ data: null, error: null }, {});
          const p = Promise.resolve(proxy);
          revoke();
          return p;
        },
        rawWriteReturn: true,
      },
      {
        label: 'throwing getPrototypeOf Proxy',
        makeValue: () =>
          new Proxy(
            { data: null, error: null },
            {
              getPrototypeOf() {
                throw new Error('getPrototypeOf boom');
              },
            }
          ),
        rawWriteReturn: true,
      },
      {
        label: 'throwing ownKeys Proxy',
        makeValue: () =>
          new Proxy(
            { data: null, error: null },
            {
              ownKeys() {
                throw new Error('ownKeys boom');
              },
            }
          ),
        rawWriteReturn: true,
      },
      {
        label: 'throwing getOwnPropertyDescriptor Proxy',
        makeValue: () =>
          new Proxy(
            { data: null, error: null },
            {
              getOwnPropertyDescriptor() {
                throw new Error('getOwnPropertyDescriptor boom');
              },
            }
          ),
        rawWriteReturn: true,
      },
      {
        label: 'throwing accessor then getter (sync)',
        makeValue: () =>
          withThrowingGetter({ data: null, error: null } as Record<string, unknown>, 'then'),
        rawWriteReturn: true,
      },
      {
        label: 'accessor then getter returning non-function (sync)',
        makeValue: () => {
          const obj: Record<string, unknown> = { data: null, error: null };
          Object.defineProperty(obj, 'then', {
            enumerable: true,
            configurable: true,
            get: () => 42,
          });
          return obj;
        },
        rawWriteReturn: true,
      },
      {
        label: 'throwing then() method (sync)',
        makeValue: () => ({
          then() {
            throw new Error('then method threw');
          },
        }),
        rawWriteReturn: true,
        expectedPattern:
          /review_ai_batches insert for batch_wave150: then method threw\. The batch was canceled\./,
      },
      {
        label: 'rejected insert Promise',
        makeValue: () => Promise.reject(new Error('network reset')),
        rawWriteReturn: true,
        expectedPattern:
          /review_ai_batches insert for batch_wave150: network reset\. The batch was canceled\./,
      },
    ];

    for (const c of cases) {
      const { client } = makeMockClient(
        op => (op.op === 'insert' ? c.makeValue() : { data: null, error: null, status: 204 }),
        { rawWriteReturn: c.rawWriteReturn }
      );
      const { ai, canceledIds } = makeSuccessAi();
      await assert.rejects(
        () =>
          runReviewAiPointsJob(client, {
            apply: true,
            enabled: true,
            ai,
            now: NOW,
            wait: async () => {},
          }),
        c.expectedPattern ??
          /review_ai_batches insert for batch_wave150: .*\. The batch was canceled\./,
        `expected insert case "${c.label}" to reject`
      );
      assert.deepEqual(
        canceledIds,
        ['batch_wave150'],
        `insert case "${c.label}" must cancel the unrecorded batch`
      );
    }
  });

  it('rejects empty {} on review_ai_batches insert even when Object.prototype is polluted', async () => {
    await withPollutedObjectPrototype({ error: null, data: null, status: 201 }, async () => {
      const { client } = makeMockClient(op => (op.op === 'insert' ? {} : { error: null }));
      const { ai, canceledIds } = makeSuccessAi();
      await assert.rejects(
        () =>
          runReviewAiPointsJob(client, {
            apply: true,
            enabled: true,
            ai,
            now: NOW,
            wait: async () => {},
          }),
        /review_ai_batches insert for batch_wave150: PostgREST returned an empty response envelope\. The batch was canceled\./
      );
      assert.deepEqual(canceledIds, ['batch_wave150']);
    });
  });

  it('fails closed on review_ai_batches PATCH/update (close, end, store) while allowing HTTP 204', async () => {
    const badUpdateCases: Array<{
      label: string;
      makeValue: () => unknown;
      rawWriteReturn?: boolean;
    }> = [
      ...HOSTILE_STATUSES_ALLOW_204.map(status => ({
        label: `status ${String(status)}`,
        makeValue: () => ({ data: null, error: null, status }),
      })),
      {
        label: 'HTTP 204 with unexpected payload',
        makeValue: () => ({ data: [{ id: 'batch_wave150' }], error: null, status: 204 }),
      },
      {
        label: 'HTTP 200 with empty array data: [] (404-array rewrite)',
        makeValue: () => ({ data: [], error: null, status: 200 }),
      },
      {
        label: 'HTTP 200 with non-array data',
        makeValue: () => ({ data: 'ok', error: null, status: 200 }),
      },
      { label: 'empty {}', makeValue: () => ({}) },
      { label: 'null', makeValue: () => null },
      { label: 'array', makeValue: () => [] },
      { label: 'class instance', makeValue: () => new CustomEnvelope() },
      { label: 'falsy error false', makeValue: () => ({ data: null, error: false }) },
      { label: 'falsy error 0', makeValue: () => ({ data: null, error: 0 }) },
      { label: 'falsy error ""', makeValue: () => ({ data: null, error: '' }) },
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

    const openBatch: AiBatchRow = {
      id: 'batch_open_upd',
      model: 'dos',
      prompt_version: REVIEW_AI_PROMPT_VERSION,
      status: 'submitted',
      manifest: [
        {
          custom_id: 'smartphones-0',
          category: 'smartphones',
          criteria_version: 7,
          reviews: [{ ref: 1, id: reviewId(1), text_hash: reviewTextHash(LONG_TEXT) }],
        },
      ],
      reserved_usd: 0.01,
      cost_usd: null,
      submitted_at: NOW.toISOString(),
      stored_at: null,
    };

    for (const c of badUpdateCases) {
      // 1) `end` update fails closed before store_review_ai_points is ever called.
      {
        const { client, ops } = makeMockClient(
          op => {
            if (op.op === 'update') return c.makeValue();
            if (op.op === 'rpc') return { data: { stored: 1 }, error: null, status: 200 };
            return { data: null, error: null, status: 201 };
          },
          { batches: [{ ...openBatch }], rawWriteReturn: c.rawWriteReturn }
        );
        const { ai } = makeSuccessAi({ batchId: 'batch_open_upd' });
        await assert.rejects(
          () =>
            runReviewAiPointsJob(client, {
              apply: true,
              enabled: true,
              ai,
              now: NOW,
              wait: async () => {},
            }),
          /review_ai_batches end: /,
          `expected end update "${c.label}" to fail closed`
        );
        assert.equal(ops.filter(o => o.op === 'rpc').length, 0);
      }

      // 2) `store` update fails closed after store_review_ai_points succeeds.
      {
        let updateCount = 0;
        const { client } = makeMockClient(
          op => {
            if (op.op === 'update') {
              updateCount += 1;
              return updateCount === 1 ? { data: null, error: null, status: 204 } : c.makeValue();
            }
            if (op.op === 'rpc') return { data: { stored: 1 }, error: null, status: 200 };
            return { data: null, error: null, status: 201 };
          },
          { batches: [{ ...openBatch }], rawWriteReturn: c.rawWriteReturn }
        );
        const { ai } = makeSuccessAi({ batchId: 'batch_open_upd' });
        await assert.rejects(
          () =>
            runReviewAiPointsJob(client, {
              apply: true,
              enabled: true,
              ai,
              now: NOW,
              wait: async () => {},
            }),
          /review_ai_batches store: /,
          `expected store update "${c.label}" to fail closed`
        );
      }

      // 3) `close` update (BatchGoneError) fails closed.
      {
        const { client } = makeMockClient(
          op => (op.op === 'update' ? c.makeValue() : { data: null, error: null, status: 201 }),
          { batches: [{ ...openBatch }], rawWriteReturn: c.rawWriteReturn }
        );
        const { ai } = makeSuccessAi({ batchId: 'batch_open_upd', throwGoneOnResults: true });
        await assert.rejects(
          () =>
            runReviewAiPointsJob(client, {
              apply: true,
              enabled: true,
              ai,
              now: NOW,
              wait: async () => {},
            }),
          /review_ai_batches close: /,
          `expected close update "${c.label}" to fail closed`
        );
      }
    }
  });

  it('fails closed on store_review_ai_points and purge_review_ai_points for 204, non-plain/null data, falsy errors, and hostile statuses without marking batch stored', async () => {
    const makeRevoked = () => {
      const { proxy, revoke } = Proxy.revocable({ stored: 1, lines: 1, markers: 1 }, {});
      revoke();
      return proxy;
    };

    const badRpcCases: Array<{
      label: string;
      makeValue: () => unknown;
      rawWriteReturn?: boolean;
    }> = [
      ...HOSTILE_STATUSES_NO_204.map(status => ({
        label: `status ${String(status)} with valid object data`,
        makeValue: () => ({ data: { stored: 1, lines: 1, markers: 1 }, error: null, status }),
      })),
      {
        label: 'HTTP 204 with data: null (404 empty-body rewrite)',
        makeValue: () => ({ data: null, error: null, status: 204 }),
      },
      {
        label: 'HTTP 200 with data: null',
        makeValue: () => ({ data: null, error: null, status: 200 }),
      },
      {
        label: 'data: null (no status)',
        makeValue: () => ({ data: null, error: null }),
      },
      {
        label: 'HTTP 200 with data: [] (404 array rewrite)',
        makeValue: () => ({ data: [], error: null, status: 200 }),
      },
      {
        label: 'missing data ({ error: null })',
        makeValue: () => ({ error: null }),
      },
      {
        label: 'missing data ({ error: null, status: 200 })',
        makeValue: () => ({ error: null, status: 200 }),
      },
      {
        label: 'data: undefined',
        makeValue: () => ({ data: undefined, error: null }),
      },
      {
        label: 'data: "ok"',
        makeValue: () => ({ data: 'ok', error: null, status: 200 }),
      },
      {
        label: 'data: 0',
        makeValue: () => ({ data: 0, error: null, status: 200 }),
      },
      {
        label: 'data: Date instance',
        makeValue: () => ({ data: new Date(), error: null, status: 200 }),
      },
      {
        label: 'data: class instance',
        makeValue: () => ({ data: new CustomEnvelope(), error: null, status: 200 }),
      },
      {
        label: 'data: revoked Proxy',
        makeValue: () => ({ data: makeRevoked(), error: null, status: 200 }),
      },
      {
        label: 'data: Proxy with throwing ownKeys',
        makeValue: () => ({
          data: new Proxy(
            { stored: 1, lines: 1, markers: 1 },
            {
              ownKeys() {
                throw new Error('ownKeys boom');
              },
            }
          ),
          error: null,
          status: 200,
        }),
      },
      {
        label: 'data with throwing stored/lines field getter',
        makeValue: () => ({
          data: withThrowingGetter(
            withThrowingGetter({} as Record<string, unknown>, 'stored'),
            'lines'
          ),
          error: null,
          status: 200,
        }),
      },
      { label: 'empty {}', makeValue: () => ({}) },
      { label: 'null envelope', makeValue: () => null },
      { label: 'array envelope', makeValue: () => [] },
      { label: 'class envelope', makeValue: () => new CustomEnvelope() },
      {
        label: 'falsy error false',
        makeValue: () => ({ data: { stored: 1, lines: 1, markers: 1 }, error: false }),
      },
      {
        label: 'falsy error ""',
        makeValue: () => ({ data: { stored: 1, lines: 1, markers: 1 }, error: '' }),
      },
      {
        label: 'falsy error 0',
        makeValue: () => ({ data: { stored: 1, lines: 1, markers: 1 }, error: 0 }),
      },
      {
        label: 'falsy error -0',
        makeValue: () => ({ data: { stored: 1, lines: 1, markers: 1 }, error: -0 }),
      },
      {
        label: 'falsy error NaN',
        makeValue: () => ({ data: { stored: 1, lines: 1, markers: 1 }, error: Number.NaN }),
      },
      {
        label: 'falsy error 0n',
        makeValue: () => ({ data: { stored: 1, lines: 1, markers: 1 }, error: 0n }),
      },
      {
        label: 'throwing error getter',
        makeValue: () =>
          withThrowingGetter(
            { data: { stored: 1, lines: 1, markers: 1 } } as Record<string, unknown>,
            'error'
          ),
      },
      {
        label: 'throwing status getter',
        makeValue: () =>
          withThrowingGetter(
            { data: { stored: 1, lines: 1, markers: 1 }, error: null } as Record<string, unknown>,
            'status'
          ),
      },
      {
        label: 'throwing data getter',
        makeValue: () => withThrowingGetter({ error: null } as Record<string, unknown>, 'data'),
      },
      {
        label: 'revoked Proxy envelope (sync)',
        makeValue: () => {
          const { proxy, revoke } = Proxy.revocable(
            { data: { stored: 1, lines: 1, markers: 1 }, error: null },
            {}
          );
          revoke();
          return proxy;
        },
        rawWriteReturn: true,
      },
    ];

    for (const c of badRpcCases) {
      // 1) storeAiRows directly fails closed.
      const storeClient = {
        rpc: () => (c.rawWriteReturn ? c.makeValue() : Promise.resolve(c.makeValue())),
      } as unknown as RateSupabaseClient;
      await assert.rejects(
        () => storeAiRows(storeClient, [makeStoreRow()], async () => {}),
        /store_review_ai_points \(no code\): /,
        `expected storeAiRows case "${c.label}" to reject`
      );

      // 2) purge_review_ai_points fails closed.
      const { client: purgeClient } = makeMockClient(() => c.makeValue(), {
        rawWriteReturn: c.rawWriteReturn,
      });
      await assert.rejects(
        () => runReviewAiPointsJob(purgeClient, { apply: true, purge: 'all' }),
        /purge_review_ai_points: /,
        `expected purge_review_ai_points case "${c.label}" to reject`
      );
    }

    // 3) In runReviewAiPointsJob, store_review_ai_points returning data: null or status: 204
    // NEVER marks the batch `stored`.
    for (const rpcFailure of [
      { data: null, error: null, status: 200 },
      { data: null, error: null, status: 204 },
      { data: [], error: null, status: 200 },
    ]) {
      const { client, ops, tables } = makeMockClient(
        op => {
          if (op.op === 'insert') return { data: null, error: null, status: 201 };
          if (op.op === 'update') return { data: null, error: null, status: 204 };
          return rpcFailure;
        },
        { applyMutationsToTables: true }
      );
      const { ai } = makeSuccessAi();
      await assert.rejects(
        () =>
          runReviewAiPointsJob(client, {
            apply: true,
            enabled: true,
            ai,
            now: NOW,
            wait: async () => {},
          }),
        /store_review_ai_points/
      );
      assert.equal(tables.review_ai_batches![0]!.status, 'ended');
      assert.equal(
        ops.filter(o => o.op === 'update').length,
        1,
        'only end update ran, never store'
      );
    }

    // 4) Deadlock 40P01 still retries even when PostgREST also carries HTTP status 400 or 500.
    let attempts = 0;
    const deadlockClient = {
      rpc: () => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.resolve({
            data: null,
            error: { code: '40P01', message: 'deadlock detected' },
            status: 400,
          });
        }
        if (attempts === 2) {
          return Promise.resolve({
            data: null,
            error: { code: '40P01' },
            status: 500,
          });
        }
        return Promise.resolve({ data: { stored: 1 }, error: null, status: 200 });
      },
    } as unknown as RateSupabaseClient;
    const counts = await storeAiRows(deadlockClient, [makeStoreRow()], async () => {});
    assert.equal(attempts, 3);
    assert.equal(counts.stored, 1);

    // 5) Prototype pollution cannot forge RPC data or status.
    await withPollutedObjectPrototype(
      { data: { stored: 99, lines: 99, markers: 99 }, error: null, status: 200 },
      async () => {
        const emptyRpcClient = {
          rpc: () => Promise.resolve({ error: null }),
        } as unknown as RateSupabaseClient;
        await assert.rejects(
          () => storeAiRows(emptyRpcClient, [makeStoreRow()], async () => {}),
          /PostgREST RPC returned missing data/
        );
        const { client: emptyPurgeClient } = makeMockClient(() => ({ error: null }));
        await assert.rejects(
          () => runReviewAiPointsJob(emptyPurgeClient, { apply: true, purge: 'all' }),
          /PostgREST RPC returned missing data/
        );
      }
    );
  });

  it('fails closed with real @supabase/supabase-js client on POST insert 404/204/503/205, RPC 404/204/null, and PATCH 404-array/503', async () => {
    const tables = makeFixtureTables();

    const makeRealClient = (
      writeResponse: (method: string, pathname: string) => Response
    ): RateSupabaseClient =>
      createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            const pathTail = parsedUrl.pathname.split('/').pop() ?? '';
            const method = (init?.method ?? 'GET').toUpperCase();
            if (method === 'POST' || method === 'PATCH') {
              return writeResponse(method, parsedUrl.pathname);
            }
            const idParams = [
              ...parsedUrl.searchParams.getAll('id'),
              ...parsedUrl.searchParams.getAll('review_id'),
            ];
            if (idParams.some(v => v.startsWith('gt.'))) {
              return new Response('[]', {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify(tables[pathTail] ?? []), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate') as unknown as RateSupabaseClient;

    // 1) POST /review_ai_batches failing responses trigger cancelBatch and throw.
    const postFailResponses: Array<{ label: string; make: () => Response }> = [
      { label: '503 empty', make: () => new Response(null, { status: 503 }) },
      { label: '429 empty', make: () => new Response(null, { status: 429 }) },
      { label: '205 empty', make: () => new Response(null, { status: 205 }) },
      {
        label: '404 empty (postgrest-js rewrite to 204)',
        make: () => new Response(null, { status: 404 }),
      },
      {
        label: '404 JSON array [] (postgrest-js rewrite to 200/[])',
        make: () =>
          new Response('[]', {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: '404 JSON error',
        make: () =>
          new Response(JSON.stringify({ message: 'Not Found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      },
      { label: '404 text', make: () => new Response('Not Found', { status: 404 }) },
    ];

    for (const { label, make } of postFailResponses) {
      const seenWrites: string[] = [];
      const realClient = makeRealClient((method, pathname) => {
        seenWrites.push(`${method} ${pathname}`);
        return make();
      });
      const { ai, canceledIds } = makeSuccessAi();
      await assert.rejects(
        () =>
          runReviewAiPointsJob(realClient, {
            apply: true,
            enabled: true,
            ai,
            now: NOW,
            wait: async () => {},
          }),
        /review_ai_batches insert for batch_wave150: .*\. The batch was canceled\./,
        `expected real supabase POST ${label} to fail closed and cancel batch`
      );
      assert.deepEqual(canceledIds, ['batch_wave150']);
      assert.equal(seenWrites.length, 1);
    }

    // 2) POST /rpc/store_review_ai_points and /rpc/purge_review_ai_points failing responses.
    const rpcFailResponses: Array<{ label: string; make: () => Response }> = [
      { label: '204 empty', make: () => new Response(null, { status: 204 }) },
      {
        label: '404 empty (postgrest-js rewrite to 204)',
        make: () => new Response(null, { status: 404 }),
      },
      {
        label: '404 JSON array [] (postgrest-js rewrite to 200/[])',
        make: () =>
          new Response('[]', {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: '200 JSON null',
        make: () =>
          new Response('null', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
      { label: '503 empty', make: () => new Response(null, { status: 503 }) },
      { label: '205 empty', make: () => new Response(null, { status: 205 }) },
    ];

    for (const { label, make } of rpcFailResponses) {
      const realStoreClient = makeRealClient(() => make());
      await assert.rejects(
        () => storeAiRows(realStoreClient, [makeStoreRow()], async () => {}),
        /store_review_ai_points/,
        `expected real supabase RPC store ${label} to fail closed`
      );
      await assert.rejects(
        () => runReviewAiPointsJob(realStoreClient, { apply: true, purge: 'all' }),
        /purge_review_ai_points/,
        `expected real supabase RPC purge ${label} to fail closed`
      );
    }

    // 3) PATCH /review_ai_batches failing on 404 JSON [] and 503.
    for (const { label, make } of [
      {
        label: '404 JSON array []',
        make: () =>
          new Response('[]', {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      },
      { label: '503 empty', make: () => new Response(null, { status: 503 }) },
      { label: '205 empty', make: () => new Response(null, { status: 205 }) },
    ]) {
      const realPatchFail = makeRealClient((method, pathname) => {
        if (method === 'POST' && pathname.endsWith('/review_ai_batches')) {
          return new Response(null, { status: 201 });
        }
        return make();
      });
      const { ai } = makeSuccessAi();
      await assert.rejects(
        () =>
          runReviewAiPointsJob(realPatchFail, {
            apply: true,
            enabled: true,
            ai,
            now: NOW,
            wait: async () => {},
          }),
        /review_ai_batches end:/,
        `expected real supabase PATCH ${label} to fail closed`
      );
    }
  });
});

describe('review-ai-points Wave 150 previousShare deterministic id tie-breaker (#5403)', () => {
  it('breaks equal stored_at ties deterministically by id regardless of batch row order', async () => {
    const batchLowId: AiBatchRow = {
      id: 'batch_prev_a',
      model: 'dos',
      prompt_version: REVIEW_AI_PROMPT_VERSION,
      status: 'stored',
      manifest: [],
      reserved_usd: 0.01,
      cost_usd: 0.01,
      submitted_at: '2026-12-10T00:00:00Z',
      stored_at: '2026-12-10T01:00:00Z',
    };
    const batchHighId: AiBatchRow = {
      id: 'batch_prev_z',
      model: 'dos',
      prompt_version: REVIEW_AI_PROMPT_VERSION,
      status: 'stored',
      manifest: [],
      reserved_usd: 0.01,
      cost_usd: 0.01,
      submitted_at: '2026-12-10T00:00:00Z',
      // Same UTC instant with different ISO formatting
      stored_at: '2026-12-10T01:00:00.000+00:00',
    };
    const badIdBatch = {
      id: '',
      model: 'dos',
      prompt_version: REVIEW_AI_PROMPT_VERSION,
      status: 'stored',
      manifest: [],
      reserved_usd: 0.01,
      cost_usd: 0.01,
      submitted_at: '2026-12-15T00:00:00Z',
      stored_at: '2026-12-15T01:00:00Z',
    } as AiBatchRow;

    // batch_prev_a has share = 1.0 (60/60 stored), batch_prev_z has share = 0.0 (60/60 empty).
    // Current batch has 60 reviews all returning points (share = 1.0).
    // Deterministic id DESC selects batch_prev_z (share = 0.0) in BOTH array orders,
    // so |1.0 - 0.0| > 0.30 triggers qualityStop consistently in both orders!
    const extractions: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 60; i += 1) {
      extractions.push({
        review_id: `e0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        text_hash: 'h',
        prompt_version: REVIEW_AI_PROMPT_VERSION,
        criteria_version: 7,
        category_slug: 'smartphones',
        outcome: 'stored',
        attempts: 1,
        batch_id: 'batch_prev_a',
      });
      extractions.push({
        review_id: `f0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        text_hash: 'h',
        prompt_version: REVIEW_AI_PROMPT_VERSION,
        criteria_version: 7,
        category_slug: 'smartphones',
        outcome: 'empty',
        attempts: 1,
        batch_id: 'batch_prev_z',
      });
    }

    for (const order of [
      [badIdBatch, batchLowId, batchHighId],
      [batchHighId, batchLowId, badIdBatch],
    ]) {
      const { client, ops } = makeMockClient(
        op => {
          if (op.op === 'insert') return { data: null, error: null, status: 201 };
          if (op.op === 'update') return { data: null, error: null, status: 204 };
          return { data: { stored: 60 }, error: null, status: 200 };
        },
        {
          reviewCount: 60,
          batches: order.map(b => ({ ...b })),
          extractions,
          applyMutationsToTables: true,
        }
      );
      const { ai } = makeSuccessAi({ batchId: 'batch_curr_60', reviewCount: 60, withPoints: true });
      await assert.rejects(
        () =>
          runReviewAiPointsJob(client, {
            apply: true,
            enabled: true,
            ai,
            now: NOW,
            wait: async () => {},
          }),
        /Batch batch_curr_60 not stored: the share of reviews with lines moved from 0\.00 to 1\.00/
      );
      const queriedBatchIds = ops
        .filter(o => o.op === 'select' && o.table === 'review_ai_extractions')
        .flatMap(o =>
          (o.filters ?? []).filter(([, col]) => col === 'batch_id').map(([, , v]) => v)
        );
      assert.deepEqual([...new Set(queriedBatchIds)], ['batch_prev_z']);
    }
  });
});

describe('review-ai-points Wave 150 CLI auth envelope validation (#5403)', () => {
  it('accepts valid plain and null-prototype rate_worker auth envelopes with non-empty access_token', () => {
    const valid = validateWorkerAuthResponse({
      data: {
        session: { access_token: 'eyJhbGciOiJIUzI1NiJ9.payload.sig' },
        user: { id: 'u-1', role: 'rate_worker' },
      },
      error: null,
    });
    assert.equal(valid.role, 'rate_worker');
    assert.equal(valid.session.access_token, 'eyJhbGciOiJIUzI1NiJ9.payload.sig');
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
  });

  it('rejects malformed envelopes, missing/invalid access_token, bad statuses, falsy errors, throwing getters, and non-worker roles', async () => {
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

    const okSession = { access_token: 'tok-valid' };
    const okUser = { role: 'rate_worker' };

    const invalidCases: Array<{ label: string; value: unknown; secretToken?: string }> = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'string', value: 'ok' },
      { label: 'number', value: 200 },
      { label: 'array', value: [] },
      { label: 'Date', value: new Date() },
      { label: 'Map', value: new Map() },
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
        value: { data: { session: okSession, user: okUser }, error: '' },
      },
      {
        label: 'falsy error 0',
        value: { data: { session: okSession, user: okUser }, error: 0 },
      },
      {
        label: 'falsy error -0',
        value: { data: { session: okSession, user: okUser }, error: -0 },
      },
      {
        label: 'falsy error false',
        value: { data: { session: okSession, user: okUser }, error: false },
      },
      {
        label: 'status 204',
        value: { data: { session: okSession, user: okUser }, error: null, status: 204 },
      },
      {
        label: 'status 205',
        value: { data: { session: okSession, user: okUser }, error: null, status: 205 },
      },
      {
        label: 'status 0',
        value: { data: { session: okSession, user: okUser }, error: null, status: 0 },
      },
      {
        label: 'status -0',
        value: { data: { session: okSession, user: okUser }, error: null, status: -0 },
      },
      {
        label: 'status 401',
        value: { data: { session: okSession, user: okUser }, error: null, status: 401 },
      },
      {
        label: 'status 503',
        value: { data: { session: okSession, user: okUser }, error: null, status: 503 },
      },
      {
        label: 'status string',
        value: { data: { session: okSession, user: okUser }, error: null, status: '200' },
      },
      { label: 'missing data', value: { error: null } },
      { label: 'null data', value: { data: null, error: null } },
      { label: 'array data', value: { data: [], error: null } },
      { label: 'revoked Proxy data', value: { data: makeRevoked(), error: null } },
      { label: 'missing session', value: { data: { user: okUser }, error: null } },
      { label: 'null session', value: { data: { session: null, user: okUser }, error: null } },
      { label: 'array session', value: { data: { session: [], user: okUser }, error: null } },
      {
        label: 'Date session',
        value: { data: { session: new Date(), user: okUser }, error: null },
      },
      {
        label: 'missing access_token in session',
        value: { data: { session: {}, user: okUser }, error: null },
      },
      {
        label: 'empty string access_token',
        value: { data: { session: { access_token: '' }, user: okUser }, error: null },
      },
      {
        label: 'whitespace-only access_token',
        value: { data: { session: { access_token: '   ' }, user: okUser }, error: null },
      },
      {
        label: 'non-string access_token',
        value: { data: { session: { access_token: 12345 }, user: okUser }, error: null },
      },
      {
        label: 'access_token with control char (never leaked)',
        value: {
          data: { session: { access_token: 'secret_jwt_abc\n' }, user: okUser },
          error: null,
        },
        secretToken: 'secret_jwt_abc',
      },
      {
        label: 'access_token with whitespace (never leaked)',
        value: {
          data: { session: { access_token: 'secret_jwt_xyz extra' }, user: okUser },
          error: null,
        },
        secretToken: 'secret_jwt_xyz',
      },
      {
        label: 'access_token with lone surrogate',
        value: {
          data: { session: { access_token: 'tok_\uD800_bad' }, user: okUser },
          error: null,
        },
      },
      { label: 'missing user', value: { data: { session: okSession }, error: null } },
      { label: 'null user', value: { data: { session: okSession, user: null }, error: null } },
      { label: 'array user', value: { data: { session: okSession, user: [] }, error: null } },
      { label: 'missing role', value: { data: { session: okSession, user: {} }, error: null } },
      {
        label: 'non-string role',
        value: { data: { session: okSession, user: { role: 123 } }, error: null },
      },
      {
        label: 'wrong role authenticated',
        value: { data: { session: okSession, user: { role: 'authenticated' } }, error: null },
      },
      {
        label: 'role with newline control char',
        value: { data: { session: okSession, user: { role: 'rate_worker\n' } }, error: null },
      },
      {
        label: 'role with null byte',
        value: { data: { session: okSession, user: { role: 'rate_worker\u0000' } }, error: null },
      },
      {
        label: 'throwing error getter',
        value: withThrowingGetter(
          { data: { session: okSession, user: okUser } } as Record<string, unknown>,
          'error'
        ),
      },
      {
        label: 'throwing status getter',
        value: withThrowingGetter(
          { data: { session: okSession, user: okUser }, error: null } as Record<string, unknown>,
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
          data: withThrowingGetter({ user: okUser } as Record<string, unknown>, 'session'),
          error: null,
        },
      },
      {
        label: 'throwing access_token getter',
        value: {
          data: {
            session: withThrowingGetter({} as Record<string, unknown>, 'access_token'),
            user: okUser,
          },
          error: null,
        },
      },
      {
        label: 'throwing user getter',
        value: {
          data: withThrowingGetter({ session: okSession } as Record<string, unknown>, 'user'),
          error: null,
        },
      },
      {
        label: 'throwing role getter',
        value: {
          data: {
            session: okSession,
            user: withThrowingGetter({} as Record<string, unknown>, 'role'),
          },
          error: null,
        },
      },
    ];

    for (const { label, value, secretToken } of invalidCases) {
      assert.throws(
        () => validateWorkerAuthResponse(value),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Sign-in as the rate_worker user failed|not rate_worker/);
          if (secretToken) {
            assert.equal(err.message.includes(secretToken), false);
          }
          return true;
        },
        `expected auth case "${label}" to throw`
      );
    }

    // Prototype pollution cannot forge data, session, access_token, user, or role.
    await withPollutedObjectPrototype(
      {
        data: { session: { access_token: 'forged' }, user: { role: 'rate_worker' } },
        session: { access_token: 'forged' },
        access_token: 'forged',
        user: { role: 'rate_worker' },
        role: 'rate_worker',
      },
      () => {
        assert.throws(() => validateWorkerAuthResponse({ error: null }), /missing auth data/);
        assert.throws(() => validateWorkerAuthResponse({ data: {}, error: null }), /no session/);
        assert.throws(
          () => validateWorkerAuthResponse({ data: { session: {} }, error: null }),
          /missing session access_token/
        );
        assert.throws(
          () =>
            validateWorkerAuthResponse({
              data: { session: { access_token: 'tok-real' } },
              error: null,
            }),
          /missing or malformed auth user/
        );
        assert.throws(
          () =>
            validateWorkerAuthResponse({
              data: { session: { access_token: 'tok-real' }, user: {} },
              error: null,
            }),
          /not rate_worker/
        );
      }
    );
  });
});
