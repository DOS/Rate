import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import type { ImageProbe } from '../image-probe.js';
import {
  parseDeadImageArgs,
  planDeadImageRepairs,
  repairDeadImagesWith,
  type DeadImageRepairArgs,
} from '../jobs/repair-dead-images.js';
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
  op: 'select' | 'update';
  table: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  orderOpts?: unknown;
  rangeBounds?: [number, number];
  updateValues?: unknown;
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;
  private orderOpts?: unknown;
  private rangeBounds?: [number, number];

  constructor(
    private readonly op: 'select' | 'update',
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    filters: Array<[string, string, unknown]> = [],
    private readonly updateValues?: unknown,
    orderCol?: string,
    orderOpts?: unknown,
    rangeBounds?: [number, number]
  ) {
    this.filters = [...filters];
    this.orderCol = orderCol;
    this.orderOpts = orderOpts;
    this.rangeBounds = rangeBounds;
  }

  eq(col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      [...this.filters, ['eq', col, val]],
      this.updateValues,
      this.orderCol,
      this.orderOpts,
      this.rangeBounds
    );
  }

  order(col: string, opts?: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.filters,
      this.updateValues,
      col,
      opts,
      this.rangeBounds
    );
  }

  range(from: number, to: number): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.filters,
      this.updateValues,
      this.orderCol,
      this.orderOpts,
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
        orderOpts: this.orderOpts,
        rangeBounds: this.rangeBounds,
        updateValues: this.updateValues,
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

  update(values: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder('update', this.table, this.handler, [], values);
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

const probeFrom =
  (dead: readonly string[]): ImageProbe =>
  async url =>
    dead.includes(url) ? 'dead' : 'ok';

test('parseDeadImageArgs guards non-array, sparse, oversized, non-string, control-char, and throwing-getter argv', async () => {
  await withPollutedPrototypes(
    {
      apply: true,
      expect: 99,
    },
    {
      0: '--apply',
    },
    () => {
      assert.throws(() => parseDeadImageArgs(null as unknown as string[]), /array/);
      assert.throws(() => parseDeadImageArgs(undefined as unknown as string[]), /array/);
      assert.throws(
        () => parseDeadImageArgs({ 0: '--apply', length: 1 } as unknown as string[]),
        /array/
      );

      const sparse = new Array<string>(2);
      sparse[1] = '--apply';
      assert.throws(() => parseDeadImageArgs(sparse), /sparse/);

      const huge = new Array<string>(50_001);
      assert.throws(() => parseDeadImageArgs(huge), /bounds/);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(() => parseDeadImageArgs(throwingLengthProxy as unknown as string[]), /length/);

      const throwingElem = ['--apply'];
      Object.defineProperty(throwingElem, 0, {
        configurable: true,
        get() {
          throw new Error('arg getter exploded');
        },
      });
      assert.throws(() => parseDeadImageArgs(throwingElem), /could not be read/);

      assert.throws(() => parseDeadImageArgs([123 as unknown as string]), /string/);
      assert.throws(() => parseDeadImageArgs([null as unknown as string]), /string/);
      assert.throws(() => parseDeadImageArgs(['--expect', 42 as unknown as string]), /string/);

      assert.throws(() => parseDeadImageArgs(['--apply\u0000']), /invalid characters/);
      assert.throws(() => parseDeadImageArgs(['--expect', '3\n']), /invalid characters/);
      assert.throws(() => parseDeadImageArgs(['x'.repeat(65_537)]), /length bounds/);
      assert.throws(() => parseDeadImageArgs(['--apply', '--apply']), /repeated/);
      assert.throws(() => parseDeadImageArgs(['--expect', '1', '--expect', '2']), /repeated/);
      assert.throws(() => parseDeadImageArgs(['--expect']), /needs a value/);
      assert.throws(() => parseDeadImageArgs(['--expect', '--apply']), /needs a value/);
      assert.throws(
        () => parseDeadImageArgs(['--expect', '99999999999999999999999']),
        /whole number/
      );

      assert.deepEqual(parseDeadImageArgs([]), { apply: false });
      assert.deepEqual(parseDeadImageArgs(['--apply', '--expect', '2']), {
        apply: true,
        expect: 2,
      });
    }
  );
});

test('planDeadImageRepairs and repairDeadImagesWith guard prototype pollution, throwing getters, sparse/non-plain rows, and null-prototype objects', async () => {
  class MasterClass {
    id = 'master-class';
    slug = 'slug-class';
    images = ['https://c.example/dead.png'];
    thumbnail = 'https://c.example/dead.png';
  }

  const deadUrl = 'https://c.example/dead.png';
  const liveUrl = 'https://c.example/live.png';
  const listingLiveUrl = 'https://m.example/listing-live.png';

  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      update: () => {
        throw new Error('polluted Object.prototype.update called');
      },
      eq: () => {
        throw new Error('polluted Object.prototype.eq called');
      },
      order: () => {
        throw new Error('polluted Object.prototype.order called');
      },
      range: () => {
        throw new Error('polluted Object.prototype.range called');
      },
      error: { message: 'polluted Object.prototype.error' },
      message: 'polluted Object.prototype.message',
      data: [{ id: 'polluted-row', slug: 'polluted', images: [deadUrl], thumbnail: deadUrl }],
      apply: true,
      expect: 0,
      id: 'polluted-id',
      slug: 'polluted-slug',
      images: [deadUrl],
      thumbnail: deadUrl,
    },
    {
      0: {
        id: 'polluted-array-master',
        slug: 'polluted-array-slug',
        images: [deadUrl],
        thumbnail: deadUrl,
      },
    },
    async () => {
      const throwingIdMaster = {
        id: 'm-throw-id',
        slug: 'throw-id',
        images: [deadUrl],
        thumbnail: deadUrl,
      };
      withThrowingGetter(throwingIdMaster, 'id');

      const throwingImagesMaster = {
        id: 'm-throw-images',
        slug: 'throw-images',
        images: [deadUrl],
        thumbnail: deadUrl,
      };
      withThrowingGetter(throwingImagesMaster, 'images');

      const throwingThumbMaster = {
        id: 'm-throw-thumb',
        slug: 'throw-thumb',
        images: [deadUrl],
        thumbnail: deadUrl,
      };
      withThrowingGetter(throwingThumbMaster, 'thumbnail');

      const throwingSlugMaster = {
        id: 'm-throw-slug',
        slug: 'throw-slug',
        images: [liveUrl],
        thumbnail: liveUrl,
      };
      withThrowingGetter(throwingSlugMaster, 'slug');

      // Embedded images array with sparse hole and > 100 items: hole is skipped, bounded to 100.
      const sparseImages = new Array<unknown>(120);
      sparseImages[1] = deadUrl;
      sparseImages[2] = 'https://c.example/bad\u0000.png';
      for (let i = 3; i < 120; i++) {
        sparseImages[i] = i === 105 ? liveUrl : deadUrl;
      }

      const masterRows = new Array<unknown>(11);
      masterRows[1] = new Date();
      masterRows[2] = new Map();
      masterRows[3] = new MasterClass();
      masterRows[4] = throwingIdMaster;
      masterRows[5] = throwingImagesMaster;
      masterRows[6] = throwingThumbMaster;
      masterRows[7] = {
        id: '__proto__',
        slug: 'unsafe-id',
        images: [deadUrl],
        thumbnail: deadUrl,
      };
      masterRows[8] = throwingSlugMaster;
      masterRows[9] = {
        id: 'm-bounded-embed',
        slug: 'bounded-embed\nline',
        images: sparseImages,
        thumbnail: deadUrl,
      };
      masterRows[10] = nullProto({
        id: 'm-null-proto',
        slug: 'slug-null-proto',
        images: [deadUrl],
        thumbnail: deadUrl,
      });

      const throwingListing = { images: [listingLiveUrl] };
      withThrowingGetter(throwingListing, 'images');

      const sparseListingImages = new Array<unknown>(3);
      sparseListingImages[1] = listingLiveUrl;
      sparseListingImages[2] = 12345;

      const listingRowsByCluster: Record<string, unknown[]> = {
        // m-bounded-embed had liveUrl only at index 105 (beyond MAX_EMBED_ARRAY_ITEMS=100), so it looks up listings.
        'm-bounded-embed': (() => {
          const arr = new Array<unknown>(4);
          arr[1] = new Date();
          arr[2] = throwingListing;
          arr[3] = nullProto({ images: sparseListingImages });
          return arr;
        })(),
        'm-null-proto': [{ images: [deadUrl] }, { images: ['https://c.example/with-ctrl\n.png'] }],
      };

      const classClient = new MockClassSupabaseClient(op => {
        if (op.op === 'update') {
          // Missing own `error` property must ignore polluted Object.prototype.error.
          return { data: null };
        }
        const [from] = op.rangeBounds ?? [0, 999];
        if (from > 0) return { data: [], error: null };
        if (op.table === 'master_products') {
          return { data: masterRows, error: null };
        }
        const clusterId = op.filters.find(([, col]) => col === 'cluster_id')?.[2] as string;
        return { data: listingRowsByCluster[clusterId] ?? [], error: null };
      });

      const planned = await planDeadImageRepairs(
        classClient as unknown as RateSupabaseClient,
        probeFrom([deadUrl])
      );
      // Valid scanned masters: m-throw-slug (keep), m-bounded-embed (replace from listing), m-null-proto (none).
      assert.equal(planned.scanned, 3);
      assert.equal(planned.replace.length, 1);
      assert.equal(planned.replace[0]!.id, 'm-bounded-embed');
      assert.equal(planned.replace[0]!.slug, 'bounded-embed line');
      assert.equal(planned.replace[0]!.plan.fromListing, true);
      assert.deepEqual(planned.replace[0]!.plan.images, [listingLiveUrl]);
      assert.equal(planned.none.length, 1);
      assert.equal(planned.none[0]!.id, 'm-null-proto');

      const applied = await repairDeadImagesWith(
        classClient as unknown as RateSupabaseClient,
        nullProto<DeadImageRepairArgs>({ apply: true, expect: 1 }),
        probeFrom([deadUrl])
      );
      assert.equal(applied.written, 1);
      assert.deepEqual(
        classClient.ops
          .filter(o => o.op === 'update')
          .map(o => ({ table: o.table, filters: o.filters, values: o.updateValues })),
        [
          {
            table: 'master_products',
            filters: [
              ['eq', 'id', 'm-bounded-embed'],
              ['eq', 'status', 'published'],
            ],
            values: {
              images: [listingLiveUrl],
              thumbnail: listingLiveUrl,
            },
          },
        ]
      );

      // repairDeadImagesWith rejects non-plain args, invalid apply/expect, throwing getters, and invalid probe.
      await assert.rejects(
        () =>
          repairDeadImagesWith(
            classClient as unknown as RateSupabaseClient,
            null as never,
            probeFrom([])
          ),
        /plain args object/
      );
      await assert.rejects(
        () =>
          repairDeadImagesWith(
            classClient as unknown as RateSupabaseClient,
            new Date() as unknown as DeadImageRepairArgs,
            probeFrom([])
          ),
        /plain args object/
      );
      await assert.rejects(
        () =>
          repairDeadImagesWith(
            classClient as unknown as RateSupabaseClient,
            {} as DeadImageRepairArgs,
            probeFrom([])
          ),
        /args\.apply to be a boolean/
      );
      const throwingArgs = { apply: false } as DeadImageRepairArgs;
      withThrowingGetter(throwingArgs, 'expect');
      await assert.rejects(
        () =>
          repairDeadImagesWith(
            classClient as unknown as RateSupabaseClient,
            throwingArgs,
            probeFrom([])
          ),
        /could not read args\.expect/
      );
      await assert.rejects(
        () =>
          repairDeadImagesWith(
            classClient as unknown as RateSupabaseClient,
            { apply: false, expect: -1 },
            probeFrom([])
          ),
        /whole number/
      );
      await assert.rejects(
        () =>
          planDeadImageRepairs(
            classClient as unknown as RateSupabaseClient,
            'not-a-fn' as unknown as ImageProbe
          ),
        /probe function/
      );
      await assert.rejects(
        () =>
          repairDeadImagesWith(
            classClient as unknown as RateSupabaseClient,
            { apply: false },
            null as unknown as ImageProbe
          ),
        /probe function/
      );

      // Plain `{}` client fails closed without invoking polluted Object.prototype.from.
      await assert.rejects(
        () => planDeadImageRepairs({} as unknown as RateSupabaseClient, probeFrom([])),
        /method "from" is not available/
      );

      // Client missing `update` method fails closed on --apply without invoking Object.prototype.update.
      const readOnlyClient = {
        from(table: string) {
          if (table === 'master_products') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    order: () => ({
                      range: () =>
                        Promise.resolve({
                          data: [
                            {
                              id: 'm1',
                              slug: 's1',
                              images: [deadUrl, liveUrl],
                              thumbnail: deadUrl,
                            },
                          ],
                          error: null,
                        }),
                    }),
                  }),
                }),
              }),
            };
          }
          return {};
        },
      };
      await assert.rejects(
        () =>
          repairDeadImagesWith(
            readOnlyClient as unknown as RateSupabaseClient,
            { apply: true, expect: 1 },
            probeFrom([deadUrl])
          ),
        /method "update" is not available/
      );

      // Error object missing `message` and throwing error getters fail closed without reading Object.prototype.message.
      const emptyReadErrClient = new MockClassSupabaseClient(() => ({ data: null, error: {} }));
      await assert.rejects(
        () =>
          planDeadImageRepairs(emptyReadErrClient as unknown as RateSupabaseClient, probeFrom([])),
        /Failed to read master_products: unknown error/
      );

      const throwingUpdateErrObj = withThrowingGetter({} as Record<string, unknown>, 'message');
      const throwingUpdateErrClient = new MockClassSupabaseClient(op => {
        if (op.op === 'update') return { data: null, error: throwingUpdateErrObj };
        return {
          data: [{ id: 'm1', slug: 's1', images: [deadUrl, liveUrl], thumbnail: deadUrl }],
          error: null,
        };
      });
      await assert.rejects(
        () =>
          repairDeadImagesWith(
            throwingUpdateErrClient as unknown as RateSupabaseClient,
            { apply: true, expect: 1 },
            probeFrom([deadUrl])
          ),
        /Updating s1 failed: unknown error \(0 written before it\)/
      );

      const throwingResErrorProp = withThrowingGetter(
        { data: null } as Record<string, unknown>,
        'error'
      );
      const throwingResErrorClient = new MockClassSupabaseClient(op => {
        if (op.op === 'update') return throwingResErrorProp;
        return {
          data: [{ id: 'm1', slug: 's1', images: [deadUrl, liveUrl], thumbnail: deadUrl }],
          error: null,
        };
      });
      await assert.rejects(
        () =>
          repairDeadImagesWith(
            throwingResErrorClient as unknown as RateSupabaseClient,
            { apply: true, expect: 1 },
            probeFrom([deadUrl])
          ),
        /Updating s1 failed: unknown error \(0 written before it\)/
      );
    }
  );
});

test('planDeadImageRepairs and repairDeadImagesWith support real @supabase/supabase-js createClient with custom fetch under prototype pollution', async () => {
  const deadUrl = 'https://c.example/dead.png';
  const liveUrl = 'https://m.example/live.png';

  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      update: () => {
        throw new Error('polluted Object.prototype.update called');
      },
      eq: () => {
        throw new Error('polluted Object.prototype.eq called');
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
      const seenRequests: Array<{ method: string; path: string; body?: unknown }> = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            const pathTail = parsedUrl.pathname.split('/').pop() ?? '';
            const method = (init?.method ?? 'GET').toUpperCase();
            const body =
              method === 'PATCH' && typeof init?.body === 'string'
                ? (JSON.parse(init.body) as unknown)
                : undefined;
            seenRequests.push({ method, path: parsedUrl.pathname, body });

            if (pathTail === 'master_products' && method === 'PATCH') {
              return new Response(null, { status: 204 });
            }
            if (pathTail === 'master_products' && method === 'GET') {
              return new Response(
                JSON.stringify([
                  {
                    id: 'm1',
                    slug: 'fixable-master',
                    images: [deadUrl],
                    thumbnail: deadUrl,
                  },
                  {
                    id: 'm2',
                    slug: 'healthy-master',
                    images: [liveUrl],
                    thumbnail: liveUrl,
                  },
                ]),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            if (pathTail === 'products' && method === 'GET') {
              return new Response(JSON.stringify([{ images: [liveUrl] }]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      const res = await repairDeadImagesWith(
        realClient as unknown as RateSupabaseClient,
        { apply: true, expect: 1 },
        probeFrom([deadUrl])
      );
      assert.equal(res.scanned, 2);
      assert.equal(res.written, 1);
      assert.equal(res.replace.length, 1);
      assert.equal(res.replace[0]!.id, 'm1');
      assert.ok(seenRequests.some(r => r.method === 'GET' && r.path.endsWith('/master_products')));
      assert.ok(seenRequests.some(r => r.method === 'GET' && r.path.endsWith('/products')));
      assert.ok(
        seenRequests.some(
          r =>
            r.method === 'PATCH' &&
            r.path.endsWith('/master_products') &&
            (r.body as { thumbnail?: string })?.thumbnail === liveUrl
        )
      );

      // Real client handles HTTP error response on PATCH cleanly.
      const failingClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            const method = (init?.method ?? 'GET').toUpperCase();
            if (parsedUrl.pathname.endsWith('/master_products') && method === 'PATCH') {
              return new Response(JSON.stringify({ message: 'update failed\u0000' }), {
                status: 400,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (parsedUrl.pathname.endsWith('/master_products') && method === 'GET') {
              return new Response(
                JSON.stringify([
                  { id: 'm1', slug: 'fixable-master', images: [deadUrl], thumbnail: deadUrl },
                ]),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            return new Response(JSON.stringify([{ images: [liveUrl] }]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      await assert.rejects(
        () =>
          repairDeadImagesWith(
            failingClient as unknown as RateSupabaseClient,
            { apply: true, expect: 1 },
            probeFrom([deadUrl])
          ),
        /Updating fixable-master failed: update failed \(0 written before it\)/
      );
    }
  );
});

test('planDeadImageRepairs processes > 50_000 catalog rows without silent truncation and fails closed above 2_000_000 (#2931 regression)', async () => {
  const deadUrl = 'https://c.example/dead.png';
  const liveUrl = 'https://c.example/live.png';
  const listingLiveUrl = 'https://m.example/listing-live.png';

  // 1. Paginated catalog with 50_005 masters where the fixable master is at index 50_004.
  const pagedMasters = Array.from({ length: 50_005 }, (_, i) => {
    const id = `master-${String(i + 1).padStart(6, '0')}`;
    const isTail = i === 50_004;
    return {
      id,
      slug: `slug-${id}`,
      images: isTail ? [deadUrl] : [liveUrl],
      thumbnail: isTail ? deadUrl : liveUrl,
    };
  });
  const largeClient = new MockClassSupabaseClient(op => {
    const [from, to] = op.rangeBounds ?? [0, 999];
    if (op.table === 'master_products') {
      return { data: pagedMasters.slice(from, to + 1), error: null };
    }
    if (from > 0) return { data: [], error: null };
    return { data: [{ images: [listingLiveUrl] }], error: null };
  });

  const largeRes = await planDeadImageRepairs(
    largeClient as unknown as RateSupabaseClient,
    probeFrom([deadUrl])
  );
  assert.equal(largeRes.scanned, 50_005);
  assert.equal(largeRes.replace.length, 1);
  assert.equal(largeRes.replace[0]!.id, 'master-050005');
  assert.equal(largeRes.replace[0]!.plan.thumbnail, listingLiveUrl);

  // 2. Single sparse master_products and products responses of length 50_005 keep entries past index 50_000.
  const sparseTailMasters = new Array<Record<string, unknown>>(50_005);
  sparseTailMasters[50_004] = {
    id: 'master-sparse-tail',
    slug: 'slug-sparse-tail',
    images: [deadUrl],
    thumbnail: deadUrl,
  };
  const sparseTailListings = new Array<Record<string, unknown>>(50_005);
  sparseTailListings[50_004] = {
    images: [listingLiveUrl],
  };
  const sparseLargeClient = new MockClassSupabaseClient(op => {
    const [from] = op.rangeBounds ?? [0, 999];
    if (from > 0) return { data: [], error: null };
    return {
      data: op.table === 'master_products' ? sparseTailMasters : sparseTailListings,
      error: null,
    };
  });
  const sparseRes = await planDeadImageRepairs(
    sparseLargeClient as unknown as RateSupabaseClient,
    probeFrom([deadUrl])
  );
  assert.equal(sparseRes.scanned, 1);
  assert.equal(sparseRes.replace.length, 1);
  assert.equal(sparseRes.replace[0]!.id, 'master-sparse-tail');
  assert.equal(sparseRes.replace[0]!.plan.thumbnail, listingLiveUrl);

  // 3. Oversized (> 2_000_000) single page array fails closed on both master_products and products.
  const oversizedMastersClient = new MockClassSupabaseClient(op => {
    if (op.table === 'master_products') {
      return { data: new Array<unknown>(2_000_001), error: null };
    }
    return { data: [], error: null };
  });
  await assert.rejects(
    () =>
      planDeadImageRepairs(oversizedMastersClient as unknown as RateSupabaseClient, probeFrom([])),
    /Catalog array exceeds maximum length 2000000/
  );

  const oversizedListingsClient = new MockClassSupabaseClient(op => {
    if (op.table === 'master_products') {
      const [from] = op.rangeBounds ?? [0, 999];
      if (from > 0) return { data: [], error: null };
      return {
        data: [{ id: 'm1', slug: 's1', images: [deadUrl], thumbnail: deadUrl }],
        error: null,
      };
    }
    return { data: new Array<unknown>(2_000_001), error: null };
  });
  await assert.rejects(
    () =>
      planDeadImageRepairs(
        oversizedListingsClient as unknown as RateSupabaseClient,
        probeFrom([deadUrl])
      ),
    /Catalog array exceeds maximum length 2000000/
  );

  // 4. Multi-page responses totaling > 2_000_000 rows fail closed on both master_products and products.
  const pageOfThousand = Array.from({ length: 1000 }, (_, i) => ({
    id: `m-${i}`,
    slug: `s-${i}`,
    images: [liveUrl],
    thumbnail: liveUrl,
  }));
  const multiPageMastersOverflow = new MockClassSupabaseClient(() => ({
    data: pageOfThousand,
    error: null,
  }));
  await assert.rejects(
    () =>
      planDeadImageRepairs(
        multiPageMastersOverflow as unknown as RateSupabaseClient,
        probeFrom([deadUrl])
      ),
    /Catalog array exceeds maximum length 2000000/
  );

  const pageOfHundredListings = Array.from({ length: 100 }, () => ({ images: [deadUrl] }));
  const multiPageListingsOverflow = new MockClassSupabaseClient(op => {
    if (op.table === 'master_products') {
      const [from] = op.rangeBounds ?? [0, 999];
      if (from > 0) return { data: [], error: null };
      return {
        data: [{ id: 'm1', slug: 's1', images: [deadUrl], thumbnail: deadUrl }],
        error: null,
      };
    }
    return { data: pageOfHundredListings, error: null };
  });
  await assert.rejects(
    () =>
      planDeadImageRepairs(
        multiPageListingsOverflow as unknown as RateSupabaseClient,
        probeFrom([deadUrl])
      ),
    /Catalog array exceeds maximum length 2000000/
  );
});
