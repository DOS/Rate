/**
 * Hardening tests for DOS/Rate#2932: prototype pollution, sparse arrays,
 * non-plain objects, throwing getters, unsafe keys, numeric bounds,
 * and class-based SupabaseClient / PostgrestClient compatibility in product-points-ai.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  isMasterDueForAiPoints,
  parseProductPointsAiArgs,
  runProductPointsAiJob,
  type StoredProductPointRow,
} from '../jobs/product-points-ai.js';
import type { BatchRequest, BatchResult, ReviewAiClient } from '../jobs/review-ai-points.js';
import type { RateSupabaseClient } from '../types.js';

const NOW = new Date('2026-11-14T10:00:00.000Z');
const M_DUE = '11111111-1111-4111-8111-111111111111';
const M_STALE = '33333333-3333-4333-8333-333333333333';
const INSERTED_UUID_1 = '99999999-9999-4999-8999-000000000001';

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  if (Object.hasOwn(objectEntries, 'then')) {
    throw new Error('Never define "then" on Object.prototype across await/node:test.');
  }
  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    prevObj.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  for (const key of Reflect.ownKeys(arrayEntries)) {
    prevArr.set(key, Object.getOwnPropertyDescriptor(Array.prototype, key));
  }

  const toSafeDescriptor = (raw: unknown): PropertyDescriptor => {
    const d = Object.create(null) as PropertyDescriptor;
    if (
      raw &&
      typeof raw === 'object' &&
      (Object.hasOwn(raw, 'value') || Object.hasOwn(raw, 'get') || Object.hasOwn(raw, 'set'))
    ) {
      const src = raw as PropertyDescriptor;
      if (Object.hasOwn(src, 'configurable')) d.configurable = src.configurable;
      if (Object.hasOwn(src, 'enumerable')) d.enumerable = src.enumerable;
      if (Object.hasOwn(src, 'writable')) d.writable = src.writable;
      if (Object.hasOwn(src, 'value')) d.value = src.value;
      if (Object.hasOwn(src, 'get')) d.get = src.get;
      if (Object.hasOwn(src, 'set')) d.set = src.set;
      return d;
    }
    d.value = raw;
    d.configurable = true;
    d.writable = true;
    return d;
  };

  try {
    for (const [key, raw] of Object.entries(arrayEntries)) {
      Object.defineProperty(Array.prototype, key, toSafeDescriptor(raw));
    }
    for (const [key, raw] of Object.entries(objectEntries)) {
      Object.defineProperty(Object.prototype, key, toSafeDescriptor(raw));
    }
    return await fn();
  } finally {
    for (const key of prevObj.keys()) {
      const prev = prevObj.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
    for (const key of prevArr.keys()) {
      const prev = prevArr.get(key);
      if (prev) {
        Object.defineProperty(Array.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Array.prototype, key);
      }
    }
  }
}

function withThrowingGetter<T extends object>(target: T, key: string | number): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${String(key)} exploded`);
    },
  });
  return target;
}

class CustomRow {
  updated_at = '2026-11-14T12:00:00.000Z';
  id = 'custom-id';
  master_id = M_DUE;
  method = 'code';
}

class ClassBasedFilterBuilder {
  private rows: Record<string, unknown>[];
  private readonly mode: 'select' | 'insert' | 'delete';
  private readonly insertedPayloads: Record<string, unknown>[];
  private readonly onInsert?: (payload: Record<string, unknown>[]) => Record<string, unknown>[];
  private readonly onDelete?: (ids: string[]) => void;

  constructor(
    rows: Record<string, unknown>[],
    mode: 'select' | 'insert' | 'delete' = 'select',
    insertedPayloads: Record<string, unknown>[] = [],
    onInsert?: (payload: Record<string, unknown>[]) => Record<string, unknown>[],
    onDelete?: (ids: string[]) => void
  ) {
    this.rows = rows;
    this.mode = mode;
    this.insertedPayloads = insertedPayloads;
    this.onInsert = onInsert;
    this.onDelete = onDelete;
  }

  select(_cols?: string): ClassBasedFilterBuilder {
    if (this.mode === 'insert') {
      return new ClassBasedFilterBuilder(
        this.insertedPayloads.map(r => ({ id: r.id })),
        'insert',
        this.insertedPayloads,
        this.onInsert,
        this.onDelete
      );
    }
    return this;
  }

  eq(col: string, val: unknown): ClassBasedFilterBuilder {
    this.rows = this.rows.filter(r => r && typeof r === 'object' && r[col] === val);
    return this;
  }

  in(col: string, vals: readonly unknown[]): ClassBasedFilterBuilder {
    if (this.mode === 'delete' && col === 'id' && this.onDelete) {
      this.onDelete(vals.filter((v): v is string => typeof v === 'string'));
      return this;
    }
    this.rows = this.rows.filter(r => r && typeof r === 'object' && vals.includes(r[col]));
    return this;
  }

  gt(col: string, val: string): ClassBasedFilterBuilder {
    this.rows = this.rows.filter(r => r && typeof r === 'object' && String(r[col] ?? '') > val);
    return this;
  }

  order(col: string): ClassBasedFilterBuilder {
    this.rows = [...this.rows].sort((a, b) => {
      const av = a && typeof a === 'object' ? String(a[col] ?? '') : '';
      const bv = b && typeof b === 'object' ? String(b[col] ?? '') : '';
      return av < bv ? -1 : av > bv ? 1 : 0;
    });
    return this;
  }

  limit(n: number): Promise<{ data: unknown; error: unknown }> {
    return Promise.resolve({ data: this.rows.slice(0, Math.min(n, 1000)), error: null });
  }

  then<TResult1 = { data: unknown; error: null }, TResult2 = never>(
    onfulfilled?:
      ((value: { data: unknown; error: null }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    const res =
      this.mode === 'insert' ? { data: this.rows, error: null } : { data: null, error: null };
    return Promise.resolve(res).then(onfulfilled, onrejected);
  }
}

class ClassBasedQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly rows: Record<string, unknown>[],
    private readonly onInsert: (
      table: string,
      payload: Record<string, unknown>[]
    ) => Record<string, unknown>[],
    private readonly onDelete: (table: string, ids: string[]) => void
  ) {}

  select(cols?: string): ClassBasedFilterBuilder {
    return new ClassBasedFilterBuilder([...this.rows]).select(cols);
  }

  insert(payload: Record<string, unknown>[]): ClassBasedFilterBuilder {
    const created = this.onInsert(this.table, payload);
    return new ClassBasedFilterBuilder(created, 'insert', created);
  }

  delete(): ClassBasedFilterBuilder {
    return new ClassBasedFilterBuilder([], 'delete', [], undefined, ids =>
      this.onDelete(this.table, ids)
    );
  }
}

class ClassBasedSupabaseClient {
  public readonly inserts: Record<string, unknown>[][] = [];
  public readonly deletes: string[][] = [];

  constructor(private readonly tables: Record<string, Record<string, unknown>[]>) {}

  from(table: string): ClassBasedQueryBuilder {
    const rows = this.tables[table] ?? [];
    return new ClassBasedQueryBuilder(
      table,
      rows,
      (tbl, payload) => {
        this.inserts.push(payload);
        const created = payload.map((item, idx) => ({
          ...item,
          id:
            idx === 0
              ? INSERTED_UUID_1
              : `99999999-9999-4999-8999-${String(idx + 1).padStart(12, '0')}`,
        }));
        if (tbl === 'product_points') {
          rows.push(...created);
        }
        return created;
      },
      (tbl, ids) => {
        this.deletes.push(ids);
        if (tbl === 'product_points') {
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (ids.includes(String(rows[i]?.id ?? ''))) {
              rows.splice(i, 1);
            }
          }
        }
      }
    );
  }
}

class ClassBasedAiClient implements ReviewAiClient {
  private readonly batchPrefix: string;
  public statusCalls = 0;

  constructor(batchPrefix: string) {
    this.batchPrefix = batchPrefix;
  }

  async createBatch(_requests: BatchRequest[]): Promise<{ id: string }> {
    return { id: `${this.batchPrefix}-1` };
  }

  async batchStatus(_id: string): Promise<'in_progress' | 'canceling' | 'ended'> {
    this.statusCalls += 1;
    return 'ended';
  }

  async *results(_id: string): AsyncIterable<BatchResult> {
    yield {
      custom_id: M_DUE,
      result: {
        type: 'succeeded',
        message: {
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                groups: [{ cluster_keys: ['battery:pro:rp-1'], sentence: 'Pin trau dung ben lau' }],
                verdict: 'Pin trau dung ben lau',
              }),
            },
          ],
          usage: {},
        },
      },
    };
  }

  async cancelBatch(_id: string): Promise<void> {}
}

test('parseProductPointsAiArgs rejects non-array, sparse argv, non-strings, control chars, throwing getters, and invalid bounds', async () => {
  for (const nonArray of [null, undefined, 42, '--apply', {}, new Map(), new Set()]) {
    assert.throws(
      () => parseProductPointsAiArgs(nonArray as unknown as readonly string[], {}),
      /CLI arguments must be an array\./
    );
  }

  const sparse = new Array<string>(2);
  sparse[1] = '--apply';
  assert.throws(() => parseProductPointsAiArgs(sparse, {}), /must not be sparse/);

  const sparseTail = ['--apply'];
  sparseTail.length = 3;
  assert.throws(() => parseProductPointsAiArgs(sparseTail, {}), /must not be sparse/);

  await withPollutedPrototypes(
    { PRODUCT_POINTS_HIDE_AI: 'true' },
    { 0: '--apply', 1: '--force' },
    () => {
      const holeOnly = new Array<string>(1);
      assert.throws(() => parseProductPointsAiArgs(holeOnly, {}), /must not be sparse/);

      // Polluted Object.prototype.PRODUCT_POINTS_HIDE_AI must be ignored for {} and non-plain env.
      assert.equal(parseProductPointsAiArgs([], {}).hideAiLines, false);
      assert.equal(
        parseProductPointsAiArgs([], new Map() as unknown as Record<string, string | undefined>)
          .hideAiLines,
        false
      );
    }
  );

  for (const badElem of [123, null, undefined, {}, ['--apply'], true, Symbol('arg')]) {
    assert.throws(
      () => parseProductPointsAiArgs([badElem as unknown as string], {}),
      /CLI arguments must be strings\./
    );
  }

  for (const controlArg of [
    '--apply\u0000',
    '--master\n',
    `\u001b--force`,
    `--master=${M_DUE}\r`,
    '--wait-minutes=10\t',
  ]) {
    assert.throws(
      () => parseProductPointsAiArgs([controlArg], {}),
      /must not contain control characters/
    );
  }

  const getterArgv: string[] = ['ok'];
  withThrowingGetter(getterArgv, 0);
  assert.throws(() => parseProductPointsAiArgs(getterArgv, {}), /could not be read/);

  const throwingEnv = withThrowingGetter(
    {} as Record<string, string | undefined>,
    'PRODUCT_POINTS_HIDE_AI'
  );
  assert.throws(
    () => parseProductPointsAiArgs([], throwingEnv),
    /PRODUCT_POINTS_HIDE_AI could not be read/
  );

  assert.throws(
    () => parseProductPointsAiArgs([], { PRODUCT_POINTS_HIDE_AI: 'true\u0000' }),
    /must not contain control characters/
  );
  assert.throws(
    () => parseProductPointsAiArgs([], { PRODUCT_POINTS_HIDE_AI: 123 as unknown as string }),
    /must be true or false/
  );

  for (const badWait of [
    'NaN',
    'Infinity',
    '-Infinity',
    '0',
    '-1',
    '-10',
    '1.5',
    '1e2',
    '1441',
    '9999999999999999999999',
  ]) {
    assert.throws(
      () => parseProductPointsAiArgs([`--wait-minutes=${badWait}`], {}),
      /positive whole number between 1 and 1440/
    );
    assert.throws(
      () => parseProductPointsAiArgs(['--wait-minutes', badWait], {}),
      /positive (?:whole number between 1 and 1440|integer)/
    );
  }

  // Null-prototype env works normally.
  const nullProtoEnv = Object.assign(Object.create(null) as Record<string, string>, {
    PRODUCT_POINTS_HIDE_AI: 'true',
  });
  assert.equal(parseProductPointsAiArgs([], nullProtoEnv).hideAiLines, true);
});

test('isMasterDueForAiPoints guards non-plain inputs, prototype pollution, sparse arrays, throwing getters, and invalid timestamps', async () => {
  const validCode: Pick<StoredProductPointRow, 'updated_at'>[] = [
    { updated_at: '2026-11-14T10:00:00.000Z' },
  ];
  const newerAi: Pick<StoredProductPointRow, 'updated_at'>[] = [
    { updated_at: '2026-11-14T11:00:00.000Z' },
  ];
  const olderAi: Pick<StoredProductPointRow, 'updated_at'>[] = [
    { updated_at: '2026-11-14T09:00:00.000Z' },
  ];

  // Non-array inputs fail safely.
  assert.equal(isMasterDueForAiPoints(null as unknown as [], olderAi), false);
  assert.equal(
    isMasterDueForAiPoints({ length: 1, 0: validCode[0] } as unknown as [], olderAi),
    false
  );
  assert.equal(isMasterDueForAiPoints(validCode, null as unknown as []), true);

  // Non-plain rows are ignored.
  for (const badRow of [
    null,
    undefined,
    42,
    '2026-11-14T12:00:00Z',
    [],
    new Date(),
    new Map(),
    new CustomRow(),
  ]) {
    assert.equal(
      isMasterDueForAiPoints([badRow as unknown as StoredProductPointRow], olderAi, true),
      false
    );
  }

  // Invalid timestamps (NaN, Infinity, control chars, non-strings) are ignored.
  for (const badTs of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    'NaN',
    'Infinity',
    'not-a-date',
    '',
    '   ',
    '2026-11-14T10:00:00.000Z\u0000',
    { toString: () => '2026-11-14T12:00:00.000Z' },
  ]) {
    assert.equal(
      isMasterDueForAiPoints([{ updated_at: badTs as unknown as string }], olderAi, false),
      false
    );
  }

  // Invalid AI timestamp is ignored; if no valid AI timestamps remain, master is due.
  assert.equal(isMasterDueForAiPoints(validCode, [{ updated_at: 'NaN' }], false), true);
  assert.equal(
    isMasterDueForAiPoints(validCode, [newerAi[0]!, { updated_at: 'Infinity' }], false),
    false
  );

  // Prototype pollution and sparse holes must not leak updated_at.
  await withPollutedPrototypes(
    { updated_at: '2099-01-01T00:00:00.000Z' },
    { 0: { updated_at: '2099-01-01T00:00:00.000Z' } },
    () => {
      const sparseCode = new Array<Pick<StoredProductPointRow, 'updated_at'>>(1);
      assert.equal(isMasterDueForAiPoints(sparseCode, newerAi, false), false);
      assert.equal(isMasterDueForAiPoints([{} as StoredProductPointRow], newerAi, false), false);
      assert.equal(isMasterDueForAiPoints(validCode, [{} as StoredProductPointRow], false), true);

      const sparseAi = new Array<Pick<StoredProductPointRow, 'updated_at'>>(2);
      sparseAi[1] = newerAi[0]!;
      assert.equal(isMasterDueForAiPoints(validCode, sparseAi, false), false);
    }
  );

  // Throwing getters on row or array index do not crash.
  const throwingCodeRow = withThrowingGetter({} as Record<string, unknown>, 'updated_at');
  assert.equal(
    isMasterDueForAiPoints([throwingCodeRow as unknown as StoredProductPointRow], newerAi, true),
    false
  );
  const throwingIndexArr: Pick<StoredProductPointRow, 'updated_at'>[] = [validCode[0]!];
  withThrowingGetter(throwingIndexArr, 0);
  assert.equal(isMasterDueForAiPoints(throwingIndexArr, olderAi, false), false);

  // Null-prototype records work properly.
  const nullProtoCode = Object.assign(Object.create(null) as Record<string, unknown>, {
    updated_at: '2026-11-14T12:00:00.000Z',
  }) as Pick<StoredProductPointRow, 'updated_at'>;
  assert.equal(isMasterDueForAiPoints([nullProtoCode], newerAi, false), true);
  assert.equal(isMasterDueForAiPoints([validCode[0]!], [nullProtoCode], false), false);
});

test('runProductPointsAiJob rejects non-plain options, throwing getters, unsafe bounds, and polluted dependencies', async () => {
  const emptyClient = new ClassBasedSupabaseClient({});

  for (const badOptions of [null, 'bad', 42, [], new Date(), new Map(), new CustomRow()]) {
    await assert.rejects(
      () =>
        runProductPointsAiJob(
          emptyClient as unknown as RateSupabaseClient,
          badOptions as unknown as Record<string, unknown>
        ),
      /options must be a plain object/
    );
  }

  for (const badClient of [null, undefined, 'client', 42, [], new Date(), new Map(), {}]) {
    await assert.rejects(
      () => runProductPointsAiJob(badClient as unknown as RateSupabaseClient, {}),
      /\.from\(\) method is required/
    );
  }

  // Invalid waitMinutes and invalid now Date fail closed before DB reads.
  for (const badWait of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -5,
    1441,
    '30',
  ]) {
    await assert.rejects(
      () =>
        runProductPointsAiJob(emptyClient as unknown as RateSupabaseClient, {
          waitMinutes: badWait as unknown as number,
        }),
      /waitMinutes must be a positive finite number/
    );
  }

  for (const badNow of [new Date('invalid'), '2026-11-14T00:00:00Z', 123, {}]) {
    await assert.rejects(
      () =>
        runProductPointsAiJob(emptyClient as unknown as RateSupabaseClient, {
          now: badNow as unknown as Date,
        }),
      /options\.now must be a valid Date/
    );
  }

  await assert.rejects(
    () =>
      runProductPointsAiJob(emptyClient as unknown as RateSupabaseClient, {
        model: 'invalid-model' as unknown as never,
      }),
    /Unsupported options\.model/
  );

  await assert.rejects(
    () =>
      runProductPointsAiJob(emptyClient as unknown as RateSupabaseClient, {
        pollWait: 'not-a-fn' as unknown as () => Promise<void>,
      }),
    /pollWait must be a function/
  );

  // Throwing getters on options fail cleanly.
  for (const key of [
    'apply',
    'force',
    'now',
    'masterId',
    'model',
    'hideAiLines',
    'waitMinutes',
    'aiClient',
    'pollWait',
  ]) {
    const opts = withThrowingGetter({} as Record<string, unknown>, key);
    await assert.rejects(
      () => runProductPointsAiJob(emptyClient as unknown as RateSupabaseClient, opts),
      /could not be read/
    );
  }

  // Polluted Object.prototype options and aiClient methods are ignored.
  await withPollutedPrototypes(
    {
      apply: true,
      force: true,
      masterId: 'not-a-uuid',
      waitMinutes: Number.NaN,
      model: 'polluted',
      createBatch: async () => ({ id: 'polluted-batch' }),
      batchStatus: async () => 'ended',
      results: async function* () {},
      cancelBatch: async () => {},
      from: () => ({}),
    },
    {},
    async () => {
      // Plain {} options ignores polluted Object.prototype.apply/masterId/waitMinutes.
      const res = await runProductPointsAiJob(emptyClient as unknown as RateSupabaseClient, {});
      assert.equal(res.apply, false);
      assert.equal(res.dueMasters, 0);

      // Plain {} aiClient cannot invoke Object.prototype batch methods.
      await assert.rejects(
        () =>
          runProductPointsAiJob(emptyClient as unknown as RateSupabaseClient, {
            aiClient: {} as unknown as ReviewAiClient,
          }),
        /aiClient is missing required batch methods/
      );

      // Accessor getter for supabase.from is rejected by resolveObjectMethod.
      const getterSupabase = withThrowingGetter({} as Record<string, unknown>, 'from');
      await assert.rejects(
        () => runProductPointsAiJob(getterSupabase as unknown as RateSupabaseClient, {}),
        /\.from\(\) method is required/
      );
    }
  );
});

test('runProductPointsAiJob works with class-based SupabaseClient + AI client under prototype pollution and sanitizes sparse/malformed rows', async () => {
  const sparseReviews = new Array<Record<string, unknown>>(4);
  sparseReviews[1] = {
    id: 'rev-1',
    product_id: 'prod-1',
    origin: 'crawl',
    reviewer_type: 'buyer',
    helpfulness_weight: 1,
    created_at: '2026-11-11T00:00:00Z',
    platform_created_at: '2026-11-11T00:00:00Z',
    review_flags: [{ include_in_rating: true, verdict: 'clean' }],
  };
  sparseReviews[2] = {
    id: 'rev-2',
    product_id: 'prod-1',
    origin: 'crawl',
    reviewer_type: 'buyer',
    helpfulness_weight: '1',
    created_at: '2026-11-12T00:00:00Z',
    platform_created_at: '2026-11-12T00:00:00Z',
    review_flags: { include_in_rating: true, verdict: 'clean' },
  };
  // Malformed NaN / Infinity weights must resolve to 0 and not poison support sums.
  sparseReviews[3] = {
    id: 'rev-nan',
    product_id: 'prod-1',
    origin: 'crawl',
    reviewer_type: 'buyer',
    helpfulness_weight: Number.NaN,
    created_at: '2026-11-12T00:00:00Z',
    platform_created_at: '2026-11-12T00:00:00Z',
    review_flags: { include_in_rating: true, verdict: 'clean' },
  };

  const throwingPointRow = withThrowingGetter(
    { id: 'rp-throw', review_id: 'rev-1', kind: 'pro', body: 'ok' } as Record<string, unknown>,
    'method'
  );

  const tables: Record<string, Record<string, unknown>[]> = {
    product_points: [
      {
        id: 'code-1',
        master_id: M_DUE,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'pin trau dung lau',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-11-10T00:00:00Z',
        last_seen: '2026-11-12T00:00:00Z',
        method: 'code',
        updated_at: '2026-11-14T09:00:00Z',
      },
      {
        id: 'ai-stale',
        master_id: M_STALE,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'Pin cu',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-11-01T00:00:00Z',
        last_seen: '2026-11-02T00:00:00Z',
        method: 'ai',
        updated_at: '2026-11-03T09:00:00Z',
      },
      // Unsafe master_id and non-plain objects must be filtered out.
      {
        id: 'unsafe-proto-row',
        master_id: '__proto__',
        method: 'code',
        updated_at: '2026-11-14T09:00:00Z',
      },
      {
        id: 'unsafe-ctor-row',
        master_id: 'constructor',
        method: 'ai',
        updated_at: '2026-11-14T09:00:00Z',
      },
      new Date() as unknown as Record<string, unknown>,
      null as unknown as Record<string, unknown>,
    ],
    master_products: [{ id: M_DUE, category_id: 'cat-1' }],
    categories: [{ id: 'cat-1', slug: 'smartphones' }],
    products: [{ id: 'prod-1', cluster_id: M_DUE, origin: 'crawl' }],
    reviews: sparseReviews,
    review_points: [
      {
        id: 'rp-1',
        review_id: 'rev-1',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'pin trau dung lau',
        method: 'writer',
      },
      {
        id: 'rp-2',
        review_id: 'rev-2',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'pin trau dung lau',
        method: 'writer',
      },
      throwingPointRow,
    ],
  };

  const classSupabase = new ClassBasedSupabaseClient(tables);
  const classAi = new ClassBasedAiClient('class-batch');

  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from invoked');
      },
      delete: () => {
        throw new Error('polluted Object.prototype.delete invoked');
      },
      insert: () => {
        throw new Error('polluted Object.prototype.insert invoked');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select invoked');
      },
      in: () => {
        throw new Error('polluted Object.prototype.in invoked');
      },
      data: [{ id: 'polluted-id' }],
      error: { message: 'polluted error' },
      method: 'ai',
      origin: 'crawl',
      custom_id: '__proto__',
      stop_reason: 'end_turn',
    },
    {
      0: {
        id: 'polluted-arr-row',
        master_id: M_DUE,
        method: 'ai',
        updated_at: '2099-01-01T00:00:00Z',
      },
    },
    async () => {
      const result = await runProductPointsAiJob(
        classSupabase as unknown as RateSupabaseClient,
        Object.assign(Object.create(null) as Record<string, unknown>, {
          apply: true,
          now: NOW,
          aiClient: classAi,
        })
      );

      assert.equal(result.apply, true);
      assert.equal(result.dueMasters, 1);
      assert.equal(result.staleClearedMasters, 1);
      assert.equal(result.inserted, 1);
      assert.equal(result.deleted, 1);
      assert.equal(classAi.statusCalls, 1);
      assert.equal(Object.hasOwn(result.verdicts, '__proto__'), false);
      assert.equal(Object.hasOwn(result.verdicts, 'constructor'), false);
      assert.match(result.verdicts[M_DUE] ?? '', /Tóm tắt từ 2 review$/);
      assert.deepEqual(classSupabase.deletes, [['ai-stale']]);
      assert.equal(classSupabase.inserts.length, 1);
    }
  );
});

test('runProductPointsAiJob works with real @supabase/supabase-js createClient().schema("rate") instance', async () => {
  const seenRequests: Array<{ method: string; pathname: string }> = [];
  const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: async (input, init) => {
        const reqUrl = new URL(typeof input === 'string' ? input : (input as Request).url);
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        seenRequests.push({ method, pathname: reqUrl.pathname });
        assert.equal(reqUrl.protocol, 'https:');

        let body: unknown = [];
        if (
          method === 'GET' &&
          reqUrl.pathname.endsWith('/product_points') &&
          seenRequests.length === 1
        ) {
          body = [
            {
              id: 'ai-stale-real',
              master_id: M_STALE,
              criterion_key: 'battery',
              kind: 'pro',
              label: 'Pin cu',
              support: 2,
              reviewer_count: 2,
              has_expert: false,
              first_seen: '2026-11-01T00:00:00Z',
              last_seen: '2026-11-02T00:00:00Z',
              method: 'ai',
              updated_at: '2026-11-03T09:00:00Z',
            },
          ];
        }
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  }).schema('rate');

  const res = await runProductPointsAiJob(realClient as unknown as RateSupabaseClient, {
    apply: true,
    now: NOW,
  });

  assert.equal(res.staleClearedMasters, 1);
  assert.equal(res.deleted, 1);
  assert.equal(res.dueMasters, 0);
  assert.ok(
    seenRequests.some(r => r.method === 'DELETE' && r.pathname.endsWith('/product_points'))
  );
});
