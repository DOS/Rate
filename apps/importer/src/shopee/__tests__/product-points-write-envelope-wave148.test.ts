/**
 * DOS/Rate#5377 (Wave 148): validate PostgREST write envelopes, query-await
 * safety, and CLI auth envelopes in `product-points.ts`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  runProductPointsJob,
  validateWorkerAuthResponse,
  type CategoryRow,
  type PointListingRow,
  type PointMasterRow,
  type PointReviewRow,
  type ReviewPointRow,
} from '../jobs/product-points.js';
import type { RateSupabaseClient } from '../types.js';

const NOW = new Date('2026-12-26T12:00:00.000Z');
const CAT_PHONES = 'c0000000-0000-4000-8000-000000000001';
const MASTER_ONE = 'a0000000-0000-4000-8000-000000000001';
const MASTER_TWO = 'a0000000-0000-4000-8000-000000000002';

interface RecordedOp {
  readonly op: 'select' | 'insert' | 'delete';
  readonly table: string;
  readonly payload?: unknown;
  readonly ids?: readonly string[];
}

function makeFixtureTables(opts: { twoMasters?: boolean; oldRowCount?: number } = {}) {
  const categories: CategoryRow[] = [{ id: CAT_PHONES, slug: 'smartphones' }];
  const masters: PointMasterRow[] = opts.twoMasters
    ? [
        { id: MASTER_ONE, category_id: CAT_PHONES },
        { id: MASTER_TWO, category_id: CAT_PHONES },
      ]
    : [{ id: MASTER_ONE, category_id: CAT_PHONES }];
  const listings: PointListingRow[] = opts.twoMasters
    ? [
        { id: 'l-1', cluster_id: MASTER_ONE, origin: 'crawl' },
        { id: 'l-2', cluster_id: MASTER_TWO, origin: 'crawl' },
      ]
    : [{ id: 'l-1', cluster_id: MASTER_ONE, origin: 'crawl' }];

  const makeReview = (id: string, productId: string): PointReviewRow => ({
    id,
    product_id: productId,
    origin: 'crawl',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    created_at: '2026-12-20T00:00:00.000Z',
    platform_created_at: '2026-12-20T00:00:00.000Z',
    review_flags: { include_in_rating: true, verdict: 'verified' },
  });

  const reviews: PointReviewRow[] = opts.twoMasters
    ? [
        makeReview('r-1a', 'l-1'),
        makeReview('r-1b', 'l-1'),
        makeReview('r-2a', 'l-2'),
        makeReview('r-2b', 'l-2'),
      ]
    : [makeReview('r-1a', 'l-1'), makeReview('r-1b', 'l-1')];

  const points: ReviewPointRow[] = opts.twoMasters
    ? [
        {
          id: 'p-1a',
          review_id: 'r-1a',
          criterion_key: 'battery',
          kind: 'pro',
          body: 'Pin trau dung ca ngay',
          method: 'writer',
        },
        {
          id: 'p-1b',
          review_id: 'r-1b',
          criterion_key: 'battery',
          kind: 'pro',
          body: 'Pin rat trau dung ca ngay',
          method: 'writer',
        },
        {
          id: 'p-2a',
          review_id: 'r-2a',
          criterion_key: 'battery',
          kind: 'pro',
          body: 'Pin trau dung ca ngay',
          method: 'writer',
        },
        {
          id: 'p-2b',
          review_id: 'r-2b',
          criterion_key: 'battery',
          kind: 'pro',
          body: 'Pin rat trau dung ca ngay',
          method: 'writer',
        },
      ]
    : [
        {
          id: 'p-1a',
          review_id: 'r-1a',
          criterion_key: 'battery',
          kind: 'pro',
          body: 'Pin trau dung ca ngay',
          method: 'writer',
        },
        {
          id: 'p-1b',
          review_id: 'r-1b',
          criterion_key: 'battery',
          kind: 'pro',
          body: 'Pin rat trau dung ca ngay',
          method: 'writer',
        },
      ];

  const oldRowCount = opts.oldRowCount ?? 2;
  const existingRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < oldRowCount; i += 1) {
    existingRows.push({
      id: `old-1-${String(i).padStart(4, '0')}`,
      master_id: MASTER_ONE,
      method: 'code',
    });
  }
  if (opts.twoMasters) {
    existingRows.push({
      id: 'old-2-0000',
      master_id: MASTER_TWO,
      method: 'code',
    });
  }

  return {
    review_points: points as unknown as Array<Record<string, unknown>>,
    reviews: reviews as unknown as Array<Record<string, unknown>>,
    products: listings as unknown as Array<Record<string, unknown>>,
    master_products: masters as unknown as Array<Record<string, unknown>>,
    categories: categories as unknown as Array<Record<string, unknown>>,
    product_points: existingRows,
  };
}

function makeMockClient(
  writeHandler: (op: RecordedOp) => unknown,
  opts: {
    twoMasters?: boolean;
    oldRowCount?: number;
    rawWriteReturn?: boolean;
    forbidChainedSelectOrEqOnWrite?: boolean;
  } = {}
): {
  client: RateSupabaseClient;
  ops: RecordedOp[];
} {
  const tables = makeFixtureTables(opts);
  const ops: RecordedOp[] = [];

  const wrapWriteResult = (result: unknown): unknown => {
    if (opts.rawWriteReturn) {
      return result;
    }
    const base = Promise.resolve(result);
    if (opts.forbidChainedSelectOrEqOnWrite) {
      return Object.assign(base, {
        select: () => {
          throw new Error('Unexpected .select() chained onto write query');
        },
        eq: () => {
          throw new Error('Unexpected .eq() chained onto write query');
        },
      });
    }
    return base;
  };

  const makeSelectBuilder = (table: string) => {
    let rows = [...(tables[table as keyof typeof tables] ?? [])];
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
        return wrapWriteResult(writeHandler(rec));
      },
      delete: () => ({
        in: (_col: string, ids: string[]) => {
          const rec: RecordedOp = { op: 'delete', table, ids: [...ids] };
          ops.push(rec);
          return wrapWriteResult(writeHandler(rec));
        },
        select: () => {
          throw new Error('Unexpected .select() chained onto delete query');
        },
        eq: () => {
          throw new Error('Unexpected .eq() chained onto delete query');
        },
      }),
    }),
  };

  return { client: client as unknown as RateSupabaseClient, ops };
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
  data: null = null;
  status = 200;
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

describe('product-points Wave 148 PostgREST write envelope validation (#5377)', () => {
  it('accepts valid write envelopes without chaining .select() or .eq()', async () => {
    const validEnvelopes: Array<{
      label: string;
      insertValue: unknown;
      deleteValue: unknown;
    }> = [
      { label: '{ error: null }', insertValue: { error: null }, deleteValue: { error: null } },
      {
        label: '{ data: null, error: null }',
        insertValue: { data: null, error: null },
        deleteValue: { data: null, error: null },
      },
      { label: '{ data: null }', insertValue: { data: null }, deleteValue: { data: null } },
      {
        label: 'HTTP 200',
        insertValue: { data: null, error: null, status: 200 },
        deleteValue: { data: null, error: null, status: 200 },
      },
      {
        label: 'HTTP 201 (insert) / HTTP 204 (delete)',
        insertValue: { data: [{ id: 'new-1' }], error: null, status: 201 },
        deleteValue: { data: null, error: null, status: 204 },
      },
      {
        label: 'HTTP 201 minimal (insert) / HTTP 204 (delete)',
        insertValue: { data: null, error: null, status: 201 },
        deleteValue: { data: null, error: null, status: 204 },
      },
      {
        label: 'status: undefined',
        insertValue: { error: null, status: undefined },
        deleteValue: { error: null, status: undefined },
      },
      {
        label: 'null-proto { error: null }',
        insertValue: nullProto({ error: null }),
        deleteValue: nullProto({ error: null }),
      },
      {
        label: 'null-proto HTTP 201/204',
        insertValue: nullProto({ data: null, error: null, status: 201 }),
        deleteValue: nullProto({ data: null, error: null, status: 204 }),
      },
    ];

    for (const { label, insertValue, deleteValue } of validEnvelopes) {
      const { client, ops } = makeMockClient(
        op => (op.op === 'insert' ? insertValue : deleteValue),
        {
          forbidChainedSelectOrEqOnWrite: true,
        }
      );
      const res = await runProductPointsJob(client, { apply: true, now: NOW });
      assert.deepEqual(
        res,
        { apply: true, masters: 1, points: 1, inserted: 1, deleted: 2 },
        `expected valid envelope ${label} to succeed`
      );
      assert.equal(ops.filter(o => o.op === 'insert').length, 1);
      assert.equal(ops.filter(o => o.op === 'delete').length, 1);
    }
  });

  it('aborts insert BEFORE calling delete on error-less failure or invalid HTTP statuses', async () => {
    const hostileStatuses: unknown[] = [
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
      '204',
      '',
      '200\n',
      '\u0000',
      'ok\r\ninjected',
      null,
      true,
      false,
      {},
      [],
      200n,
    ];

    for (const status of hostileStatuses) {
      const { client, ops } = makeMockClient(op => {
        if (op.op === 'insert') {
          return { data: null, error: null, status };
        }
        return { data: null, error: null, status: 204 };
      });
      await assert.rejects(
        () => runProductPointsJob(client, { apply: true, now: NOW }),
        /product_points insert for .*: PostgREST returned (?:invalid )?HTTP status/,
        `expected insert status ${String(status)} to fail closed`
      );
      assert.equal(
        ops.filter(o => o.op === 'delete').length,
        0,
        `insert failure on status ${String(status)} must NEVER proceed to delete`
      );
    }
  });

  it('aborts insert BEFORE calling delete on malformed, empty, non-plain, Proxy, throwing-getter, and falsy-error envelopes', async () => {
    const makeRevoked = () => {
      const { proxy, revoke } = Proxy.revocable({ data: null, error: null }, {});
      revoke();
      return proxy;
    };

    const throwingGetProtoProxy = new Proxy(
      { data: null, error: null },
      {
        getPrototypeOf() {
          throw new Error('getPrototypeOf boom');
        },
      }
    );

    const throwingOwnKeysProxy = new Proxy(
      { data: null, error: null },
      {
        ownKeys() {
          throw new Error('ownKeys boom');
        },
      }
    );

    const throwingGetOwnPropDescProxy = new Proxy(
      { data: null, error: null },
      {
        getOwnPropertyDescriptor() {
          throw new Error('getOwnPropertyDescriptor boom');
        },
      }
    );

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
      { label: 'empty string', makeValue: () => '' },
      { label: 'string', makeValue: () => 'ok' },
      { label: 'number 0', makeValue: () => 0 },
      { label: 'number 200', makeValue: () => 200 },
      { label: 'boolean true', makeValue: () => true },
      { label: 'boolean false', makeValue: () => false },
      { label: 'symbol', makeValue: () => Symbol('env') },
      { label: 'bigint', makeValue: () => 1n },
      { label: 'function', makeValue: () => () => null },
      { label: 'empty array', makeValue: () => [] },
      {
        label: 'array with error prop',
        makeValue: () => Object.assign([], { error: null, data: null }),
      },
      {
        label: 'Date instance',
        makeValue: () => Object.assign(new Date(), { error: null, data: null }),
      },
      {
        label: 'Map instance',
        makeValue: () => Object.assign(new Map(), { error: null, data: null }),
      },
      { label: 'class instance', makeValue: () => new CustomEnvelope() },
      { label: 'own __proto__ envelope', makeValue: () => ownProtoEnvelope },
      { label: 'empty {}', makeValue: () => ({}) },
      { label: '{ status: 200 } missing error & data', makeValue: () => ({ status: 200 }) },
      { label: '{ error: undefined }', makeValue: () => ({ error: undefined }) },
      { label: '{ data: undefined }', makeValue: () => ({ data: undefined }) },
      {
        label: '{ data: undefined, error: null }',
        makeValue: () => ({ data: undefined, error: null }),
      },
      {
        label: '{ data: undefined, error: undefined }',
        makeValue: () => ({ data: undefined, error: undefined }),
      },
      {
        label: 'HTTP 200 with empty array data: [] (404-array rewrite shape)',
        makeValue: () => ({ data: [], error: null, status: 200 }),
      },
      {
        label: 'HTTP 201 with mismatched row count data',
        makeValue: () => ({ data: [{ id: '1' }, { id: '2' }], error: null, status: 201 }),
      },
      {
        label: 'HTTP 200 with non-array data string',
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
      {
        label: 'HTTP 204 on insert (empty-body 404 rewrite shape)',
        makeValue: () => ({ data: null, error: null, status: 204 }),
      },
      { label: 'falsy error ""', makeValue: () => ({ data: null, error: '' }) },
      { label: 'falsy error 0', makeValue: () => ({ data: null, error: 0 }) },
      { label: 'falsy error -0', makeValue: () => ({ data: null, error: -0 }) },
      { label: 'falsy error false', makeValue: () => ({ data: null, error: false }) },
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
        expectedPattern: /product_points insert for .*: unknown error/,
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
        label: 'throwing getPrototypeOf Proxy (sync)',
        makeValue: () => throwingGetProtoProxy,
        rawWriteReturn: true,
      },
      {
        label: 'throwing ownKeys Proxy (sync)',
        makeValue: () => throwingOwnKeysProxy,
        rawWriteReturn: true,
      },
      {
        label: 'throwing getOwnPropertyDescriptor Proxy (sync)',
        makeValue: () => throwingGetOwnPropDescProxy,
        rawWriteReturn: true,
      },
      {
        label: 'accessor then getter throwing (sync)',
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
        expectedPattern: /then method threw/,
      },
    ];

    for (const c of cases) {
      const { client, ops } = makeMockClient(
        op => {
          if (op.op === 'insert') {
            return c.makeValue();
          }
          return c.rawWriteReturn
            ? { data: null, error: null, status: 204 }
            : { data: null, error: null, status: 204 };
        },
        { rawWriteReturn: c.rawWriteReturn }
      );
      await assert.rejects(
        () => runProductPointsJob(client, { apply: true, now: NOW }),
        c.expectedPattern ?? /product_points insert for /,
        `expected insert case "${c.label}" to reject`
      );
      assert.equal(
        ops.filter(o => o.op === 'delete').length,
        0,
        `insert failure "${c.label}" must NEVER call delete`
      );
    }
  });

  it('fails closed on delete for error-less non-2xx/205, malformed, Proxy, throwing-getter, and falsy-error envelopes without proceeding to later chunks or masters', async () => {
    const deleteCases: Array<{
      label: string;
      makeValue: () => unknown;
      rawWriteReturn?: boolean;
    }> = [
      { label: 'HTTP 0', makeValue: () => ({ data: null, error: null, status: 0 }) },
      { label: 'HTTP -0', makeValue: () => ({ data: null, error: null, status: -0 }) },
      { label: 'HTTP 100', makeValue: () => ({ data: null, error: null, status: 100 }) },
      { label: 'HTTP 205', makeValue: () => ({ data: null, error: null, status: 205 }) },
      { label: 'HTTP 302', makeValue: () => ({ data: null, error: null, status: 302 }) },
      { label: 'HTTP 401', makeValue: () => ({ data: null, error: null, status: 401 }) },
      { label: 'HTTP 403', makeValue: () => ({ data: null, error: null, status: 403 }) },
      { label: 'HTTP 404', makeValue: () => ({ data: null, error: null, status: 404 }) },
      { label: 'HTTP 429', makeValue: () => ({ data: null, error: null, status: 429 }) },
      { label: 'HTTP 500', makeValue: () => ({ data: null, error: null, status: 500 }) },
      { label: 'HTTP 503', makeValue: () => ({ data: null, error: null, status: 503 }) },
      { label: 'status float', makeValue: () => ({ data: null, error: null, status: 204.5 }) },
      { label: 'status string', makeValue: () => ({ data: null, error: null, status: '204' }) },
      {
        label: 'HTTP 200 with empty array data: []',
        makeValue: () => ({ data: [], error: null, status: 200 }),
      },
      {
        label: 'HTTP 200 with non-array data',
        makeValue: () => ({ data: 'deleted', error: null, status: 200 }),
      },
      {
        label: 'HTTP 204 with unexpected payload',
        makeValue: () => ({ data: [{ id: 'old-1' }], error: null, status: 204 }),
      },
      { label: 'empty {}', makeValue: () => ({}) },
      { label: 'null', makeValue: () => null },
      { label: 'array', makeValue: () => [] },
      { label: 'class instance', makeValue: () => new CustomEnvelope() },
      { label: 'falsy error ""', makeValue: () => ({ data: null, error: '' }) },
      { label: 'falsy error 0', makeValue: () => ({ data: null, error: 0 }) },
      { label: 'falsy error false', makeValue: () => ({ data: null, error: false }) },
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

    for (const c of deleteCases) {
      // 200 old rows on MASTER_ONE => 2 delete chunks (150 + 50), plus MASTER_TWO.
      // Failing on the first delete chunk must abort before chunk 2 and before MASTER_TWO.
      const { client, ops } = makeMockClient(
        op => {
          if (op.op === 'delete') {
            return c.makeValue();
          }
          return { data: null, error: null, status: 201 };
        },
        { twoMasters: true, oldRowCount: 200, rawWriteReturn: c.rawWriteReturn }
      );
      await assert.rejects(
        () => runProductPointsJob(client, { apply: true, now: NOW }),
        /product_points delete for /,
        `expected delete case "${c.label}" to reject`
      );
      assert.equal(
        ops.filter(o => o.op === 'insert').length,
        1,
        `delete failure "${c.label}" must abort before processing MASTER_TWO`
      );
      assert.equal(
        ops.filter(o => o.op === 'delete').length,
        1,
        `delete failure "${c.label}" must abort before chunk 2`
      );
    }
  });

  it('rejects empty {} even when Object.prototype is polluted with error/data/status', async () => {
    await withPollutedObjectPrototype(
      {
        error: null,
        data: null,
        status: 200,
      },
      async () => {
        const { client, ops } = makeMockClient(op => {
          if (op.op === 'insert') return {};
          return { error: null };
        });
        await assert.rejects(
          () => runProductPointsJob(client, { apply: true, now: NOW }),
          /product_points insert for .*: PostgREST returned an empty response envelope/
        );
        assert.equal(ops.filter(o => o.op === 'delete').length, 0);
      }
    );
  });

  it('fails closed with real @supabase/supabase-js client when POST returns 503/429/205 or 404 JSON/text/[] without calling DELETE', async () => {
    const tables = makeFixtureTables();

    const failResponses: Array<{ label: string; makeResponse: () => Response }> = [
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

    for (const { label, makeResponse } of failResponses) {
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
            const data = tables[tableName as keyof typeof tables] ?? [];
            return new Response(JSON.stringify(data), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      await assert.rejects(
        () =>
          runProductPointsJob(realClient as unknown as RateSupabaseClient, {
            apply: true,
            now: NOW,
          }),
        /product_points insert for /,
        `expected real supabase client POST ${label} to fail closed`
      );
      assert.deepEqual(
        seenWriteMethods,
        ['POST'],
        `real supabase client POST ${label} must NEVER call DELETE`
      );
    }

    // Real client DELETE receiving 404 with JSON array `[]` also fails closed.
    const seenDeleteMethods: string[] = [];
    const realDeleteFailClient = createClient('https://example.supabase.co', 'anon-test-key', {
      auth: { autoRefreshToken: false, persistSession: false },
      global: {
        fetch: async (input, init) => {
          const reqUrl = typeof input === 'string' ? input : (input as Request).url;
          const parsedUrl = new URL(reqUrl);
          const tableName = parsedUrl.pathname.split('/').pop() ?? '';
          const method = (init?.method ?? 'GET').toUpperCase();
          if (method === 'POST') {
            seenDeleteMethods.push(method);
            return new Response(null, { status: 201 });
          }
          if (method === 'DELETE') {
            seenDeleteMethods.push(method);
            return new Response('[]', {
              status: 404,
              headers: { 'content-type': 'application/json' },
            });
          }
          const idParams = parsedUrl.searchParams.getAll('id');
          if (idParams.some(v => v.startsWith('gt.'))) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          const data = tables[tableName as keyof typeof tables] ?? [];
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    }).schema('rate');

    await assert.rejects(
      () =>
        runProductPointsJob(realDeleteFailClient as unknown as RateSupabaseClient, {
          apply: true,
          now: NOW,
        }),
      /product_points delete for /
    );
    assert.deepEqual(seenDeleteMethods, ['POST', 'DELETE']);
  });
});

describe('product-points Wave 148 CLI auth envelope validation (#5377)', () => {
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
        label: 'falsy error false',
        value: { data: { session: {}, user: { role: 'rate_worker' } }, error: false },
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

    // Prototype pollution cannot forge session, user, or role.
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
