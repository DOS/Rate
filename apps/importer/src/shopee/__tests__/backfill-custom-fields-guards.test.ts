import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import type { GapListing } from '../custom-field-gap.js';
import {
  MIN_SPEC_ROWS,
  applyPlanned,
  countSpecRows,
  parseBackfillCustomFieldsArgs,
  planBackfill,
  runBackfillCustomFields,
  runBackfillCustomFieldsCli,
  runBackfillCustomFieldsWith,
  summarizeByCategory,
  updateMasterIfUnchanged,
  type MasterRow,
  type MasterWriter,
  type PlannedMaster,
} from '../jobs/backfill-custom-fields.js';
import type { RateSupabaseClient } from '../types.js';

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    if (key === 'then') {
      throw new Error('Never define Object.prototype.then across async/node:test execution');
    }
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

function withThrowingGetter<T extends object>(target: T, key: string): T {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.enumerable = true;
  desc.configurable = true;
  desc.get = () => {
    throw new Error(`getter ${key} exploded`);
  };
  Object.defineProperty(target, key, desc);
  return target;
}

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

interface QueryOperation {
  op: 'select' | 'update';
  table: string;
  columns?: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  limitN?: number;
  payload?: unknown;
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;
  private limitN?: number;

  constructor(
    private readonly op: 'select' | 'update',
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    private readonly columns?: string,
    filters: Array<[string, string, unknown]> = [],
    private readonly payload?: unknown,
    orderCol?: string,
    limitN?: number
  ) {
    this.filters = [...filters];
    this.orderCol = orderCol;
    this.limitN = limitN;
  }

  private next(opName: string, col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.columns,
      [...this.filters, [opName, col, val]],
      this.payload,
      this.orderCol,
      this.limitN
    );
  }

  eq(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('eq', col, val);
  }

  in(col: string, vals: unknown[]): MockClassFilterBuilder {
    return this.next('in', col, vals);
  }

  is(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('is', col, val);
  }

  gt(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('gt', col, val);
  }

  order(col: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.columns,
      this.filters,
      this.payload,
      col,
      this.limitN
    );
  }

  limit(n: number): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.columns,
      this.filters,
      this.payload,
      this.orderCol,
      n
    );
  }

  select(columns: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      columns,
      this.filters,
      this.payload,
      this.orderCol,
      this.limitN
    );
  }

  then<TResult1 = { data?: unknown; error?: unknown }, TResult2 = never>(
    onFulfilled?:
      ((value: { data?: unknown; error?: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        columns: this.columns,
        filters: this.filters,
        orderCol: this.orderCol,
        limitN: this.limitN,
        payload: this.payload,
      })
    ).then(onFulfilled, onRejected);
  }
}

class MockClassQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown }
  ) {}

  select(columns: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder('select', this.table, this.handler, columns);
  }

  update(payload: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder('update', this.table, this.handler, undefined, [], payload);
  }
}

class MockClassSupabaseClient {
  public readonly ops: QueryOperation[] = [];

  constructor(
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown }
  ) {}

  from(table: string): MockClassQueryBuilder {
    return new MockClassQueryBuilder(table, op => {
      this.ops.push(op);
      return this.handler(op);
    });
  }
}

function makeMaster(id: string, model_key: string, overrides: Partial<MasterRow> = {}): MasterRow {
  return {
    id,
    model_key,
    name: model_key,
    categorySlug: 'cosmetics',
    specifications: {},
    metadata: {},
    ...overrides,
  };
}

test('parseBackfillCustomFieldsArgs guards non-array, sparse, oversized, throwing-getter, control-char, and unsafe keys', async () => {
  await withPollutedPrototypes(
    {
      apply: true,
      only: ['polluted:key:1'],
      expect: 99,
    },
    {
      0: '--apply',
    },
    () => {
      assert.deepEqual(parseBackfillCustomFieldsArgs([]), { apply: false });
      assert.deepEqual(
        parseBackfillCustomFieldsArgs(['--apply', '--expect', '3', '--only', 'a,b,a']),
        { apply: true, only: ['a', 'b'], expect: 3 }
      );

      assert.throws(() => parseBackfillCustomFieldsArgs(null as unknown as string[]), /array/);
      assert.throws(() => parseBackfillCustomFieldsArgs(undefined as unknown as string[]), /array/);
      assert.throws(
        () => parseBackfillCustomFieldsArgs({ 0: '--apply', length: 1 } as unknown as string[]),
        /array/
      );

      const sparse = new Array<string>(2);
      sparse[1] = '--apply';
      assert.throws(() => parseBackfillCustomFieldsArgs(sparse), /sparse/);

      const huge = new Array<string>(50_001);
      assert.throws(() => parseBackfillCustomFieldsArgs(huge), /bounds/);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(
        () => parseBackfillCustomFieldsArgs(throwingLengthProxy as unknown as string[]),
        /length/
      );

      const throwingItem = withThrowingGetter(['--apply'] as string[], '0');
      assert.throws(() => parseBackfillCustomFieldsArgs(throwingItem), /could not be read/);

      assert.throws(
        () => parseBackfillCustomFieldsArgs([123 as unknown as string]),
        /must be a string/
      );
      assert.throws(
        () => parseBackfillCustomFieldsArgs(['--only', 'a\u0000b']),
        /invalid characters/
      );
      assert.throws(
        () => parseBackfillCustomFieldsArgs(['--only', 'x'.repeat(65_537)]),
        /length bounds/
      );
      assert.throws(
        () => parseBackfillCustomFieldsArgs(['--only', '__proto__,valid-key']),
        /model_keys/
      );
      assert.throws(() => parseBackfillCustomFieldsArgs(['--only', 'constructor']), /model_keys/);
    }
  );
});

test('countSpecRows guards prototype pollution, non-plain objects, throwing getters, sparse arrays, and unsafe keys', async () => {
  await withPollutedPrototypes(
    {
      custom_fields: { product_form: 'gel', skin_type: 'oily', origin_country: 'Vietnam' },
      display: { size: '6.1 inch' },
      pollutedLeaf: 'should-not-count',
    },
    {
      0: 'polluted-array-item',
    },
    () => {
      assert.equal(countSpecRows(null), 0);
      assert.equal(countSpecRows('string'), 0);
      assert.equal(countSpecRows(new Date()), 0);
      assert.equal(countSpecRows(new Map([['a', '1']])), 0);

      class SpecClass {
        general = { brand: 'Acnes' };
      }
      assert.equal(countSpecRows(new SpecClass()), 0);

      // Missing groups must not inherit Object.prototype.custom_fields or display.
      assert.equal(countSpecRows({}), 0);
      assert.equal(
        countSpecRows({ availability: { status: 'ok' }, category_slug: 'cosmetics' }),
        0
      );

      // Sparse arrays with no own indices do not count as filled; non-plain leaf objects do not count.
      const sparseArr = new Array<string>(3);
      assert.equal(
        countSpecRows({
          general: {
            emptySparse: sparseArr,
            dateLeaf: new Date(),
            nanLeaf: Number.NaN,
            fnLeaf: () => 'x',
            valid: 'Acnes',
          },
        }),
        1
      );

      // Throwing getters on a group or nested leaf are skipped without crashing.
      const specsWithThrow = withThrowingGetter(
        {
          general: withThrowingGetter({ brand: 'Acnes' } as Record<string, unknown>, 'brokenLeaf'),
        } as Record<string, unknown>,
        'brokenGroup'
      );
      assert.equal(countSpecRows(specsWithThrow), 1);

      // Unsafe keys and null-prototype objects work safely.
      const withUnsafe = Object.defineProperty(
        nullProto({ custom_fields: nullProto({ product_form: 'gel' }) }),
        'constructor',
        { enumerable: true, value: { a: '1', b: '2', c: '3' } }
      );
      assert.equal(countSpecRows(withUnsafe), 1);
    }
  );
});

test('planBackfill and summarizeByCategory guard prototype pollution, throwing getters, sparse/non-plain rows, and null-proto objects', async () => {
  class MasterClass {
    id = 'class-id';
    model_key = 'class-key';
    name = 'Class Master';
    categorySlug = 'cosmetics';
    specifications = {};
    metadata = {};
  }

  await withPollutedPrototypes(
    {
      custom_fields: { product_form: 'polluted', origin_country: 'PollutedLand' },
      specifications: { custom_fields: { product_form: 'polluted' } },
      metadata: { custom_fields: { skin_type: 'polluted' } },
      updatedAt: '2099-01-01T00:00:00Z',
      title: 'Polluted title 500g',
      name: 'custom:origin_country',
      value: 'PollutedLand',
      plan: { add: { polluted: '1' } },
      add: { polluted: '1' },
      rowsAfter: 99,
    },
    {
      0: { title: 'Polluted array element 300g', attributes: [] },
    },
    () => {
      const masters = new Array<MasterRow>(9);
      masters[1] = new Date() as unknown as MasterRow;
      masters[2] = new Map() as unknown as MasterRow;
      masters[3] = new MasterClass() as unknown as MasterRow;
      masters[4] = withThrowingGetter(
        makeMaster('m-throw-specs', 'acnes-throw-specs'),
        'specifications'
      );
      masters[5] = makeMaster('__proto__', 'acnes-unsafe-id');
      masters[6] = makeMaster('m-unsafe-key', 'constructor');
      masters[7] = nullProto(
        makeMaster('m-null-proto', 'acnes-gel', {
          name: 'Acnes Gel 100g',
          specifications: nullProto({
            custom_fields: nullProto({ product_form: 'cleanser' }),
          }),
          metadata: nullProto({}),
        })
      );
      masters[8] = makeMaster('m-nested-throw', 'acnes-nested', {
        name: 'Acnes Wash 50g',
        specifications: withThrowingGetter(
          { custom_fields: { product_form: 'cleanser' } } as Record<string, unknown>,
          'brokenGroup'
        ),
        metadata: {},
      });

      const sparseListings = new Array<GapListing>(5);
      sparseListings[1] = new Date() as unknown as GapListing;
      sparseListings[2] = withThrowingGetter(
        { title: 'Broken listing 200g' } as GapListing,
        'attributes'
      );
      sparseListings[3] = nullProto<GapListing>({
        title: 'Acnes Gel 100g',
        metadata: nullProto({}),
        attributes: [
          new Date() as unknown as { name: string; value: string },
          withThrowingGetter({ name: 'x', value: 'y' }, 'value') as unknown as {
            name: string;
            value: string;
          },
          nullProto({ name: 'Xuất xứ (Made in)', value: 'Việt Nam' }),
        ],
      });
      sparseListings[4] = {
        title: 'Acnes Wash',
      } as GapListing;

      const listings = new Map<string, readonly GapListing[]>([['m-null-proto', sparseListings]]);
      const { planned, thin } = planBackfill(masters, listings);

      assert.equal(thin.length, 2);
      assert.equal(planned.length, 2);

      const first = planned.find(p => p.modelKey === 'acnes-gel')!;
      assert.equal(first.updatedAt, null);
      assert.equal(first.rowsBefore, 1);
      assert.equal(first.rowsAfter, MIN_SPEC_ROWS);
      assert.deepEqual(first.specifications.custom_fields, {
        product_form: 'cleanser',
        volume_ml_g: '100g',
        origin_country: 'Vietnam',
      });
      assert.equal(Object.hasOwn(first.plan.add, 'skin_type'), false);

      // Non-Map listingsByMaster ignores its .get() method.
      const { planned: nonMapPlanned } = planBackfill(
        [makeMaster('m-no-map', 'acnes-nomap', { name: 'Acnes Sample' })],
        {
          get: () => {
            throw new Error('non-Map get should not be called');
          },
        } as unknown as ReadonlyMap<string, readonly GapListing[]>
      );
      assert.equal(nonMapPlanned.length, 0);

      // summarizeByCategory guards sparse, non-plain, throwing-getter, and unsafe-key items.
      const dirtyThin = new Array<PlannedMaster>(5);
      dirtyThin[1] = new Date() as unknown as PlannedMaster;
      dirtyThin[2] = withThrowingGetter({ ...first } as PlannedMaster, 'plan');
      dirtyThin[3] = nullProto({ ...first, categorySlug: '__proto__' });
      dirtyThin[4] = nullProto({
        ...first,
        plan: nullProto({ add: nullProto({}), sources: nullProto({}) }),
        rowsAfter: 1,
      });
      assert.deepEqual(summarizeByCategory(dirtyThin), [
        { category: 'cosmetics', thin: 1, changed: 0, reach3: 0, stillThin: 1 },
      ]);
    }
  );
});

test('updateMasterIfUnchanged and applyPlanned support class-based and real @supabase/supabase-js clients under prototype pollution', async () => {
  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      update: () => {
        throw new Error('polluted Object.prototype.update called');
      },
      eq: () => {
        throw new Error('polluted Object.prototype.eq called');
      },
      is: () => {
        throw new Error('polluted Object.prototype.is called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      error: { message: 'polluted Object.prototype.error' },
      message: 'polluted Object.prototype.message',
      data: [{ id: 'polluted-id' }],
      updatedAt: '2099-01-01T00:00:00Z',
    },
    {
      0: { id: 'polluted-array-row' },
    },
    async () => {
      const row = {
        id: 'm1',
        modelKey: 'acnes-gel',
        updatedAt: '2026-12-05T10:00:00Z',
        specifications: { custom_fields: { product_form: 'cleanser' } },
      };

      // 1. Plain {} writer fails closed without hitting Object.prototype.from.
      await assert.rejects(
        async () => updateMasterIfUnchanged({} as unknown as MasterWriter, row),
        /method "from" is not available/
      );

      // 2. Throwing getters on writer, payload, response, and error fail closed.
      await assert.rejects(
        async () =>
          updateMasterIfUnchanged(
            withThrowingGetter({} as Record<string, unknown>, 'from') as unknown as MasterWriter,
            row
          ),
        /method "from" is not available/
      );
      await assert.rejects(
        async () =>
          updateMasterIfUnchanged(
            new MockClassSupabaseClient(() => ({
              data: [{ id: 'm1' }],
            })) as unknown as MasterWriter,
            withThrowingGetter({ ...row } as typeof row, 'specifications')
          ),
        /invalid master update payload/
      );

      const errNoMsgWriter = new MockClassSupabaseClient(() => ({ data: null, error: {} }));
      await assert.rejects(
        async () => updateMasterIfUnchanged(errNoMsgWriter as unknown as MasterWriter, row),
        /Failed to update specs of acnes-gel: unknown error/
      );

      const throwingResWriter = new MockClassSupabaseClient(() =>
        withThrowingGetter({ data: [{ id: 'm1' }] } as Record<string, unknown>, 'error')
      );
      await assert.rejects(
        async () => updateMasterIfUnchanged(throwingResWriter as unknown as MasterWriter, row),
        /Failed to update specs of acnes-gel: unknown error/
      );

      // 3. Non-plain or sparse data arrays do not falsely count as 'updated'.
      const sparseDataWriter = new MockClassSupabaseClient(() => {
        const arr = new Array<unknown>(3);
        arr[1] = new Date();
        return { data: arr };
      });
      assert.equal(
        await updateMasterIfUnchanged(sparseDataWriter as unknown as MasterWriter, row),
        'changed'
      );

      // 4. Class-based client succeeds with both eq(updated_at) and is(updated_at, null).
      const classWriter = new MockClassSupabaseClient(op => {
        assert.equal(op.op, 'update');
        assert.equal(op.table, 'master_products');
        assert.equal(op.columns, 'id');
        return { data: [nullProto({ id: 'm1' })] };
      });
      assert.equal(
        await updateMasterIfUnchanged(classWriter as unknown as MasterWriter, row),
        'updated'
      );
      assert.deepEqual(classWriter.ops[0]!.filters, [
        ['eq', 'id', 'm1'],
        ['eq', 'updated_at', '2026-12-05T10:00:00Z'],
      ]);

      // Null-prototype planned row without updatedAt uses is('updated_at', null) instead of Object.prototype.updatedAt.
      const nullRow = nullProto({
        id: 'm2',
        modelKey: 'acnes-2',
        specifications: nullProto({ custom_fields: nullProto({ product_form: 'gel' }) }),
      });
      assert.equal(
        await updateMasterIfUnchanged(classWriter as unknown as MasterWriter, nullRow),
        'updated'
      );
      assert.deepEqual(classWriter.ops[1]!.filters, [
        ['eq', 'id', 'm2'],
        ['is', 'updated_at', null],
      ]);

      // applyPlanned skips sparse holes and non-plain entries.
      const dirtyPlanned = new Array<PlannedMaster>(4);
      dirtyPlanned[1] = new Date() as unknown as PlannedMaster;
      dirtyPlanned[2] = nullRow as unknown as PlannedMaster;
      assert.deepEqual(await applyPlanned(classWriter as unknown as MasterWriter, dirtyPlanned), {
        updated: 1,
        changed: [],
      });

      // 5. Real @supabase/supabase-js createClient with custom fetch and .schema('rate').
      const seenPatches: Array<{ method: string; url: string; body: unknown }> = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const method = (init?.method ?? 'GET').toUpperCase();
            const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
            seenPatches.push({ method, url: reqUrl, body });
            return new Response(JSON.stringify([{ id: 'm1' }]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      assert.equal(
        await updateMasterIfUnchanged(realClient as unknown as MasterWriter, row),
        'updated'
      );
      assert.equal(seenPatches.length, 1);
      assert.equal(seenPatches[0]!.method, 'PATCH');
      const patchUrl = new URL(seenPatches[0]!.url);
      assert.ok(patchUrl.pathname.endsWith('/master_products'));
      assert.equal(patchUrl.searchParams.get('id'), 'eq.m1');
      assert.equal(patchUrl.searchParams.get('updated_at'), 'eq.2026-12-05T10:00:00Z');
      assert.equal(patchUrl.searchParams.get('select'), 'id');
      assert.deepEqual(seenPatches[0]!.body, { specifications: row.specifications });

      // Real client HTTP error rejects with sanitized error message.
      const failingClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async () =>
            new Response(JSON.stringify({ message: 'permission denied\u0000' }), {
              status: 403,
              headers: { 'content-type': 'application/json' },
            }),
        },
      }).schema('rate');
      await assert.rejects(
        async () => updateMasterIfUnchanged(failingClient as unknown as MasterWriter, row),
        /Failed to update specs of acnes-gel: permission denied/
      );
    }
  );
});

test('runBackfillCustomFieldsWith, runBackfillCustomFields, and runBackfillCustomFieldsCli guard env, prototype pollution, malformed DB responses, and real createClient', async () => {
  const envKeys = [
    'SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_URL',
    'SUPABASE_SECRET_KEY',
    'SUPABASE_KEY',
  ];
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];
  const originalFetch = globalThis.fetch;

  try {
    await withPollutedPrototypes(
      {
        SUPABASE_URL: 'https://polluted.supabase.co',
        NEXT_PUBLIC_SUPABASE_URL: 'https://polluted.supabase.co',
        SUPABASE_SECRET_KEY: 'polluted-secret-key',
        apply: true,
        only: ['polluted:key:1'],
        expect: 99,
        from: () => {
          throw new Error('polluted Object.prototype.from called');
        },
        select: () => {
          throw new Error('polluted Object.prototype.select called');
        },
        in: () => {
          throw new Error('polluted Object.prototype.in called');
        },
        eq: () => {
          throw new Error('polluted Object.prototype.eq called');
        },
        gt: () => {
          throw new Error('polluted Object.prototype.gt called');
        },
        order: () => {
          throw new Error('polluted Object.prototype.order called');
        },
        limit: () => {
          throw new Error('polluted Object.prototype.limit called');
        },
        update: () => {
          throw new Error('polluted Object.prototype.update called');
        },
        error: { message: 'polluted Object.prototype.error' },
        data: [{ id: 'polluted-row' }],
      },
      {
        0: { id: 'polluted-array-row' },
      },
      async () => {
        // 1. Missing env vars fail closed even with Object.prototype env pollution.
        await assert.rejects(
          async () => runBackfillCustomFields({ apply: false }),
          /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
        );
        await assert.rejects(
          async () => runBackfillCustomFields({} as { apply: boolean }),
          /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
        );

        // 2. Throwing args / non-plain args fail closed.
        await assert.rejects(
          async () => runBackfillCustomFields(new Date() as unknown as { apply: boolean }),
          /plain args object/
        );
        await assert.rejects(
          async () =>
            runBackfillCustomFields(
              withThrowingGetter({ apply: false } as { apply: boolean }, 'expect')
            ),
          /could not read args/
        );

        // 3. CLI runner ignores Object.prototype pollution.
        const cliCalls: unknown[] = [];
        const cliCount = await runBackfillCustomFieldsCli([], async parsed => {
          cliCalls.push(parsed);
          return 7;
        });
        assert.equal(cliCount, 7);
        assert.deepEqual(cliCalls, [{ apply: false }]);

        // 4. Class-based client with multi-page keyset pagination, sparse/non-plain DB rows, and dry-run vs apply.
        const pagedMasters = Array.from({ length: 1050 }, (_, i) =>
          nullProto({
            id: `m-${String(i + 1).padStart(5, '0')}`,
            model_key: `acnes-item-${i + 1}`,
            name: i === 1049 ? 'Acnes Gel 100g' : `Full Master ${i + 1}`,
            category_id: 'cat-cosmetics',
            specifications:
              i === 1049
                ? { custom_fields: { product_form: 'cleanser' } }
                : { custom_fields: { product_form: 'a', volume_ml_g: '1g', skin_type: 'oily' } },
            metadata: {},
            updated_at: '2026-12-05T10:00:00Z',
          })
        );
        const updatedIds: string[] = [];
        const classClient = new MockClassSupabaseClient(op => {
          if (op.table === 'categories') {
            const sparseCats = new Array<unknown>(3);
            sparseCats[1] = new Date();
            sparseCats[2] = nullProto({ id: 'cat-cosmetics', slug: 'cosmetics' });
            return { data: sparseCats };
          }
          if (op.op === 'select' && op.table === 'master_products') {
            const gt = op.filters.find(([k]) => k === 'gt');
            const cursor = gt ? String(gt[2]) : '';
            const slice = pagedMasters.filter(m => m.id > cursor).slice(0, op.limitN ?? 1000);
            if (cursor === '' && slice.length > 0) {
              return { data: [new Date(), ...slice], error: null };
            }
            return { data: slice, error: null };
          }
          if (op.op === 'select' && op.table === 'products') {
            if (op.filters.some(([k]) => k === 'gt')) return { data: [], error: null };
            return {
              data: [
                new Date(),
                withThrowingGetter({ id: 'l-bad', cluster_id: 'm-01050' }, 'title'),
                nullProto({
                  id: 'l-good',
                  cluster_id: 'm-01050',
                  title: 'Acnes Gel 100g',
                  metadata: {},
                  attributes: [{ name: 'Xuất xứ (Made in)', value: 'Việt Nam' }],
                }),
              ],
              error: null,
            };
          }
          if (op.op === 'update' && op.table === 'master_products') {
            const idFilter = op.filters.find(([k, col]) => k === 'eq' && col === 'id');
            updatedIds.push(String(idFilter?.[2] ?? ''));
            return { data: [{ id: idFilter?.[2] }], error: null };
          }
          return { data: [], error: null };
        });

        assert.equal(
          await runBackfillCustomFieldsWith(classClient as unknown as RateSupabaseClient, {
            apply: false,
          }),
          1
        );
        assert.equal(updatedIds.length, 0);

        // Expect mismatch with apply stops before any write.
        await assert.rejects(
          async () =>
            runBackfillCustomFieldsWith(classClient as unknown as RateSupabaseClient, {
              apply: true,
              expect: 2,
            }),
          /Stopping before any write/
        );
        assert.equal(updatedIds.length, 0);

        assert.equal(
          await runBackfillCustomFieldsWith(classClient as unknown as RateSupabaseClient, {
            apply: true,
            expect: 1,
          }),
          1
        );
        assert.deepEqual(updatedIds, ['m-01050']);

        // 5. Missing tail key and stuck cursor fail closed.
        await assert.rejects(
          async () =>
            runBackfillCustomFieldsWith(
              new MockClassSupabaseClient(op => {
                if (op.table === 'categories') {
                  return { data: [{ id: 'c1', slug: 'cosmetics' }], error: null };
                }
                if (op.table === 'master_products') {
                  return { data: [{ model_key: 'a', name: 'A' }], error: null };
                }
                return { data: [], error: null };
              }) as unknown as RateSupabaseClient,
              { apply: false }
            ),
          /master_products: missing key "id" on page tail row/
        );

        await assert.rejects(
          async () =>
            runBackfillCustomFieldsWith(
              new MockClassSupabaseClient(op => {
                if (op.table === 'categories') {
                  return { data: [{ id: 'c1', slug: 'cosmetics' }], error: null };
                }
                if (op.table === 'master_products') {
                  return { data: [{ id: 'stuck', model_key: 'a', name: 'A' }], error: null };
                }
                return { data: [], error: null };
              }) as unknown as RateSupabaseClient,
              { apply: false }
            ),
          /master_products: keyset cursor "id" did not advance past "stuck"/
        );

        // 6. Real @supabase/supabase-js createClient with custom fetch and .schema('rate').
        const realRequests: Array<{ method: string; path: string }> = [];
        const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
          auth: { autoRefreshToken: false, persistSession: false },
          global: {
            fetch: async (input, init) => {
              const reqUrl = typeof input === 'string' ? input : (input as Request).url;
              const parsed = new URL(reqUrl);
              const method = (init?.method ?? 'GET').toUpperCase();
              realRequests.push({ method, path: parsed.pathname });
              if (method === 'PATCH') {
                return new Response(JSON.stringify([{ id: 'm-real' }]), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (parsed.searchParams.has('id')) {
                return new Response(JSON.stringify([]), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (parsed.pathname.endsWith('/categories')) {
                return new Response(JSON.stringify([{ id: 'c1', slug: 'cosmetics' }]), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (parsed.pathname.endsWith('/master_products')) {
                return new Response(
                  JSON.stringify([
                    {
                      id: 'm-real',
                      model_key: 'acnes-real',
                      name: 'Acnes Gel 100g',
                      category_id: 'c1',
                      specifications: { custom_fields: { product_form: 'cleanser' } },
                      metadata: {},
                      updated_at: '2026-12-05T10:00:00Z',
                    },
                  ]),
                  { status: 200, headers: { 'content-type': 'application/json' } }
                );
              }
              if (parsed.pathname.endsWith('/products')) {
                return new Response(
                  JSON.stringify([
                    {
                      id: 'p-real',
                      cluster_id: 'm-real',
                      title: 'Acnes Gel 100g',
                      metadata: {},
                      attributes: [{ name: 'Xuất xứ (Made in)', value: 'Việt Nam' }],
                    },
                  ]),
                  { status: 200, headers: { 'content-type': 'application/json' } }
                );
              }
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            },
          },
        }).schema('rate');

        const realUpdated = await runBackfillCustomFieldsWith(
          realClient as unknown as RateSupabaseClient,
          { apply: true, expect: 1 }
        );
        assert.equal(realUpdated, 1);
        assert.ok(realRequests.some(r => r.method === 'GET' && r.path.endsWith('/categories')));
        assert.ok(
          realRequests.some(r => r.method === 'GET' && r.path.endsWith('/master_products'))
        );
        assert.ok(realRequests.some(r => r.method === 'GET' && r.path.endsWith('/products')));
        assert.ok(
          realRequests.some(r => r.method === 'PATCH' && r.path.endsWith('/master_products'))
        );

        // 7. runBackfillCustomFields end-to-end using env + real createClient (via global fetch).
        process.env.SUPABASE_URL = 'https://example.supabase.co';
        process.env.SUPABASE_SECRET_KEY = 'secret-test-key';
        globalThis.fetch = (async input => {
          const reqUrl = typeof input === 'string' ? input : (input as Request).url;
          const parsed = new URL(reqUrl);
          if (parsed.pathname.endsWith('/categories')) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch;
        assert.equal(await runBackfillCustomFields({ apply: false }), 0);
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('catalog arrays process > 50_000 items without silent truncation and fail closed above 2_000_000 (#2931 regression)', async () => {
  const listings = new Map<string, GapListing[]>([
    [
      'm-tail',
      [
        {
          title: 'Acnes Gel 100g',
          attributes: [{ name: 'Xuất xứ (Made in)', value: 'Việt Nam' }],
        },
      ],
    ],
  ]);

  // 1. > 50_000 sparse masters, thin, and planned do not silently truncate at 50_000.
  const largeMasters = new Array<MasterRow>(50_005);
  largeMasters[50_004] = makeMaster('m-tail', 'acnes-tail', {
    name: 'Acnes Gel 100g',
    specifications: { custom_fields: { product_form: 'cleanser' } },
  });
  const { planned, thin } = planBackfill(largeMasters, listings);
  assert.equal(thin.length, 1);
  assert.equal(planned.length, 1);
  assert.equal(planned[0]!.modelKey, 'acnes-tail');

  const largeThin = new Array<PlannedMaster>(50_005);
  largeThin[50_004] = thin[0]!;
  assert.deepEqual(summarizeByCategory(largeThin), [
    { category: 'cosmetics', thin: 1, changed: 1, reach3: 1, stillThin: 0 },
  ]);

  const largePlanned = new Array<PlannedMaster>(50_005);
  largePlanned[50_004] = planned[0]!;
  const applyWriter = new MockClassSupabaseClient(() => ({
    data: [{ id: 'm-tail' }],
    error: null,
  }));
  assert.deepEqual(await applyPlanned(applyWriter as unknown as MasterWriter, largePlanned), {
    updated: 1,
    changed: [],
  });

  // 2. > 50_000 keyset-paged DB rows in runBackfillCustomFieldsWith are all read without truncation.
  const pagedMasters = Array.from({ length: 50_005 }, (_, i) => ({
    id: `m-${String(i + 1).padStart(6, '0')}`,
    model_key: `acnes-${i + 1}`,
    name: i === 50_004 ? 'Acnes Gel 100g' : `Full ${i + 1}`,
    category_id: 'c1',
    specifications:
      i === 50_004
        ? { custom_fields: { product_form: 'cleanser' } }
        : { custom_fields: { product_form: 'a', volume_ml_g: '1g', skin_type: 'oily' } },
    metadata: {},
    updated_at: '2026-12-05T10:00:00Z',
  }));
  const largeClient = new MockClassSupabaseClient(op => {
    if (op.table === 'categories') {
      return { data: [{ id: 'c1', slug: 'cosmetics' }], error: null };
    }
    if (op.op === 'select' && op.table === 'master_products') {
      const gt = op.filters.find(([k]) => k === 'gt');
      const cursor = gt ? String(gt[2]) : '';
      const remaining = pagedMasters.filter(m => m.id > cursor);
      return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
    }
    if (op.op === 'select' && op.table === 'products') {
      if (op.filters.some(([k]) => k === 'gt')) return { data: [], error: null };
      return {
        data: [
          {
            id: 'p-tail',
            cluster_id: 'm-050005',
            title: 'Acnes Gel 100g',
            metadata: {},
            attributes: [{ name: 'Xuất xứ (Made in)', value: 'Việt Nam' }],
          },
        ],
        error: null,
      };
    }
    return { data: [], error: null };
  });
  const largeDryRun = await runBackfillCustomFieldsWith(
    largeClient as unknown as RateSupabaseClient,
    { apply: false }
  );
  assert.equal(largeDryRun, 1);

  // 3. Oversized (> 2_000_000) arrays fail closed everywhere.
  const oversized = new Array<never>(2_000_001);
  assert.throws(
    () => planBackfill(oversized, listings),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => planBackfill([], listings, oversized),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => planBackfill([makeMaster('m-tail', 'acnes-tail')], new Map([['m-tail', oversized]])),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => summarizeByCategory(oversized),
    /Catalog array exceeds maximum length 2000000/
  );
  await assert.rejects(
    async () => applyPlanned(applyWriter as unknown as MasterWriter, oversized),
    /Catalog array exceeds maximum length 2000000/
  );
  await assert.rejects(
    async () =>
      runBackfillCustomFieldsWith(
        new MockClassSupabaseClient(op => {
          if (op.table === 'categories') return { data: oversized, error: null };
          return { data: [], error: null };
        }) as unknown as RateSupabaseClient,
        { apply: false }
      ),
    /Catalog array exceeds maximum length 2000000/
  );
  await assert.rejects(
    async () =>
      runBackfillCustomFieldsWith(
        new MockClassSupabaseClient(op => {
          if (op.table === 'categories') {
            return { data: [{ id: 'c1', slug: 'cosmetics' }], error: null };
          }
          if (op.table === 'master_products') {
            return { data: oversized, error: null };
          }
          return { data: [], error: null };
        }) as unknown as RateSupabaseClient,
        { apply: false }
      ),
    /Catalog array exceeds maximum length 2000000/
  );

  // Cumulative paged DB rows exceeding 2_000_000 also fail closed.
  let pageCount = 0;
  const cumulativeClient = new MockClassSupabaseClient(op => {
    if (op.table === 'categories') {
      return { data: [{ id: 'c1', slug: 'cosmetics' }], error: null };
    }
    if (op.table === 'master_products') {
      pageCount += 1;
      const base = (pageCount - 1) * 1000;
      const page = Array.from({ length: 1000 }, (_, i) => ({
        id: `id-${String(base + i + 1).padStart(7, '0')}`,
        model_key: `k-${base + i + 1}`,
        name: `N ${base + i + 1}`,
        category_id: 'c1',
        specifications: { custom_fields: { a: 1, b: 2, c: 3 } },
        metadata: {},
      }));
      return { data: page, error: null };
    }
    return { data: [], error: null };
  });
  await assert.rejects(
    async () =>
      runBackfillCustomFieldsWith(cumulativeClient as unknown as RateSupabaseClient, {
        apply: false,
      }),
    /Catalog array exceeds maximum length 2000000/
  );
});
