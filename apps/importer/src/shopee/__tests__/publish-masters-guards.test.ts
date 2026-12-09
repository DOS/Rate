/**
 * Hardening tests for DOS/Rate#2954: prototype pollution, throwing getters,
 * sparse arrays, non-plain DB rows, unsafe object keys, class-based Supabase
 * clients, real @supabase/supabase-js createClient, and #2931 catalog array
 * caps (> 50,000 non-truncation and 2,000,001 fail-closed) in publish-masters.ts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import type { ProductSpecifications } from '@repo/shared-data';
import type { FlagshipDeviceSeed } from '../flagship-seed-data.js';
import {
  CORE_TECH_CATEGORY_SLUGS,
  WAVE_E_ALL_CATEGORY_SLUGS,
  WAVE_E_CATEGORY_SLUGS,
  crawledPublishBlockers,
  isCrawledPublishArgs,
  parsePublishMastersArgs,
  publishBlockers,
  publishCrawledMasters,
  publishSeedMasters,
  publishSeedMastersWith,
  refreshItemRollupAfterPublish,
  runCrawledPublish,
  runPublishMastersCli,
  type CrawledListingRow,
  type CrawledMasterRow,
  type CrawledPlaceDetailRow,
  type CrawledPublishContext,
  type PublishMastersArgs,
} from '../jobs/publish-masters.js';
import type { RateSupabaseClient } from '../types.js';

const SAMPLE_IMG = 'https://cdn.rate.vn/devices/sample-phone.jpg';
const TV_IMG = 'https://cdn.rate.vn/tvs/lg-oled55c4.jpg';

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

function makePhoneSpecs(): ProductSpecifications {
  return {
    category_slug: 'smartphones',
    availability: { status: 'Available' },
    design: { dimensions: '147 x 71 x 7.8 mm' },
    display: { size: '6.1 inches' },
    hardware: { chipset: 'A18' },
    battery: { capacity_mah: 3561 },
    camera: { main_camera: '48 MP', second_camera: '12 MP' },
    connectivity: { wifi: 'Wi-Fi 7' },
    cellular: { network_technology: 'GSM / LTE / 5G' },
    multimedia: { loudspeaker: 'Stereo' },
    regulatory: { certifications: 'CE' },
  } as ProductSpecifications;
}

function makeSeed(overrides: Partial<FlagshipDeviceSeed> = {}): FlagshipDeviceSeed {
  return {
    name: 'Apple iPhone 17e 256GB',
    brand: 'Apple',
    model: 'iPhone 17e',
    categorySlug: 'smartphones',
    slug: 'apple-iphone-17e-256gb',
    model_key: 'apple:iphone-17e:256gb',
    variant_name: '256GB',
    description: 'Flagship phone',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.1,
    battery_mah: 4000,
    has_5g: true,
    colors: ['Black'],
    images: [SAMPLE_IMG],
    key_specs: { display: '6.1 inch' },
    specifications: makePhoneSpecs(),
    ...overrides,
  };
}

function makeSeedDraftRow(
  seed: FlagshipDeviceSeed,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'seed-master-1',
    model_key: seed.model_key,
    slug: seed.slug,
    status: 'draft',
    category_id: 'cat-smartphones',
    images: [...seed.images],
    thumbnail: seed.images[0],
    specifications: makePhoneSpecs(),
    item_id: 'item-seed-1',
    ...overrides,
  };
}

function makeCrawledMaster(
  overrides: Record<string, unknown> = {},
  categorySlug = 'tvs'
): CrawledMasterRow {
  return {
    id: 'master-tv-1',
    model_key: 'lg:oled55c4:unknown',
    slug: 'lg-oled55c4',
    name: 'LG OLED55C4',
    brand: 'LG',
    status: 'draft',
    category_id: `cat-${categorySlug}`,
    entity_type: 'product',
    images: [TV_IMG],
    thumbnail: TV_IMG,
    specifications: {
      category_slug: categorySlug,
      availability: { status: 'Available' },
    },
    ...overrides,
  };
}

interface QueryOperation {
  op: 'select' | 'update' | 'rpc';
  table: string;
  columns?: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  limitN?: number;
  payload?: unknown;
  single?: boolean;
  rpcArgs?: unknown;
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;

  constructor(
    private readonly op: 'select' | 'update' | 'rpc',
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    private readonly columns?: string,
    filters: Array<[string, string, unknown]> = [],
    private readonly payload?: unknown,
    private readonly rpcArgs?: unknown
  ) {
    this.filters = [...filters];
  }

  private next(opName: string, col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.columns,
      [...this.filters, [opName, col, val]],
      this.payload,
      this.rpcArgs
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
      this.rpcArgs
    );
  }

  eq(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('eq', col, val);
  }

  in(col: string, vals: unknown[]): MockClassFilterBuilder {
    return this.next('in', col, vals);
  }

  gt(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('gt', col, val);
  }

  order(col: string): MockClassFilterBuilder {
    const next = new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.columns,
      this.filters,
      this.payload,
      this.rpcArgs
    );
    next.orderCol = col;
    return next;
  }

  limit(n: number): Promise<{ data?: unknown; error?: unknown }> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        columns: this.columns,
        filters: this.filters,
        orderCol: this.orderCol,
        limitN: n,
        payload: this.payload,
        rpcArgs: this.rpcArgs,
      })
    );
  }

  maybeSingle(): Promise<{ data?: unknown; error?: unknown }> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        columns: this.columns,
        filters: this.filters,
        orderCol: this.orderCol,
        payload: this.payload,
        single: true,
        rpcArgs: this.rpcArgs,
      })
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
        payload: this.payload,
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

  rpc(fnName: string, args: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      'rpc',
      fnName,
      op => {
        this.ops.push(op);
        return this.handler(op);
      },
      undefined,
      [],
      undefined,
      args
    );
  }
}

test('exported category constants and signatures remain intact', () => {
  assert.ok(CORE_TECH_CATEGORY_SLUGS instanceof Set);
  assert.ok(CORE_TECH_CATEGORY_SLUGS.has('smartphones'));
  assert.ok(Array.isArray(WAVE_E_ALL_CATEGORY_SLUGS));
  assert.ok(WAVE_E_ALL_CATEGORY_SLUGS.length > 0);
  assert.ok(WAVE_E_CATEGORY_SLUGS instanceof Set);
  assert.ok(WAVE_E_CATEGORY_SLUGS.has('tvs'));
});

test('parsePublishMastersArgs and isCrawledPublishArgs guard non-array, sparse, oversized, throwing-getter, control-char, and polluted inputs', async () => {
  await withPollutedPrototypes(
    {
      crawled: true,
      apply: true,
      expect: 99,
      limit: 10,
      only: ['polluted:key:1'],
      categories: ['tvs'],
    },
    {
      0: '--crawled',
    },
    () => {
      assert.throws(() => parsePublishMastersArgs(null as unknown as string[]), /array/);
      assert.throws(() => parsePublishMastersArgs(undefined as unknown as string[]), /array/);
      assert.throws(
        () => parsePublishMastersArgs({ 0: '--crawled', length: 1 } as unknown as string[]),
        /array/
      );

      const sparse = new Array<string>(2);
      sparse[1] = '--crawled';
      assert.throws(() => parsePublishMastersArgs(sparse), /sparse/);

      const huge = new Array<string>(50_001);
      assert.throws(() => parsePublishMastersArgs(huge), /bounds/);

      const throwingLen = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length boom');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(() => parsePublishMastersArgs(throwingLen as unknown as string[]), /length/);

      const throwingEl: string[] = [];
      withThrowingGetter(throwingEl, '0');
      assert.throws(() => parsePublishMastersArgs(throwingEl), /could not be read/);

      assert.throws(() => parsePublishMastersArgs([42 as unknown as string]), /must be a string/);
      assert.throws(() => parsePublishMastersArgs(['--only', 'a'.repeat(65_537)]), /length bounds/);
      assert.throws(() => parsePublishMastersArgs(['--only', 'apple:iphone:1\u0000']), /invalid/);

      const seedParsed = parsePublishMastersArgs(['--only', 'apple:iphone-17e:256gb']);
      assert.deepEqual(seedParsed, {
        only: ['apple:iphone-17e:256gb'],
        apply: false,
      });
      assert.equal(isCrawledPublishArgs(seedParsed), false);
      assert.equal(isCrawledPublishArgs(null as unknown as PublishMastersArgs), false);
      assert.equal(isCrawledPublishArgs(new Date() as unknown as PublishMastersArgs), false);
      assert.equal(
        isCrawledPublishArgs(nullProto({ crawled: true }) as unknown as PublishMastersArgs),
        true
      );
    }
  );
});

test('publishBlockers resists prototype pollution, sparse images, throwing getters, and non-plain objects', async () => {
  const seed = makeSeed();
  const validRow = makeSeedDraftRow(seed);

  await withPollutedPrototypes(
    {
      slug: seed.slug,
      category_id: 'cat-smartphones',
      images: [SAMPLE_IMG],
      thumbnail: SAMPLE_IMG,
      specifications: makePhoneSpecs(),
      camera: { main_camera: '48 MP', second_camera: '12 MP' },
      main_camera: '48 MP',
      second_camera: '12 MP',
      availability: { status: 'Available' },
      display: { size: '6.1 inches' },
    },
    {
      0: SAMPLE_IMG,
    },
    () => {
      assert.deepEqual(publishBlockers(null as never, seed, 'cat-smartphones'), [
        'master row must be a plain object',
      ]);
      assert.deepEqual(publishBlockers(new Date() as never, seed, 'cat-smartphones'), [
        'master row must be a plain object',
      ]);
      assert.deepEqual(publishBlockers(validRow as never, new Date() as never, 'cat-smartphones'), [
        'seed must be a plain object',
      ]);

      // Empty row must not inherit polluted slug/category/images/thumbnail/specs from Object.prototype.
      const emptyBlockers = publishBlockers({} as never, seed, 'cat-smartphones');
      assert.ok(emptyBlockers.includes('no slug'));
      assert.ok(emptyBlockers.includes('no category'));
      assert.ok(emptyBlockers.some(b => b.includes('images')));
      assert.ok(emptyBlockers.some(b => b.includes('thumbnail')));
      assert.ok(emptyBlockers.includes('specifications fail ProductSpecificationsSchema'));
      assert.ok(emptyBlockers.includes('missing camera.main_camera'));

      // Sparse row.images must never pick up Array.prototype[0].
      const sparseImgs = new Array<string>(1);
      const sparseBlockers = publishBlockers(
        { ...validRow, images: sparseImgs } as never,
        seed,
        'cat-smartphones'
      );
      assert.ok(sparseBlockers.some(b => b.includes('images')));

      const holeTrailingImgs = [SAMPLE_IMG];
      holeTrailingImgs.length = 2;
      const holeTrailingBlockers = publishBlockers(
        { ...validRow, images: holeTrailingImgs } as never,
        seed,
        'cat-smartphones'
      );
      assert.ok(holeTrailingBlockers.some(b => b.includes('images')));

      // Over-limit (> 100) images fails closed.
      const oversizedImgs = Array.from({ length: 101 }, () => SAMPLE_IMG);
      assert.ok(
        publishBlockers(
          { ...validRow, images: oversizedImgs } as never,
          seed,
          'cat-smartphones'
        ).some(b => b.includes('images'))
      );

      // Throwing getters on row fields degrade safely to blockers instead of throwing.
      const throwingRow = withThrowingGetter(
        withThrowingGetter(withThrowingGetter({ ...validRow }, 'slug'), 'images'),
        'specifications'
      );
      const throwingBlockers = publishBlockers(throwingRow as never, seed, 'cat-smartphones');
      assert.ok(throwingBlockers.includes('no slug'));
      assert.ok(throwingBlockers.some(b => b.includes('images')));
      assert.ok(throwingBlockers.includes('specifications fail ProductSpecificationsSchema'));

      // Null-prototype row, seed, and specs pass cleanly.
      const npSpecs = nullProto({
        ...makePhoneSpecs(),
        camera: nullProto({ main_camera: '48 MP', second_camera: '12 MP' }),
      });
      const npRow = nullProto({
        ...validRow,
        specifications: npSpecs,
      });
      const npSeed = nullProto({ ...seed });
      assert.deepEqual(publishBlockers(npRow as never, npSeed, 'cat-smartphones'), []);
    }
  );
});

test('refreshItemRollupAfterPublish guards invalid ids, polluted Object.prototype.rpc, class clients, and real createClient', async () => {
  await withPollutedPrototypes(
    {
      rpc: () => {
        throw new Error('polluted Object.prototype.rpc called');
      },
      error: { message: 'polluted error', code: '99999' },
      message: 'polluted message',
      code: '99999',
    },
    {},
    async () => {
      assert.equal(
        await refreshItemRollupAfterPublish({} as unknown as RateSupabaseClient, '', 'k'),
        false
      );
      assert.equal(
        await refreshItemRollupAfterPublish({} as unknown as RateSupabaseClient, '   ', 'k'),
        false
      );
      assert.equal(
        await refreshItemRollupAfterPublish({} as unknown as RateSupabaseClient, 'item\u0000', 'k'),
        false
      );
      assert.equal(
        await refreshItemRollupAfterPublish({} as unknown as RateSupabaseClient, 'item-1', 'k'),
        false
      );

      // Class-based client succeeds when rpc returns { error: null }.
      const okClassClient = new MockClassSupabaseClient(() => ({ data: null, error: null }));
      assert.equal(
        await refreshItemRollupAfterPublish(
          okClassClient as unknown as RateSupabaseClient,
          'item-1',
          'apple:iphone-17e:256gb'
        ),
        true
      );
      assert.equal(okClassClient.ops.length, 1);
      assert.equal(okClassClient.ops[0]!.table, 'refresh_item_stats');

      // Throwing getters on rpc response error/message/code log warning and return false without throwing.
      const throwingErr = withThrowingGetter(
        withThrowingGetter({} as Record<string, unknown>, 'message'),
        'code'
      );
      const errClassClient = new MockClassSupabaseClient(() => ({
        data: null,
        error: throwingErr,
      }));
      assert.equal(
        await refreshItemRollupAfterPublish(
          errClassClient as unknown as RateSupabaseClient,
          'item-1',
          'apple:iphone-17e:256gb'
        ),
        false
      );

      const throwingResClient = new MockClassSupabaseClient(() =>
        withThrowingGetter({ data: null } as Record<string, unknown>, 'error')
      );
      assert.equal(
        await refreshItemRollupAfterPublish(
          throwingResClient as unknown as RateSupabaseClient,
          'item-1',
          'apple:iphone-17e:256gb'
        ),
        false
      );

      // Real createClient RPC success + 400 error.
      const realOk = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async () =>
            new Response(JSON.stringify(null), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        },
      }).schema('rate');
      assert.equal(
        await refreshItemRollupAfterPublish(
          realOk as unknown as RateSupabaseClient,
          'item-real',
          'apple:iphone-17e:256gb'
        ),
        true
      );

      const realFail = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async () =>
            new Response(JSON.stringify({ code: 'P0001', message: 'rpc failed' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            }),
        },
      }).schema('rate');
      assert.equal(
        await refreshItemRollupAfterPublish(
          realFail as unknown as RateSupabaseClient,
          'item-real',
          'apple:iphone-17e:256gb'
        ),
        false
      );
    }
  );
});

test('publishSeedMastersWith and publishSeedMasters handle prototype pollution, class clients, real createClient, and #2931 caps', async () => {
  const seed = makeSeed();
  const envKeys = [
    'SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_URL',
    'SUPABASE_SECRET_KEY',
    'SUPABASE_KEY',
  ];
  const saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];

  try {
    await withPollutedPrototypes(
      {
        apply: true,
        expect: 99,
        only: ['bad:key:1'],
        seeds: [],
        from: () => {
          throw new Error('polluted Object.prototype.from called');
        },
        select: () => {
          throw new Error('polluted Object.prototype.select called');
        },
        eq: () => {
          throw new Error('polluted Object.prototype.eq called');
        },
        maybeSingle: () => {
          throw new Error('polluted Object.prototype.maybeSingle called');
        },
        update: () => {
          throw new Error('polluted Object.prototype.update called');
        },
        rpc: () => {
          throw new Error('polluted Object.prototype.rpc called');
        },
        error: { message: 'polluted error' },
        data: [{ id: 'polluted-row' }],
        status: 'published',
        id: 'polluted-id',
        item_id: 'polluted-item-id',
        SUPABASE_URL: 'https://polluted.supabase.co',
        NEXT_PUBLIC_SUPABASE_URL: 'https://polluted.supabase.co',
        SUPABASE_SECRET_KEY: 'polluted-secret-key',
      },
      {
        0: { id: 'polluted-array-row' },
      },
      async () => {
        // Missing env vars fail closed despite polluted Object.prototype.
        await assert.rejects(
          () => publishSeedMasters({ only: [seed.model_key], seeds: [seed] }),
          /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
        );

        // Plain `{}` client rejects without hitting Object.prototype.from.
        await assert.rejects(
          () =>
            publishSeedMastersWith({} as unknown as RateSupabaseClient, {
              only: [seed.model_key],
              seeds: [seed],
            }),
          /method "from" is not available/
        );

        // Throwing option getter fails closed.
        const throwingOpts = withThrowingGetter({ only: [seed.model_key], seeds: [seed] }, 'apply');
        await assert.rejects(
          () =>
            publishSeedMastersWith(
              new MockClassSupabaseClient(() => ({
                data: null,
                error: null,
              })) as unknown as RateSupabaseClient,
              throwingOpts
            ),
          /Invalid option "apply"/
        );

        // Class-based client dry-run + apply with null-prototype DB rows.
        const classClient = new MockClassSupabaseClient(op => {
          if (op.op === 'rpc') {
            return { data: null, error: null };
          }
          if (op.table === 'categories') {
            return { data: nullProto({ id: 'cat-smartphones' }), error: null };
          }
          if (op.table === 'master_products' && op.op === 'select') {
            return { data: nullProto(makeSeedDraftRow(seed)), error: null };
          }
          if (op.table === 'master_products' && op.op === 'update') {
            return {
              data: [nullProto({ id: 'seed-master-1', item_id: 'item-seed-1' })],
              error: null,
            };
          }
          return { data: null, error: null };
        });

        const dryRes = await publishSeedMastersWith(classClient as unknown as RateSupabaseClient, {
          only: [seed.model_key],
          seeds: [seed],
        });
        assert.deepEqual(dryRes, {
          planned: [seed.model_key],
          alreadyPublished: [],
          published: 0,
        });
        assert.equal(
          classClient.ops.some(o => o.op === 'update' || o.op === 'rpc'),
          false
        );

        const applyRes = await publishSeedMastersWith(
          classClient as unknown as RateSupabaseClient,
          { only: [seed.model_key], seeds: [seed], apply: true, expect: 1 }
        );
        assert.deepEqual(applyRes, {
          planned: [seed.model_key],
          alreadyPublished: [],
          published: 1,
        });
        assert.ok(classClient.ops.some(o => o.op === 'update'));
        assert.ok(classClient.ops.some(o => o.op === 'rpc' && o.table === 'refresh_item_stats'));

        // Non-plain DB row in master_products lookup fails closed.
        const nonPlainRowClient = new MockClassSupabaseClient(op => {
          if (op.table === 'categories') return { data: { id: 'cat-smartphones' }, error: null };
          if (op.table === 'master_products') return { data: new Date(), error: null };
          return { data: null, error: null };
        });
        await assert.rejects(
          () =>
            publishSeedMastersWith(nonPlainRowClient as unknown as RateSupabaseClient, {
              only: [seed.model_key],
              seeds: [seed],
            }),
          /no master row/
        );

        // Real @supabase/supabase-js createClient with custom fetch.
        const seenReqs: Array<{ method: string; path: string }> = [];
        const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
          auth: { autoRefreshToken: false, persistSession: false },
          global: {
            fetch: async (input, init) => {
              const reqUrl = typeof input === 'string' ? input : (input as Request).url;
              const parsed = new URL(reqUrl);
              const method = (init?.method ?? 'GET').toUpperCase();
              seenReqs.push({ method, path: parsed.pathname });
              if (parsed.pathname.endsWith('/categories')) {
                return new Response(JSON.stringify({ id: 'cat-smartphones' }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (parsed.pathname.endsWith('/master_products')) {
                if (method === 'PATCH') {
                  return new Response(
                    JSON.stringify([{ id: 'seed-master-1', item_id: 'item-real-1' }]),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                  );
                }
                return new Response(JSON.stringify(makeSeedDraftRow(seed)), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (parsed.pathname.endsWith('/rpc/refresh_item_stats')) {
                return new Response(JSON.stringify(null), {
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

        const realRes = await publishSeedMastersWith(realClient as unknown as RateSupabaseClient, {
          only: [seed.model_key],
          seeds: [seed],
          apply: true,
          expect: 1,
        });
        assert.equal(realRes.published, 1);
        assert.ok(seenReqs.some(r => r.method === 'PATCH' && r.path.endsWith('/master_products')));
        assert.ok(
          seenReqs.some(r => r.method === 'POST' && r.path.endsWith('/rpc/refresh_item_stats'))
        );

        // #2931 regression: > 50_000 sparse seeds array does not truncate at 50_000.
        const largeSeeds = new Array<FlagshipDeviceSeed>(50_005);
        largeSeeds[50_004] = seed;
        const largeRes = await publishSeedMastersWith(
          classClient as unknown as RateSupabaseClient,
          { only: [seed.model_key], seeds: largeSeeds, expect: 1 }
        );
        assert.deepEqual(largeRes.planned, [seed.model_key]);

        // #2931 regression: 2_000_001 seeds and 2_000_001 only fail closed.
        await assert.rejects(
          () =>
            publishSeedMastersWith(classClient as unknown as RateSupabaseClient, {
              only: [seed.model_key],
              seeds: new Array<FlagshipDeviceSeed>(2_000_001),
            }),
          /Catalog array exceeds maximum length 2000000/
        );
        await assert.rejects(
          () =>
            publishSeedMastersWith(classClient as unknown as RateSupabaseClient, {
              only: new Array<string>(2_000_001),
              seeds: [seed],
            }),
          /Catalog array exceeds maximum length 2000000/
        );
      }
    );
  } finally {
    for (const k of envKeys) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
    }
  }
});

test('crawledPublishBlockers guards prototype pollution, throwing getters, sparse images, non-plain inputs, and #2931 listing caps', async () => {
  const validTv = makeCrawledMaster({}, 'tvs');
  const validListing: CrawledListingRow = {
    id: 'l-1',
    cluster_id: 'master-tv-1',
    price_current: 12_000_000,
    currency: 'VND',
    availability: 'in_stock',
    origin: 'crawl',
  };

  await withPollutedPrototypes(
    {
      status: 'draft',
      slug: 'lg-oled55c4',
      category_id: 'cat-tvs',
      model_key: 'lg:oled55c4:unknown',
      name: 'LG OLED55C4',
      brand: 'LG',
      entity_type: 'product',
      thumbnail: TV_IMG,
      images: [TV_IMG],
      specifications: { category_slug: 'tvs', availability: { status: 'Available' } },
      category_slug: 'tvs',
      availability: { status: 'Available' },
      categorySlug: 'tvs',
      listings: [validListing],
      activeListingCount: 1,
      placeDetail: {
        place_key: 'p:1:1',
        branch_group_key: 'p',
        province_code: 'hcm',
      },
      rejectUnknownBrand: false,
      origin: 'crawl',
      price_current: 12_000_000,
      currency: 'VND',
      place_key: 'p:1:1',
      branch_group_key: 'p',
      province_code: 'hcm',
    },
    {
      0: TV_IMG,
    },
    () => {
      assert.deepEqual(
        crawledPublishBlockers(null as unknown as CrawledMasterRow, { categorySlug: 'tvs' }),
        ['master row must be a plain object']
      );
      assert.deepEqual(
        crawledPublishBlockers(validTv, new Date() as unknown as CrawledPublishContext),
        ['publish context must be a plain object']
      );

      // Empty row + empty context must not inherit polluted Object.prototype fields.
      const emptyBlockers = crawledPublishBlockers(
        {} as unknown as CrawledMasterRow,
        {} as unknown as CrawledPublishContext
      );
      assert.ok(emptyBlockers.some(r => r.includes('not "draft"')));
      assert.ok(emptyBlockers.includes('missing or invalid slug'));
      assert.ok(emptyBlockers.includes('missing category_id'));
      assert.ok(emptyBlockers.includes('missing model_key'));
      assert.ok(emptyBlockers.includes('missing name'));
      assert.ok(emptyBlockers.includes('missing brand'));
      assert.ok(emptyBlockers.includes('specifications fail ProductSpecificationsSchema'));

      // Polluted Object.prototype.rejectUnknownBrand = false must not disable unknown-brand rejection.
      const khacRow = makeCrawledMaster({
        model_key: 'khac:model-a:unknown',
        brand: 'Khác',
      });
      assert.ok(
        crawledPublishBlockers(khacRow, {
          categorySlug: 'tvs',
          listings: [validListing],
        }).some(r => r.includes('unknown brand'))
      );

      // Sparse / oversized images fail closed even with Array.prototype[0] polluted.
      const sparseImages = new Array<string>(1);
      assert.ok(
        crawledPublishBlockers(makeCrawledMaster({ images: sparseImages }, 'tvs'), {
          categorySlug: 'tvs',
          listings: [validListing],
        }).some(r => r.includes('images'))
      );

      const holeTrailing = [TV_IMG];
      holeTrailing.length = 2;
      assert.ok(
        crawledPublishBlockers(makeCrawledMaster({ images: holeTrailing }, 'tvs'), {
          categorySlug: 'tvs',
          listings: [validListing],
        }).some(r => r.includes('images'))
      );

      assert.ok(
        crawledPublishBlockers(
          makeCrawledMaster({ images: Array.from({ length: 101 }, () => TV_IMG) }, 'tvs'),
          { categorySlug: 'tvs', listings: [validListing] }
        ).some(r => r.includes('images'))
      );

      // Throwing getters on row, context, and placeDetail degrade cleanly into blockers.
      const throwingRow = withThrowingGetter(
        withThrowingGetter({ ...validTv }, 'specifications'),
        'images'
      );
      const throwingBlockers = crawledPublishBlockers(throwingRow as CrawledMasterRow, {
        categorySlug: 'tvs',
        listings: [validListing],
      });
      assert.ok(throwingBlockers.includes('specifications fail ProductSpecificationsSchema'));
      assert.ok(throwingBlockers.includes('missing images array'));

      const throwingCtx = withThrowingGetter({ categorySlug: 'tvs' }, 'listings');
      assert.ok(
        crawledPublishBlockers(validTv, throwingCtx as CrawledPublishContext).some(r =>
          r.includes('crawled (origin="crawl")')
        )
      );

      // Non-plain listing rows are ignored; price strings are never read (DOS/Rate#3487), so a crawl
      // row with a junk price still counts as a crawled listing.
      assert.ok(
        crawledPublishBlockers(validTv, {
          categorySlug: 'tvs',
          listings: [new Date() as unknown as CrawledListingRow],
        }).some(r => r.includes('crawled (origin="crawl")'))
      );
      assert.ok(
        !crawledPublishBlockers(validTv, {
          categorySlug: 'tvs',
          listings: [
            { origin: 'crawl', price_current: '0x1000', currency: 'VND' },
            {
              origin: 'crawl',
              price_current: '1000\u0000',
              currency: 'VND',
              availability: 'discontinued',
            },
          ],
        }).some(r => r.includes('crawled (origin="crawl")'))
      );

      // Null-prototype place row + context + placeDetail pass cleanly.
      const placeRow = nullProto(
        makeCrawledMaster(
          {
            model_key: 'phuc-long:le-loi:unknown',
            slug: 'phuc-long-le-loi',
            name: 'Phuc Long Le Loi',
            brand: 'Phuc Long',
            entity_type: 'place',
            images: [],
            thumbnail: null,
            specifications: nullProto({
              category_slug: 'cafes',
              availability: nullProto({ status: 'Available' }),
            }),
          },
          'cafes'
        )
      );
      const placeCtx = nullProto({
        categorySlug: 'cafes',
        placeDetail: nullProto<CrawledPlaceDetailRow>({
          place_key: 'phuc-long:hcm:le-loi',
          branch_group_key: 'phuc-long',
          province_code: 'hcm',
        }),
      });
      assert.deepEqual(crawledPublishBlockers(placeRow, placeCtx), []);

      // #2931 regression: > 50_000 sparse listings do not truncate at 50_000; 2_000_001 throws.
      const largeListings = new Array<CrawledListingRow>(50_005);
      largeListings[50_004] = validListing;
      assert.deepEqual(
        crawledPublishBlockers(validTv, {
          categorySlug: 'tvs',
          listings: largeListings,
        }),
        []
      );

      assert.throws(
        () =>
          crawledPublishBlockers(validTv, {
            categorySlug: 'tvs',
            listings: new Array<CrawledListingRow>(2_000_001),
          }),
        /Catalog array exceeds maximum length 2000000/
      );
    }
  );
});

test('runCrawledPublish, publishCrawledMasters, and runPublishMastersCli harden clients, prototypes, and #2931 catalog caps', async () => {
  const tvDraft = makeCrawledMaster({}, 'tvs');
  const tvListing: CrawledListingRow = {
    id: 'list-1',
    cluster_id: 'master-tv-1',
    price_current: 15_000_000,
    currency: 'VND',
    availability: 'in_stock',
    origin: 'crawl',
  };

  const envKeys = [
    'SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_URL',
    'SUPABASE_SECRET_KEY',
    'SUPABASE_KEY',
  ];
  const saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];

  try {
    await withPollutedPrototypes(
      {
        crawled: true,
        apply: true,
        categories: ['tvs'],
        only: ['bad:key:1'],
        limit: 1,
        expect: 99,
        rejectUnknownBrand: false,
        from: () => {
          throw new Error('polluted Object.prototype.from called');
        },
        select: () => {
          throw new Error('polluted Object.prototype.select called');
        },
        eq: () => {
          throw new Error('polluted Object.prototype.eq called');
        },
        in: () => {
          throw new Error('polluted Object.prototype.in called');
        },
        gt: () => {
          throw new Error('polluted Object.prototype.gt called');
        },
        order: () => {
          throw new Error('polluted Object.prototype.order called');
        },
        update: () => {
          throw new Error('polluted Object.prototype.update called');
        },
        rpc: () => {
          throw new Error('polluted Object.prototype.rpc called');
        },
        error: { message: 'polluted error' },
        data: [{ id: 'polluted-row' }],
        parseArgs: () => ({ crawled: true }),
        runCrawled: async () => 'polluted-crawled',
        runSeed: async () => 'polluted-seed',
        SUPABASE_URL: 'https://polluted.supabase.co',
        NEXT_PUBLIC_SUPABASE_URL: 'https://polluted.supabase.co',
        SUPABASE_SECRET_KEY: 'polluted-secret-key',
      },
      {
        0: { id: 'polluted-array-row' },
      },
      async () => {
        // Missing env vars fail closed in publishCrawledMasters despite Object.prototype pollution.
        await assert.rejects(
          () => publishCrawledMasters({ categories: ['tvs'] }),
          /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
        );

        // Non-plain options fail closed.
        await assert.rejects(
          () =>
            runCrawledPublish(
              new MockClassSupabaseClient(() => ({
                data: [],
                error: null,
              })) as unknown as RateSupabaseClient,
              new Date() as never
            ),
          /plain object/
        );

        // Plain `{}` client fails without calling Object.prototype.from.
        await assert.rejects(
          () => runCrawledPublish({} as unknown as RateSupabaseClient, { categories: ['tvs'] }),
          /method "from" is not available/
        );

        // Sparse options.categories fails closed.
        const sparseCats = new Array<string>(2);
        sparseCats[1] = 'tvs';
        await assert.rejects(
          () =>
            runCrawledPublish(
              new MockClassSupabaseClient(() => ({
                data: [],
                error: null,
              })) as unknown as RateSupabaseClient,
              { categories: sparseCats }
            ),
          /dense array/
        );

        // Non-boolean rejectUnknownBrand fails closed.
        await assert.rejects(
          () =>
            runCrawledPublish(
              new MockClassSupabaseClient(() => ({
                data: [],
                error: null,
              })) as unknown as RateSupabaseClient,
              { rejectUnknownBrand: 'false' as unknown as boolean }
            ),
          /boolean/
        );

        // Class-based client dry-run + apply with null-prototype rows & empty options `{}`.
        const makeCrawledClassClient = () =>
          new MockClassSupabaseClient(op => {
            if (op.op === 'rpc') return { data: null, error: null };
            if (op.table === 'categories') {
              return {
                data: [nullProto({ id: 'cat-tvs', slug: 'tvs' }), new Date()],
                error: null,
              };
            }
            if (op.table === 'master_products' && op.op === 'select') {
              const hasGt = op.filters.some(([k]) => k === 'gt');
              if (hasGt) return { data: [], error: null };
              return {
                data: [new Date(), nullProto({ ...tvDraft, item_id: 'item-tv-1' })],
                error: null,
              };
            }
            if (op.table === 'products') {
              const hasGt = op.filters.some(([k]) => k === 'gt');
              return { data: hasGt ? [] : [nullProto(tvListing)], error: null };
            }
            if (op.table === 'master_products' && op.op === 'update') {
              return {
                data: [nullProto({ id: 'master-tv-1', item_id: 'item-tv-1' })],
                error: null,
              };
            }
            return { data: [], error: null };
          });

        const dryClient = makeCrawledClassClient();
        const dryRes = await runCrawledPublish(dryClient as unknown as RateSupabaseClient, {});
        assert.equal(dryRes.apply, false);
        assert.equal(dryRes.eligible.length, 1);
        assert.equal(dryRes.published, 0);
        assert.equal(
          dryClient.ops.some(o => o.op === 'update' || o.op === 'rpc'),
          false
        );

        const applyClient = makeCrawledClassClient();
        const applyRes = await runCrawledPublish(applyClient as unknown as RateSupabaseClient, {
          categories: ['tvs'],
          apply: true,
          expect: 1,
        });
        assert.equal(applyRes.apply, true);
        assert.equal(applyRes.published, 1);
        assert.ok(applyClient.ops.some(o => o.op === 'update'));
        assert.ok(applyClient.ops.some(o => o.op === 'rpc' && o.table === 'refresh_item_stats'));

        // Real @supabase/supabase-js createClient with custom fetch.
        const seenReqs: Array<{ method: string; path: string }> = [];
        const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
          auth: { autoRefreshToken: false, persistSession: false },
          global: {
            fetch: async (input, init) => {
              const reqUrl = typeof input === 'string' ? input : (input as Request).url;
              const parsed = new URL(reqUrl);
              const method = (init?.method ?? 'GET').toUpperCase();
              seenReqs.push({ method, path: parsed.pathname });

              if (parsed.pathname.endsWith('/rpc/refresh_item_stats')) {
                return new Response(JSON.stringify(null), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (parsed.pathname.endsWith('/categories')) {
                return new Response(JSON.stringify([{ id: 'cat-tvs', slug: 'tvs' }]), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              const idParams = parsed.searchParams.getAll('id');
              if (idParams.some(v => v.startsWith('gt.'))) {
                return new Response(JSON.stringify([]), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (parsed.pathname.endsWith('/master_products')) {
                if (method === 'PATCH') {
                  return new Response(
                    JSON.stringify([{ id: 'master-tv-1', item_id: 'item-tv-real' }]),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                  );
                }
                return new Response(JSON.stringify([tvDraft]), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (parsed.pathname.endsWith('/products')) {
                return new Response(JSON.stringify([tvListing]), {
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

        const realRes = await runCrawledPublish(realClient as unknown as RateSupabaseClient, {
          categories: ['tvs'],
          apply: true,
          expect: 1,
        });
        assert.equal(realRes.published, 1);
        assert.ok(seenReqs.some(r => r.method === 'PATCH' && r.path.endsWith('/master_products')));
        assert.ok(
          seenReqs.some(r => r.method === 'POST' && r.path.endsWith('/rpc/refresh_item_stats'))
        );

        // runPublishMastersCli ignores polluted Object.prototype.crawled when custom parseArgs returns seed args.
        const cliSeedCalls: unknown[] = [];
        const cliCrawledCalls: unknown[] = [];
        await runPublishMastersCli(['--only', 'apple:iphone-17e:256gb'], {
          parseArgs: () => ({ only: ['apple:iphone-17e:256gb'], apply: false }),
          runSeed: async opts => {
            cliSeedCalls.push(opts);
            return 'seed-ok';
          },
          runCrawled: async opts => {
            cliCrawledCalls.push(opts);
            return 'crawled-ok';
          },
        });
        assert.deepEqual(cliSeedCalls, [{ only: ['apple:iphone-17e:256gb'], apply: false }]);
        assert.deepEqual(cliCrawledCalls, []);

        // #2931 regression: > 50_000 sparse categories and > 50_000 paged masters do not truncate at 50_000.
        const largeCategories = new Array<Record<string, unknown>>(50_005);
        largeCategories[50_004] = { id: 'cat-tvs', slug: 'tvs' };
        const pagedMasters = Array.from({ length: 50_005 }, (_, i) =>
          makeCrawledMaster(
            {
              id: `m-${String(i + 1).padStart(6, '0')}`,
              model_key: `lg:tv-${String(i + 1).padStart(6, '0')}:unknown`,
              slug: `lg-tv-${String(i + 1).padStart(6, '0')}`,
              status: i === 50_004 ? 'draft' : 'published',
            },
            'tvs'
          )
        );
        const largePagedClient = new MockClassSupabaseClient(op => {
          if (op.table === 'categories') return { data: largeCategories, error: null };
          if (op.table === 'master_products') {
            const gtFilter = op.filters.find(([k]) => k === 'gt');
            const cursor = gtFilter ? String(gtFilter[2]) : '';
            const remaining = pagedMasters.filter(r => r.id! > cursor);
            return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
          }
          if (op.table === 'products') {
            const hasGt = op.filters.some(([k]) => k === 'gt');
            return {
              data: hasGt ? [] : [{ ...tvListing, cluster_id: 'm-050005' }],
              error: null,
            };
          }
          return { data: [], error: null };
        });

        const largeRunRes = await runCrawledPublish(
          largePagedClient as unknown as RateSupabaseClient,
          { categories: ['tvs'] }
        );
        assert.equal(largeRunRes.scanned, 50_005);
        assert.equal(largeRunRes.alreadyPublished.length, 50_004);
        assert.deepEqual(
          largeRunRes.eligible.map(e => e.id),
          ['m-050005']
        );

        // #2931 regression: 2_000_001 categories and 2_000_001 options.only fail closed.
        const oversizedCatClient = new MockClassSupabaseClient(op => {
          if (op.table === 'categories') {
            return { data: new Array<never>(2_000_001), error: null };
          }
          return { data: [], error: null };
        });
        await assert.rejects(
          () =>
            runCrawledPublish(oversizedCatClient as unknown as RateSupabaseClient, {
              categories: ['tvs'],
            }),
          /Catalog array exceeds maximum length 2000000/
        );

        await assert.rejects(
          () =>
            runCrawledPublish(dryClient as unknown as RateSupabaseClient, {
              categories: ['tvs'],
              only: new Array<string>(2_000_001),
            }),
          /Catalog array exceeds maximum length 2000000/
        );
      }
    );
  } finally {
    for (const k of envKeys) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
    }
  }
});
