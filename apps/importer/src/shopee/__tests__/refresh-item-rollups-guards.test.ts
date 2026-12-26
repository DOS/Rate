import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  findStaleItemRollups,
  parseItemRollupArgs,
  repairItemRollupsWith,
  type ItemRollupRepairArgs,
} from '../jobs/refresh-item-rollups.js';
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
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${key} exploded`);
    },
  });
  return target;
}

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

interface QueryOperation {
  op: 'select' | 'rpc';
  table: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  rangeBounds?: [number, number];
  rpcArgs?: unknown;
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;
  private rangeBounds?: [number, number];

  constructor(
    private readonly op: 'select' | 'rpc',
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    filters: Array<[string, string, unknown]> = [],
    private readonly rpcArgs?: unknown,
    orderCol?: string,
    rangeBounds?: [number, number]
  ) {
    this.filters = [...filters];
    this.orderCol = orderCol;
    this.rangeBounds = rangeBounds;
  }

  private next(opName: string, col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      [...this.filters, [opName, col, val]],
      this.rpcArgs,
      this.orderCol,
      this.rangeBounds
    );
  }

  eq(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('eq', col, val);
  }

  gt(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('gt', col, val);
  }

  not(col: string, operator: string, val: unknown): MockClassFilterBuilder {
    return this.next(`not:${operator}`, col, val);
  }

  order(col: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.filters,
      this.rpcArgs,
      col,
      this.rangeBounds
    );
  }

  range(from: number, to: number): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.filters,
      this.rpcArgs,
      this.orderCol,
      [from, to]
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
        filters: this.filters,
        orderCol: this.orderCol,
        rangeBounds: this.rangeBounds,
        rpcArgs: this.rpcArgs,
      })
    ).then(onFulfilled, onRejected);
  }
}

class MockClassQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown }
  ) {}

  select(): MockClassFilterBuilder {
    return new MockClassFilterBuilder('select', this.table, this.handler);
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

  rpc(fnName: string, args: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      'rpc',
      fnName,
      op => {
        this.ops.push(op);
        return this.handler(op);
      },
      [],
      args
    );
  }
}

test('parseItemRollupArgs guards non-array, sparse, oversized, non-string, control-char, and throwing-getter argv', async () => {
  await withPollutedPrototypes(
    {
      apply: true,
      expect: 99,
    },
    {
      0: '--apply',
    },
    () => {
      assert.throws(() => parseItemRollupArgs(null as unknown as string[]), /array/);
      assert.throws(() => parseItemRollupArgs(undefined as unknown as string[]), /array/);
      assert.throws(
        () => parseItemRollupArgs({ 0: '--apply', length: 1 } as unknown as string[]),
        /array/
      );

      const sparse = new Array<string>(2);
      sparse[1] = '--apply';
      assert.throws(() => parseItemRollupArgs(sparse), /sparse/);

      const huge = new Array<string>(50_001);
      assert.throws(() => parseItemRollupArgs(huge), /bounds/);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(
        () => parseItemRollupArgs(throwingLengthProxy as unknown as string[]),
        /length/
      );

      const throwingElem = ['--apply'];
      Object.defineProperty(throwingElem, 0, {
        configurable: true,
        get() {
          throw new Error('arg getter exploded');
        },
      });
      assert.throws(() => parseItemRollupArgs(throwingElem), /could not be read/);

      assert.throws(() => parseItemRollupArgs([123 as unknown as string]), /string/);
      assert.throws(() => parseItemRollupArgs([null as unknown as string]), /string/);
      assert.throws(() => parseItemRollupArgs(['--expect', 42 as unknown as string]), /string/);

      assert.throws(() => parseItemRollupArgs(['--apply\u0000']), /invalid characters/);
      assert.throws(() => parseItemRollupArgs(['--expect', '3\n']), /invalid characters/);
      assert.throws(() => parseItemRollupArgs(['x'.repeat(1025)]), /length bounds/);
      assert.throws(
        () => parseItemRollupArgs(['--expect', '99999999999999999999999']),
        /whole number/
      );

      assert.deepEqual(parseItemRollupArgs([]), { apply: false });
      assert.deepEqual(parseItemRollupArgs(['--apply', '--expect', '2']), {
        apply: true,
        expect: 2,
      });
    }
  );
});

test('findStaleItemRollups and repairItemRollupsWith guard prototype pollution, throwing getters, sparse/non-plain rows, and null-prototype objects', async () => {
  class ItemClass {
    id = 'item-class';
    slug = 'slug-class';
    status = 'published';
    min_price = 0;
    max_price = 0;
    price_variant_count = 0;
  }

  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      rpc: () => {
        throw new Error('polluted Object.prototype.rpc called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      eq: () => {
        throw new Error('polluted Object.prototype.eq called');
      },
      gt: () => {
        throw new Error('polluted Object.prototype.gt called');
      },
      not: () => {
        throw new Error('polluted Object.prototype.not called');
      },
      order: () => {
        throw new Error('polluted Object.prototype.order called');
      },
      range: () => {
        throw new Error('polluted Object.prototype.range called');
      },
      error: { message: 'polluted Object.prototype.error' },
      message: 'polluted Object.prototype.message',
      data: [{ id: 'polluted-row' }],
      apply: true,
      expect: 0,
      id: 'polluted-id',
      item_id: 'item-null-proto',
      slug: 'polluted-slug',
      min_price: 999,
      max_price: 999,
      price_variant_count: 99,
    },
    {
      0: {
        id: 'polluted-array-item',
        slug: 'polluted-array-slug',
        min_price: 0,
        max_price: 0,
        price_variant_count: 0,
      },
    },
    async () => {
      const throwingIdItem = {
        id: 'item-throw-id',
        slug: 'throw-id',
        min_price: 0,
        max_price: 0,
        price_variant_count: 0,
      };
      withThrowingGetter(throwingIdItem, 'id');

      const throwingPriceItem = {
        id: 'item-throw-price',
        slug: 'throw-price',
        min_price: 100,
        max_price: 200,
        price_variant_count: 1,
      };
      withThrowingGetter(throwingPriceItem, 'min_price');

      const throwingSlugItem = {
        id: 'item-throw-slug',
        slug: 'throw-slug',
        min_price: 0,
        max_price: 0,
        price_variant_count: 0,
      };
      withThrowingGetter(throwingSlugItem, 'slug');

      const itemRows = new Array<unknown>(10);
      itemRows[1] = new Date();
      itemRows[2] = new Map();
      itemRows[3] = new ItemClass();
      itemRows[4] = throwingIdItem;
      itemRows[5] = throwingPriceItem;
      itemRows[6] = {
        id: '__proto__',
        slug: 'unsafe-id',
        min_price: 0,
        max_price: 0,
        price_variant_count: 0,
      };
      itemRows[7] = {
        id: 'item-coerced',
        slug: 'slug-coerced\nline',
        min_price: { valueOf: () => 500 },
        max_price: '0x64',
        price_variant_count: true,
      };
      itemRows[8] = throwingSlugItem;
      itemRows[9] = nullProto({
        id: 'item-null-proto',
        slug: 'slug-null-proto',
        min_price: 0,
        max_price: 0,
        price_variant_count: 0,
      });

      const throwingVariant = {
        id: 'v-throw',
        item_id: 'item-null-proto',
        min_price: 500,
        max_price: 600,
      };
      withThrowingGetter(throwingVariant, 'min_price');

      const variantRows = new Array<unknown>(7);
      variantRows[1] = new Date();
      variantRows[2] = throwingVariant;
      variantRows[3] = { id: 'v-unsafe', item_id: 'constructor', min_price: 100, max_price: 200 };
      variantRows[4] = {
        id: 'v-coerced',
        item_id: 'item-coerced',
        min_price: { valueOf: () => 500 },
        max_price: 'Infinity',
      };
      variantRows[5] = {
        id: 'v-missing-item',
        min_price: 500,
        max_price: 700,
      };
      variantRows[6] = nullProto({
        id: 'v-null-proto',
        item_id: 'item-null-proto',
        min_price: 100,
        max_price: '250',
      });

      const classClient = new MockClassSupabaseClient(op => {
        if (op.op === 'rpc') {
          // Missing own `error` property must ignore polluted Object.prototype.error.
          return { data: null };
        }
        const [from] = op.rangeBounds ?? [0, 999];
        if (from > 0) return { data: [], error: null };
        // Return the sparse array directly so `denseArrayElements` must skip the hole at index 0
        // instead of reading `Array.prototype[0]`.
        const source = op.table === 'items' ? itemRows : variantRows;
        return { data: source, error: null };
      });

      const found = await findStaleItemRollups(classClient as unknown as RateSupabaseClient);
      // Only item-coerced (stored=0/0/0, expected=0/0/1 from v-coerced), item-throw-slug (0/0/0 vs 0/0/0 -> clean),
      // and item-null-proto (stored=0/0/0, expected=100/250/1) are valid scanned items.
      assert.equal(found.scanned, 3);
      assert.deepEqual(found.stale, [
        {
          id: 'item-coerced',
          slug: 'slug-coerced line',
          stored: { min: 0, max: 0, variants: 0 },
          expected: { min: 0, max: 0, variants: 1 },
        },
        {
          id: 'item-null-proto',
          slug: 'slug-null-proto',
          stored: { min: 0, max: 0, variants: 0 },
          expected: { min: 100, max: 250, variants: 1 },
        },
      ]);

      // repairItemRollupsWith supports null-prototype args and ignores Object.prototype.error when rpc omits `error`.
      const applied = await repairItemRollupsWith(
        classClient as unknown as RateSupabaseClient,
        nullProto<ItemRollupRepairArgs>({ apply: true, expect: 2 })
      );
      assert.equal(applied.refreshed, 2);
      assert.deepEqual(
        classClient.ops.filter(o => o.op === 'rpc').map(o => o.rpcArgs),
        [{ p_item_id: 'item-coerced' }, { p_item_id: 'item-null-proto' }]
      );

      // repairItemRollupsWith rejects non-plain args, missing own apply, and throwing getters on args.
      await assert.rejects(
        () => repairItemRollupsWith(classClient as unknown as RateSupabaseClient, null as never),
        /plain args object/
      );
      await assert.rejects(
        () =>
          repairItemRollupsWith(
            classClient as unknown as RateSupabaseClient,
            new Date() as unknown as ItemRollupRepairArgs
          ),
        /plain args object/
      );
      await assert.rejects(
        () =>
          repairItemRollupsWith(
            classClient as unknown as RateSupabaseClient,
            {} as ItemRollupRepairArgs
          ),
        /args\.apply to be a boolean/
      );
      const throwingArgs = { apply: false } as ItemRollupRepairArgs;
      withThrowingGetter(throwingArgs, 'expect');
      await assert.rejects(
        () => repairItemRollupsWith(classClient as unknown as RateSupabaseClient, throwingArgs),
        /could not read args\.expect/
      );
      await assert.rejects(
        () =>
          repairItemRollupsWith(classClient as unknown as RateSupabaseClient, {
            apply: false,
            expect: -1,
          }),
        /whole number/
      );

      // Plain `{}` client fails closed without invoking polluted Object.prototype.from / rpc.
      await assert.rejects(
        () => findStaleItemRollups({} as unknown as RateSupabaseClient),
        /method "from" is not available/
      );
      const rpcMissingClient = {
        from() {
          return {
            select: () => ({
              eq: () => ({
                gt: () => ({
                  not: () => ({
                    order: () => ({
                      range: () =>
                        Promise.resolve({
                          data: [{ id: 'v1', item_id: 'i1', min_price: 100, max_price: 200 }],
                          error: null,
                        }),
                    }),
                  }),
                }),
              }),
              order: () => ({
                range: () =>
                  Promise.resolve({
                    data: [
                      {
                        id: 'i1',
                        slug: 's1',
                        min_price: 0,
                        max_price: 0,
                        price_variant_count: 0,
                      },
                    ],
                    error: null,
                  }),
              }),
            }),
          };
        },
      };
      // Handle `items` query chain `.select().eq().order().range()` properly for the rpc-missing client:
      const staleWithoutRpc = {
        from(table: string) {
          if (table === 'items') {
            return {
              select: () => ({
                eq: () => ({
                  order: () => ({
                    range: () =>
                      Promise.resolve({
                        data: [
                          {
                            id: 'i1',
                            slug: 's1',
                            min_price: 0,
                            max_price: 0,
                            price_variant_count: 0,
                          },
                        ],
                        error: null,
                      }),
                  }),
                }),
              }),
            };
          }
          return rpcMissingClient.from();
        },
      };
      await assert.rejects(
        () =>
          repairItemRollupsWith(staleWithoutRpc as unknown as RateSupabaseClient, {
            apply: true,
            expect: 1,
          }),
        /method "rpc" is not available/
      );

      // Error object missing `message` and throwing error getters fail closed without reading Object.prototype.message.
      const emptyReadErrClient = new MockClassSupabaseClient(() => ({ data: null, error: {} }));
      await assert.rejects(
        () => findStaleItemRollups(emptyReadErrClient as unknown as RateSupabaseClient),
        /Failed to read items: unknown error/
      );

      const throwingRpcErrObj = withThrowingGetter({} as Record<string, unknown>, 'message');
      const throwingRpcErrClient = new MockClassSupabaseClient(op => {
        if (op.op === 'rpc') return { data: null, error: throwingRpcErrObj };
        if (op.table === 'items') {
          return {
            data: [{ id: 'i1', slug: 's1', min_price: 0, max_price: 0, price_variant_count: 0 }],
            error: null,
          };
        }
        return {
          data: [{ id: 'v1', item_id: 'i1', min_price: 100, max_price: 200 }],
          error: null,
        };
      });
      await assert.rejects(
        () =>
          repairItemRollupsWith(throwingRpcErrClient as unknown as RateSupabaseClient, {
            apply: true,
            expect: 1,
          }),
        /refresh_item_stats failed for s1: unknown error \(0 refreshed before it\)/
      );

      const throwingResErrorProp = withThrowingGetter(
        { data: null } as Record<string, unknown>,
        'error'
      );
      const throwingResErrorClient = new MockClassSupabaseClient(op => {
        if (op.op === 'rpc') return throwingResErrorProp;
        if (op.table === 'items') {
          return {
            data: [{ id: 'i1', slug: 's1', min_price: 0, max_price: 0, price_variant_count: 0 }],
            error: null,
          };
        }
        return {
          data: [{ id: 'v1', item_id: 'i1', min_price: 100, max_price: 200 }],
          error: null,
        };
      });
      await assert.rejects(
        () =>
          repairItemRollupsWith(throwingResErrorClient as unknown as RateSupabaseClient, {
            apply: true,
            expect: 1,
          }),
        /refresh_item_stats failed for s1: unknown error \(0 refreshed before it\)/
      );
    }
  );
});

test('findStaleItemRollups and repairItemRollupsWith support real @supabase/supabase-js createClient with custom fetch under prototype pollution', async () => {
  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      rpc: () => {
        throw new Error('polluted Object.prototype.rpc called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      eq: () => {
        throw new Error('polluted Object.prototype.eq called');
      },
      gt: () => {
        throw new Error('polluted Object.prototype.gt called');
      },
      not: () => {
        throw new Error('polluted Object.prototype.not called');
      },
      order: () => {
        throw new Error('polluted Object.prototype.order called');
      },
      range: () => {
        throw new Error('polluted Object.prototype.range called');
      },
      error: { message: 'polluted Object.prototype.error' },
      message: 'polluted Object.prototype.message',
    },
    {},
    async () => {
      const seenRequests: Array<{ method: string; path: string; rpcBody?: unknown }> = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            const pathTail = parsedUrl.pathname.split('/').pop() ?? '';
            const method = (init?.method ?? 'GET').toUpperCase();
            const rpcBody =
              method === 'POST' && typeof init?.body === 'string'
                ? (JSON.parse(init.body) as unknown)
                : undefined;
            seenRequests.push({ method, path: parsedUrl.pathname, rpcBody });

            if (parsedUrl.pathname.endsWith('/rpc/refresh_item_stats')) {
              return new Response(null, { status: 204 });
            }
            if (pathTail === 'items') {
              return new Response(
                JSON.stringify([
                  {
                    id: 'item-1',
                    slug: 'iphone-16',
                    min_price: 0,
                    max_price: 0,
                    price_variant_count: 0,
                  },
                  {
                    id: 'item-2',
                    slug: 'ipad-air',
                    min_price: 100,
                    max_price: 200,
                    price_variant_count: 1,
                  },
                ]),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            if (pathTail === 'master_products') {
              return new Response(
                JSON.stringify([
                  { id: 'v1', item_id: 'item-1', min_price: 500, max_price: 700 },
                  { id: 'v2', item_id: 'item-2', min_price: 100, max_price: 200 },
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

      const res = await repairItemRollupsWith(realClient as unknown as RateSupabaseClient, {
        apply: true,
        expect: 1,
      });
      assert.equal(res.scanned, 2);
      assert.equal(res.refreshed, 1);
      assert.equal(res.stale.length, 1);
      assert.equal(res.stale[0]!.id, 'item-1');
      assert.ok(seenRequests.some(r => r.method === 'GET' && r.path.endsWith('/items')));
      assert.ok(seenRequests.some(r => r.method === 'GET' && r.path.endsWith('/master_products')));
      assert.ok(
        seenRequests.some(
          r =>
            r.method === 'POST' &&
            r.path.endsWith('/rpc/refresh_item_stats') &&
            (r.rpcBody as { p_item_id?: string })?.p_item_id === 'item-1'
        )
      );

      // Real client handles HTTP error response from RPC cleanly.
      const failingClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async input => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            if (parsedUrl.pathname.endsWith('/rpc/refresh_item_stats')) {
              return new Response(JSON.stringify({ message: 'rpc failed\u0000' }), {
                status: 400,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (parsedUrl.pathname.endsWith('/items')) {
              return new Response(
                JSON.stringify([
                  {
                    id: 'item-1',
                    slug: 'iphone-16',
                    min_price: 0,
                    max_price: 0,
                    price_variant_count: 0,
                  },
                ]),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            return new Response(
              JSON.stringify([{ id: 'v1', item_id: 'item-1', min_price: 500, max_price: 700 }]),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          },
        },
      }).schema('rate');

      await assert.rejects(
        () =>
          repairItemRollupsWith(failingClient as unknown as RateSupabaseClient, {
            apply: true,
            expect: 1,
          }),
        /refresh_item_stats failed for iphone-16: rpc failed \(0 refreshed before it\)/
      );
    }
  );
});

test('findStaleItemRollups processes > 50_000 catalog rows without silent truncation and fails closed above 2_000_000 (#2931 regression)', async () => {
  // 1. Paginated catalog with 50_005 items and 50_005 variants where the stale row is at index 50_004.
  const pagedItems = Array.from({ length: 50_005 }, (_, i) => {
    const id = `item-${String(i + 1).padStart(6, '0')}`;
    const isTail = i === 50_004;
    return {
      id,
      slug: `slug-${id}`,
      min_price: isTail ? 0 : 100,
      max_price: isTail ? 0 : 200,
      price_variant_count: isTail ? 0 : 1,
    };
  });
  const pagedVariants = Array.from({ length: 50_005 }, (_, i) => ({
    id: `var-${String(i + 1).padStart(6, '0')}`,
    item_id: `item-${String(i + 1).padStart(6, '0')}`,
    min_price: 100,
    max_price: 200,
  }));

  const largeClient = new MockClassSupabaseClient(op => {
    const [from, to] = op.rangeBounds ?? [0, 999];
    const source = op.table === 'items' ? pagedItems : pagedVariants;
    return { data: source.slice(from, to + 1), error: null };
  });

  const largeRes = await findStaleItemRollups(largeClient as unknown as RateSupabaseClient);
  assert.equal(largeRes.scanned, 50_005);
  assert.equal(largeRes.stale.length, 1);
  assert.equal(largeRes.stale[0]!.id, 'item-050005');

  // 2. Single sparse response of length 50_005 with valid entries past index 50_000 is not truncated.
  const sparseTailItems = new Array<Record<string, unknown>>(50_005);
  sparseTailItems[50_004] = {
    id: 'item-sparse-tail',
    slug: 'slug-sparse-tail',
    min_price: 0,
    max_price: 0,
    price_variant_count: 0,
  };
  const sparseTailVariants = new Array<Record<string, unknown>>(50_005);
  sparseTailVariants[50_004] = {
    id: 'var-sparse-tail',
    item_id: 'item-sparse-tail',
    min_price: 300,
    max_price: 450,
  };
  const sparseLargeClient = new MockClassSupabaseClient(op => {
    const [from] = op.rangeBounds ?? [0, 999];
    if (from > 0) return { data: [], error: null };
    return { data: op.table === 'items' ? sparseTailItems : sparseTailVariants, error: null };
  });
  const sparseRes = await findStaleItemRollups(sparseLargeClient as unknown as RateSupabaseClient);
  assert.equal(sparseRes.scanned, 1);
  assert.equal(sparseRes.stale.length, 1);
  assert.equal(sparseRes.stale[0]!.id, 'item-sparse-tail');
  assert.deepEqual(sparseRes.stale[0]!.expected, { min: 300, max: 450, variants: 1 });

  // 3. Oversized (> 2_000_000) single page array fails closed on both items and variants.
  const oversizedItemsClient = new MockClassSupabaseClient(op => {
    if (op.table === 'items') {
      return { data: new Array<unknown>(2_000_001), error: null };
    }
    return { data: [], error: null };
  });
  await assert.rejects(
    () => findStaleItemRollups(oversizedItemsClient as unknown as RateSupabaseClient),
    /Catalog array exceeds maximum length 2000000/
  );

  const oversizedVariantsClient = new MockClassSupabaseClient(op => {
    if (op.table === 'items') {
      return { data: [], error: null };
    }
    return { data: new Array<unknown>(2_000_001), error: null };
  });
  await assert.rejects(
    () => findStaleItemRollups(oversizedVariantsClient as unknown as RateSupabaseClient),
    /Catalog array exceeds maximum length 2000000/
  );

  // 4. Multi-page responses totaling > 2_000_000 rows fail closed cleanly (2,500 rows/page hits
  // the 2,000,000-row cap at 801 pages before MAX_ROLLUP_PAGES = 1,000).
  const oversizedPageBatch = Array.from({ length: 2500 }, (_, i) => ({
    id: `i-${i}`,
    slug: `s-${i}`,
    min_price: 0,
    max_price: 0,
    price_variant_count: 0,
  }));
  const multiPageOverflowClient = new MockClassSupabaseClient(() => ({
    data: oversizedPageBatch,
    error: null,
  }));
  await assert.rejects(
    () => findStaleItemRollups(multiPageOverflowClient as unknown as RateSupabaseClient),
    /Catalog array exceeds maximum length 2000000/
  );
});
