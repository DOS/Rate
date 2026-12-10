import assert from 'node:assert/strict';
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import type { FlagshipDeviceSeed } from '../flagship-seed-data.js';
import {
  buildInventoryReport,
  itemKeyOf,
  itemNameOf,
  itemSlugOf,
  loadInventory,
  normalizedKeyOf,
  parseItemInventoryArgs,
  variantKeyOf,
  type InventoryCategory,
  type InventoryListing,
  type InventoryMaster,
} from '../jobs/item-inventory-report.js';
import { ProductNormalizer } from '../product-normalizer.js';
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
  table: string;
  columns?: string;
  gtFilter?: [string, unknown];
  orderCol?: string;
  limitN?: number;
}

class MockClassFilterBuilder {
  private gtFilter?: [string, unknown];
  private orderCol?: string;
  private limitN?: number;

  constructor(
    private readonly table: string,
    private readonly columns: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    gtFilter?: [string, unknown],
    orderCol?: string,
    limitN?: number
  ) {
    this.gtFilter = gtFilter;
    this.orderCol = orderCol;
    this.limitN = limitN;
  }

  gt(col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.table,
      this.columns,
      this.handler,
      [col, val],
      this.orderCol,
      this.limitN
    );
  }

  order(col: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.table,
      this.columns,
      this.handler,
      this.gtFilter,
      col,
      this.limitN
    );
  }

  limit(n: number): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.table,
      this.columns,
      this.handler,
      this.gtFilter,
      this.orderCol,
      n
    );
  }

  then<TResult1 = { data?: unknown; error?: unknown }, TResult2 = never>(
    onFulfilled?:
      ((value: { data?: unknown; error?: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(
      this.handler({
        table: this.table,
        columns: this.columns,
        gtFilter: this.gtFilter,
        orderCol: this.orderCol,
        limitN: this.limitN,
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
    return new MockClassFilterBuilder(this.table, columns, this.handler);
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

const makeMaster = (
  id: string,
  model_key: string,
  slug: string,
  name: string,
  overrides: Partial<InventoryMaster> = {}
): InventoryMaster => ({
  id,
  model_key,
  slug,
  name,
  brand: name.split(' ')[0] ?? null,
  status: 'published',
  category_id: 'phones',
  storage_gb: Number(/:(\d+)gb$/.exec(model_key)?.[1] ?? NaN) || null,
  ...overrides,
});

const makeListing = (
  id: string,
  cluster_id: string | null,
  title: string | null,
  overrides: Partial<InventoryListing> = {}
): InventoryListing => ({
  id,
  cluster_id,
  title,
  platform: 'tgdd',
  platform_item_id: id,
  price_min: 100,
  price_max: 100,
  ...overrides,
});

test('key/slug/name/normalizer helpers guard non-strings, prototype pollution, and throwing getters', async () => {
  // 1. Object.prototype pollution must not leak into ProductNormalizer.normalize() via raw/shop.
  await withPollutedPrototypes(
    {
      normalize: () => {
        throw new Error('polluted Object.prototype.normalize called');
      },
      brand: 'PollutedBrand',
      categorySlug: 'earbuds',
      category_slug: 'earbuds',
      entityType: 'service',
      entity_type: 'service',
      platform: 'shopee',
      explicitModelKey: 'polluted:model:128gb',
      model_key: 'polluted:fallback:128gb',
    },
    {},
    () => {
      const normalizer = new ProductNormalizer();
      // Must ignore Object.prototype.brand / categorySlug / explicitModelKey / platform.
      assert.equal(normalizedKeyOf(normalizer, 'Apple iPhone 16 128GB'), 'apple:iphone-16:128gb');
      assert.equal(
        normalizedKeyOf(normalizer, null as unknown as string),
        normalizedKeyOf(normalizer, '')
      );

      // Missing own normalize on plain {} fails closed instead of invoking Object.prototype.normalize.
      assert.throws(
        () => normalizedKeyOf({} as unknown as ProductNormalizer, 'Apple iPhone 16 128GB'),
        /ProductNormalizer\.normalize is not available/
      );

      // Throwing getter on normalize is not invoked.
      const throwingNormalizer = withThrowingGetter({}, 'normalize');
      assert.throws(
        () =>
          normalizedKeyOf(
            throwingNormalizer as unknown as ProductNormalizer,
            'Apple iPhone 16 128GB'
          ),
        /ProductNormalizer\.normalize is not available/
      );

      // Custom normalizer returning {} ignores Object.prototype.model_key.
      class ClassNormalizer {
        normalize() {
          return {};
        }
      }
      assert.equal(
        normalizedKeyOf(new ClassNormalizer() as unknown as ProductNormalizer, 'Anything'),
        ''
      );
    }
  );

  // 2. String helpers and custom normalizer also guard Array.prototype[0] pollution.
  await withPollutedPrototypes(
    {
      model_key: 'polluted:fallback:128gb',
    },
    {
      0: 'polluted-array-item',
    },
    () => {
      assert.equal(itemKeyOf(null as unknown as string), ':');
      assert.equal(itemKeyOf(undefined as unknown as string), ':');
      assert.equal(itemKeyOf(123 as unknown as string), ':');
      assert.equal(itemKeyOf('legacy'), 'legacy:');
      assert.equal(itemKeyOf('apple:iphone-16:128gb'), 'apple:iphone-16');

      assert.equal(variantKeyOf(null as unknown as string), '');
      assert.equal(variantKeyOf(undefined as unknown as string), '');
      assert.equal(variantKeyOf('apple:iphone-16'), '');
      assert.equal(variantKeyOf('apple:iphone-16:256gb:extra'), '256gb');

      assert.equal(itemSlugOf(null as unknown as string), '');
      assert.equal(itemSlugOf(123 as unknown as string), '');
      assert.equal(itemSlugOf('apple-iphone-16-128gb'), 'apple-iphone-16');

      assert.equal(itemNameOf(null as unknown as string), '');
      assert.equal(itemNameOf({} as unknown as string), '');
      assert.equal(itemNameOf('Apple iPhone 16 128GB'), 'Apple iPhone 16');

      // Adversarial 50k inputs stay linear and fast.
      assert.equal(itemKeyOf(':'.repeat(50_000)), ':');
      assert.equal(variantKeyOf(':'.repeat(50_000)), '');
      assert.equal(itemSlugOf(`-${'1'.repeat(50_000)}x`), `-${'1'.repeat(50_000)}x`);
      assert.equal(itemNameOf(` ${'1'.repeat(50_000)}x`), ` ${'1'.repeat(50_000)}x`);
      // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
      assertLinearTime(
        'inventory key helpers on 50k inputs',
        count => {
          const colons = ':'.repeat(count);
          const slug = `-${'1'.repeat(count)}x`;
          const name = ` ${'1'.repeat(count)}x`;
          return () => {
            itemKeyOf(colons);
            variantKeyOf(colons);
            itemSlugOf(slug);
            itemNameOf(name);
          };
        },
        50_000,
        REDOS_LINEAR_OPTIONS
      );
    }
  );
});

test('parseItemInventoryArgs guards non-array, sparse, oversized, non-string, control-char, and throwing-getter argv', async () => {
  await withPollutedPrototypes(
    {
      unknown: true,
    },
    {
      0: '--polluted',
    },
    () => {
      assert.throws(() => parseItemInventoryArgs(null as unknown as string[]), /array/);
      assert.throws(() => parseItemInventoryArgs(undefined as unknown as string[]), /array/);
      assert.throws(
        () => parseItemInventoryArgs({ 0: '--flag', length: 1 } as unknown as string[]),
        /array/
      );

      const sparse = new Array<string>(2);
      sparse[1] = '--flag';
      assert.throws(() => parseItemInventoryArgs(sparse), /sparse/);

      // Keep argv bounded at 50_000.
      const huge = new Array<string>(50_001);
      assert.throws(() => parseItemInventoryArgs(huge), /bounds/);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(
        () => parseItemInventoryArgs(throwingLengthProxy as unknown as string[]),
        /length/
      );

      const throwingElem = ['--flag'];
      Object.defineProperty(throwingElem, 0, {
        configurable: true,
        get() {
          throw new Error('arg getter exploded');
        },
      });
      assert.throws(() => parseItemInventoryArgs(throwingElem), /could not be read/);

      assert.throws(() => parseItemInventoryArgs([123 as unknown as string]), /string/);
      assert.throws(() => parseItemInventoryArgs([null as unknown as string]), /string/);
      assert.throws(() => parseItemInventoryArgs(['--flag\u0000']), /invalid characters/);
      assert.throws(() => parseItemInventoryArgs(['--flag\n']), /invalid characters/);
      assert.throws(() => parseItemInventoryArgs(['x'.repeat(1025)]), /length bounds/);
      assert.throws(() => parseItemInventoryArgs(['--unknown']), /Unknown CLI argument/);

      parseItemInventoryArgs([]);
    }
  );
});

test('buildInventoryReport guards prototype pollution, throwing getters, sparse/non-plain rows, unsafe keys, and null-prototype objects', async () => {
  class MasterClass {
    id = 'm-class';
    model_key = 'apple:iphone-16:128gb';
    slug = 'apple-iphone-16-128gb';
    name = 'Apple iPhone 16 128GB';
    brand = 'Apple';
    status = 'published';
    category_id = 'phones';
    storage_gb = 128;
  }

  const safeNormalizer = {
    normalize(raw: { title: string }) {
      if (raw.title.includes('256GB')) {
        return { model_key: 'apple:iphone-16:256gb' };
      }
      return { model_key: 'apple:iphone-16:128gb' };
    },
  } as unknown as ProductNormalizer;

  await withPollutedPrototypes(
    {
      categories: [{ id: 'polluted', slug: 'polluted' }],
      masters: [makeMaster('polluted', 'polluted:p:128gb', 'polluted', 'Polluted')],
      listings: [makeListing('polluted', 'polluted', 'Polluted')],
      seeds: [{ model_key: 'polluted:seed:128gb', name: 'Polluted Seed' }],
      normalizer: {},
      normalize: () => {
        throw new Error('polluted Object.prototype.normalize called');
      },
      id: 'polluted-id',
      model_key: 'polluted:key:128gb',
      slug: 'earbuds',
      name: 'Polluted Name',
      brand: 'PollutedBrand',
      status: 'archived',
      category_id: 'buds',
      storage_gb: 999,
      cluster_id: 'm-null-proto',
      title: 'Polluted Listing Title',
      platform: 'polluted-platform',
      platform_item_id: 'polluted-item',
      price_min: 1,
      price_max: 999,
    },
    {
      0: makeMaster('arr-polluted', 'apple:iphone-15:128gb', 'apple-iphone-15-128gb', 'Polluted'),
    },
    () => {
      assert.throws(() => buildInventoryReport(null as never), /plain input object/);
      assert.throws(() => buildInventoryReport(new Date() as never), /plain input object/);
      assert.throws(
        () =>
          buildInventoryReport({
            categories: [],
            masters: [],
            listings: [],
            normalizer: {} as unknown as ProductNormalizer,
          }),
        /ProductNormalizer\.normalize is not available/
      );
      assert.throws(
        () =>
          buildInventoryReport(
            withThrowingGetter(
              { categories: [], masters: [], listings: [] } as Record<string, unknown>,
              'masters'
            ) as never
          ),
        /could not read input properties/
      );

      const categories = new Array<InventoryCategory>(5);
      categories[1] = new Date() as unknown as InventoryCategory;
      categories[2] = { id: '__proto__', slug: 'earbuds' };
      categories[3] = withThrowingGetter(
        { id: 'c-throw', slug: 'smartphones' } as InventoryCategory,
        'slug'
      );
      categories[4] = nullProto<InventoryCategory>({ id: 'phones', slug: 'smartphones' });

      const throwingMasterId = withThrowingGetter(
        makeMaster('m-throw-id', 'apple:iphone-16:128gb', 's', 'Apple iPhone 16 128GB'),
        'id'
      );
      const throwingMasterStorage = withThrowingGetter(
        makeMaster('m-throw-storage', 'apple:iphone-16:128gb', 's', 'Apple iPhone 16 128GB'),
        'storage_gb'
      );

      const masters = new Array<InventoryMaster>(9);
      masters[1] = new Date() as unknown as InventoryMaster;
      masters[2] = new Map() as unknown as InventoryMaster;
      masters[3] = new MasterClass();
      masters[4] = throwingMasterId;
      masters[5] = throwingMasterStorage;
      masters[6] = makeMaster('__proto__', 'apple:iphone-16:128gb', 's', 'Apple iPhone 16 128GB');
      masters[7] = makeMaster('m-unsafe-key', 'constructor', 's', 'Apple iPhone 16 128GB');
      masters[8] = nullProto<InventoryMaster>({
        id: 'm-null-proto',
        model_key: 'apple:iphone-16:128gb',
        slug: 'apple-iphone-16-128gb',
        name: 'Apple iPhone 16 128GB',
        brand: 'Apple',
        status: 'published',
        category_id: 'phones',
        storage_gb: 128,
      });

      const throwingListingPrice = withThrowingGetter(
        makeListing('l-throw', 'm-null-proto', 'Apple iPhone 16 128GB'),
        'price_min'
      );
      const listings = new Array<InventoryListing>(8);
      listings[1] = new Date() as unknown as InventoryListing;
      listings[2] = throwingListingPrice;
      listings[3] = makeListing('constructor', 'm-null-proto', 'Apple iPhone 16 128GB');
      // Coerced / non-finite prices must NOT enter multi_sku_listings.
      listings[4] = makeListing('l-coerced', 'm-null-proto', 'Apple iPhone 16 128GB', {
        price_min: { valueOf: () => 100 } as unknown as number,
        price_max: '0x64',
      });
      listings[5] = makeListing('l-nan', 'm-null-proto', 'Apple iPhone 16 128GB', {
        price_min: undefined as unknown as number,
        price_max: 'Infinity',
      });
      // Missing optional fields must NOT read polluted Object.prototype.cluster_id / title / price_min.
      listings[6] = {
        id: 'l-minimal',
      } as unknown as InventoryListing;
      listings[7] = nullProto<InventoryListing>({
        id: 'l-null-proto',
        cluster_id: 'm-null-proto',
        title: 'Apple iPhone 16 256GB',
        platform: 'tgdd',
        platform_item_id: 'item-256',
        price_min: '100',
        price_max: 250,
      });

      const seeds = new Array<FlagshipDeviceSeed>(4);
      seeds[1] = new Date() as unknown as FlagshipDeviceSeed;
      seeds[2] = withThrowingGetter(
        { model_key: 'apple:iphone-16:128gb', name: 'Apple iPhone 16 128GB' } as FlagshipDeviceSeed,
        'name'
      );
      seeds[3] = nullProto({
        model_key: 'apple:iphone-16:128gb',
        name: 'Apple iPhone 16 128GB',
      }) as FlagshipDeviceSeed;

      const report = buildInventoryReport(
        nullProto({
          categories,
          masters,
          listings,
          seeds,
          normalizer: safeNormalizer,
        })
      );

      assert.equal(report.counts.total, 1);
      assert.equal(report.counts.published, 1);
      assert.equal(report.counts.listings, 4);
      assert.equal(report.counts.listings_without_master, 1);
      assert.equal(report.counts.listings_on_missing_master, 0);
      assert.deepEqual(report.seed_drift, []);
      assert.deepEqual(report.master_drift, []);
      assert.deepEqual(
        report.listing_drift.map(d => [d.kind, d.normalized_key]),
        [['variant', 'apple:iphone-16:256gb']]
      );
      assert.deepEqual(report.multi_sku_listings, [
        {
          master_key: 'apple:iphone-16:128gb',
          platform: 'tgdd',
          platform_item_id: 'item-256',
          price_min: 100,
          price_max: 250,
        },
      ]);
    }
  );

  // Also verify default ProductNormalizer inside buildInventoryReport under Object.prototype pollution.
  await withPollutedPrototypes(
    {
      brand: 'PollutedBrand',
      categorySlug: 'earbuds',
      explicitModelKey: 'polluted:key:128gb',
      platform: 'shopee',
    },
    {},
    () => {
      const report = buildInventoryReport({
        categories: [{ id: 'phones', slug: 'smartphones' }],
        masters: [
          makeMaster(
            'm1',
            'apple:iphone-16:128gb',
            'apple-iphone-16-128gb',
            'Apple iPhone 16 128GB'
          ),
        ],
        listings: [makeListing('l1', 'm1', 'Apple iPhone 16 256GB')],
        seeds: [
          {
            model_key: 'apple:iphone-16:128gb',
            name: 'Apple iPhone 16 128GB',
          } as FlagshipDeviceSeed,
        ],
      });
      assert.deepEqual(report.seed_drift, []);
      assert.deepEqual(report.master_drift, []);
      assert.deepEqual(
        report.listing_drift.map(d => [d.kind, d.normalized_key]),
        [['variant', 'apple:iphone-16:256gb']]
      );
    }
  );
});

test('loadInventory supports class-based and real @supabase/supabase-js clients under prototype pollution and fails closed on malformed responses', async () => {
  class RowClass {
    id = 'row-class';
    slug = 'row-class';
  }

  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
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
      error: { message: 'polluted Object.prototype.error' },
      message: 'polluted Object.prototype.message',
      data: [{ id: 'polluted-row' }],
      id: 'polluted-id',
    },
    {
      0: { id: 'polluted-array-row', slug: 'polluted' },
    },
    async () => {
      // 1. Class-based client with multi-page keyset pagination, sparse holes, non-plain rows, and nullProto rows.
      const manyMasters = Array.from({ length: 1050 }, (_, i) =>
        nullProto<InventoryMaster>(
          makeMaster(
            `m-${String(i + 1).padStart(5, '0')}`,
            `apple:iphone-${i + 1}:128gb`,
            `apple-iphone-${i + 1}-128gb`,
            `Apple iPhone ${i + 1} 128GB`
          )
        )
      );
      const sparseCats = new Array<unknown>(4);
      sparseCats[1] = new Date();
      sparseCats[2] = new RowClass();
      sparseCats[3] = nullProto({ id: 'phones', slug: 'smartphones' });

      const classClient = new MockClassSupabaseClient(op => {
        if (op.table === 'categories') {
          if (op.gtFilter) return { data: [], error: null };
          // Omit `error` property to verify Object.prototype.error is ignored.
          return { data: sparseCats };
        }
        if (op.table === 'master_products') {
          const cursor = op.gtFilter ? String(op.gtFilter[1]) : '';
          const remaining = manyMasters.filter(m => m.id > cursor);
          return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
        }
        if (op.table === 'products') {
          if (op.gtFilter) return { data: [], error: null };
          const listRows = new Array<unknown>(4);
          listRows[1] = new Map();
          listRows[2] = makeListing('l-1', 'm-00001', 'Apple iPhone 1 128GB');
          listRows[3] = new Date();
          return { data: listRows, error: null };
        }
        return { data: [], error: null };
      });

      const loaded = await loadInventory(classClient as unknown as RateSupabaseClient);
      assert.equal(loaded.categories.length, 1);
      assert.equal(loaded.categories[0]!.id, 'phones');
      assert.equal(loaded.masters.length, 1050);
      assert.equal(loaded.listings.length, 1);
      assert.equal(loaded.listings[0]!.id, 'l-1');

      // 2. Plain {} client and throwing client.from fail closed without invoking polluted/throwing getters.
      await assert.rejects(
        () => loadInventory({} as unknown as RateSupabaseClient),
        /method "from" is not available/
      );
      const throwingFromClient = withThrowingGetter({} as Record<string, unknown>, 'from');
      await assert.rejects(
        () => loadInventory(throwingFromClient as unknown as RateSupabaseClient),
        /method "from" is not available/
      );

      // 3. Error objects without `message`, throwing `error.message`, and throwing `res.error` fail closed.
      await assert.rejects(
        () =>
          loadInventory(
            new MockClassSupabaseClient(() => ({
              data: null,
              error: {},
            })) as unknown as RateSupabaseClient
          ),
        /Failed to read categories: unknown error/
      );
      await assert.rejects(
        () =>
          loadInventory(
            new MockClassSupabaseClient(() => ({
              data: null,
              error: withThrowingGetter({}, 'message'),
            })) as unknown as RateSupabaseClient
          ),
        /Failed to read categories: unknown error/
      );
      await assert.rejects(
        () =>
          loadInventory(
            new MockClassSupabaseClient(() =>
              withThrowingGetter({ data: null } as Record<string, unknown>, 'error')
            ) as unknown as RateSupabaseClient
          ),
        /Failed to read categories: unknown error/
      );

      // 4. Missing tail cursor, non-plain tail, throwing tail id, and stuck cursor fail closed.
      await assert.rejects(
        () =>
          loadInventory(
            new MockClassSupabaseClient(() => ({
              data: [{ slug: 'only-slug' }],
              error: null,
            })) as unknown as RateSupabaseClient
          ),
        /categories: missing key "id" on page tail row/
      );
      await assert.rejects(
        () =>
          loadInventory(
            new MockClassSupabaseClient(() => ({
              data: [new Date()],
              error: null,
            })) as unknown as RateSupabaseClient
          ),
        /categories: missing key "id" on page tail row/
      );
      await assert.rejects(
        () =>
          loadInventory(
            new MockClassSupabaseClient(() => ({
              data: [withThrowingGetter({}, 'id')],
              error: null,
            })) as unknown as RateSupabaseClient
          ),
        /categories: missing key "id" on page tail row/
      );
      await assert.rejects(
        () =>
          loadInventory(
            new MockClassSupabaseClient(() => ({
              data: [{ id: 'stuck-id', slug: 's' }],
              error: null,
            })) as unknown as RateSupabaseClient
          ),
        /categories: keyset cursor "id" did not advance past "stuck-id"/
      );

      // 5. Real @supabase/supabase-js createClient with custom fetch and .schema('rate').
      const seenPaths: string[] = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async input => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsed = new URL(reqUrl);
            const table = parsed.pathname.split('/').pop() ?? '';
            const hasGt = parsed.searchParams.has('id');
            seenPaths.push(parsed.pathname);

            if (hasGt) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (table === 'categories') {
              return new Response(JSON.stringify([{ id: 'phones', slug: 'smartphones' }]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (table === 'master_products') {
              return new Response(
                JSON.stringify([
                  makeMaster(
                    'm1',
                    'apple:iphone-16:128gb',
                    'apple-iphone-16-128gb',
                    'Apple iPhone 16 128GB'
                  ),
                ]),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            if (table === 'products') {
              return new Response(
                JSON.stringify([makeListing('p1', 'm1', 'Apple iPhone 16 128GB')]),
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

      const realLoaded = await loadInventory(realClient as unknown as RateSupabaseClient);
      assert.equal(realLoaded.categories.length, 1);
      assert.equal(realLoaded.masters.length, 1);
      assert.equal(realLoaded.listings.length, 1);
      const report = buildInventoryReport({
        ...realLoaded,
        seeds: [],
        normalizer: {
          normalize: () => ({ model_key: 'apple:iphone-16:128gb' }),
        } as unknown as ProductNormalizer,
      });
      assert.equal(report.counts.total, 1);
      assert.equal(report.counts.listings, 1);
      assert.deepEqual(report.master_drift, []);
      assert.ok(seenPaths.some(p => p.endsWith('/categories')));
      assert.ok(seenPaths.some(p => p.endsWith('/master_products')));
      assert.ok(seenPaths.some(p => p.endsWith('/products')));

      // Real client HTTP error fails closed cleanly.
      const failingRealClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async () =>
            new Response(JSON.stringify({ message: 'db unavailable\u0000' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            }),
        },
      }).schema('rate');

      await assert.rejects(
        () => loadInventory(failingRealClient as unknown as RateSupabaseClient),
        /Failed to read categories: db unavailable/
      );
    }
  );
});

test('buildInventoryReport and loadInventory process > 50_000 catalog items without truncation and fail closed at 2_000_001 (#2931 regression)', async () => {
  // 1. buildInventoryReport processes sparse arrays > 50_000 without silent truncation.
  const sparseCategories = new Array<InventoryCategory>(50_005);
  sparseCategories[50_004] = { id: 'phones', slug: 'smartphones' };

  const sparseMasters = new Array<InventoryMaster>(50_005);
  sparseMasters[50_004] = makeMaster(
    'm-tail',
    'apple:iphone-16:128gb',
    'apple-iphone-16-128gb',
    'Apple iPhone 16 128GB'
  );

  const sparseListings = new Array<InventoryListing>(50_005);
  sparseListings[50_004] = makeListing('l-tail', 'm-tail', 'Apple iPhone 16 256GB', {
    price_min: 100,
    price_max: 200,
  });

  const sparseSeeds = new Array<FlagshipDeviceSeed>(50_005);
  sparseSeeds[50_004] = {
    model_key: 'apple:iphone-16:256gb',
    name: 'Apple iPhone 16 128GB',
  } as FlagshipDeviceSeed;

  const sparseReport = buildInventoryReport({
    categories: sparseCategories,
    masters: sparseMasters,
    listings: sparseListings,
    seeds: sparseSeeds,
  });
  assert.equal(sparseReport.counts.total, 1);
  assert.equal(sparseReport.counts.listings, 1);
  assert.equal(sparseReport.listing_drift.length, 1);
  assert.equal(sparseReport.seed_drift.length, 1);
  assert.equal(sparseReport.multi_sku_listings.length, 1);

  // 2. Oversized (2_000_001) catalog arrays fail closed in buildInventoryReport.
  const oversized = new Array<never>(2_000_001);
  assert.throws(
    () =>
      buildInventoryReport({
        categories: oversized,
        masters: [],
        listings: [],
        seeds: [],
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      buildInventoryReport({
        categories: [],
        masters: oversized,
        listings: [],
        seeds: [],
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      buildInventoryReport({
        categories: [],
        masters: [],
        listings: oversized,
        seeds: [],
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      buildInventoryReport({
        categories: [],
        masters: [],
        listings: [],
        seeds: oversized,
      }),
    /Catalog array exceeds maximum length 2000000/
  );

  // 3. loadInventory processes > 50_000 keyset-paged rows AND > 50_000 sparse single-page rows without truncation.
  const pagedMasters = Array.from({ length: 50_005 }, (_, i) =>
    makeMaster(
      `pm-${String(i + 1).padStart(6, '0')}`,
      `apple:iphone-${i + 1}:128gb`,
      `apple-iphone-${i + 1}-128gb`,
      `Apple iPhone ${i + 1} 128GB`
    )
  );
  const largePagedClient = new MockClassSupabaseClient(op => {
    if (op.table === 'master_products') {
      const cursor = op.gtFilter ? String(op.gtFilter[1]) : '';
      const remaining = pagedMasters.filter(m => m.id > cursor);
      return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
    }
    return { data: [], error: null };
  });
  const largeLoaded = await loadInventory(largePagedClient as unknown as RateSupabaseClient);
  assert.equal(largeLoaded.masters.length, 50_005);
  assert.equal(largeLoaded.masters[50_004]!.id, 'pm-050005');

  const sparsePageClient = new MockClassSupabaseClient(op => {
    if (op.gtFilter) return { data: [], error: null };
    if (op.table === 'categories') return { data: sparseCategories, error: null };
    if (op.table === 'master_products') return { data: sparseMasters, error: null };
    if (op.table === 'products') return { data: sparseListings, error: null };
    return { data: [], error: null };
  });
  const sparseLoaded = await loadInventory(sparsePageClient as unknown as RateSupabaseClient);
  assert.equal(sparseLoaded.categories.length, 1);
  assert.equal(sparseLoaded.masters.length, 1);
  assert.equal(sparseLoaded.listings.length, 1);

  // 4. loadInventory fails closed at 2_000_001 on single-page arrays for each table.
  for (const failingTable of ['categories', 'master_products', 'products'] as const) {
    const oversizedPageClient = new MockClassSupabaseClient(op => {
      if (op.gtFilter) return { data: [], error: null };
      if (op.table === failingTable) {
        return { data: new Array<unknown>(2_000_001), error: null };
      }
      return { data: [], error: null };
    });
    await assert.rejects(
      () => loadInventory(oversizedPageClient as unknown as RateSupabaseClient),
      /Catalog array exceeds maximum length 2000000/
    );
  }

  // 5. loadInventory fails closed when multi-page responses exceed 2_000_000 total rows.
  let pageCounter = 0;
  const multiPageOverflowClient = new MockClassSupabaseClient(op => {
    if (op.table !== 'categories') return { data: [], error: null };
    const startIdx = pageCounter * 1000;
    pageCounter += 1;
    const page = Array.from({ length: 1000 }, (_, i) => ({
      id: `c-${String(startIdx + i).padStart(7, '0')}`,
      slug: 'smartphones',
    }));
    return { data: page, error: null };
  });
  await assert.rejects(
    () => loadInventory(multiPageOverflowClient as unknown as RateSupabaseClient),
    /Catalog array exceeds maximum length 2000000/
  );
});
