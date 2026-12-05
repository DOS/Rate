import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import type { FlagshipDeviceSeed } from '../flagship-seed-data.js';
import {
  DEFAULT_AUDIT_CATEGORIES,
  explainDraft,
  loadDrafts,
  parseAuditArgs,
  summarizeDraftAudit,
  type AuditSeeds,
  type DraftAuditInput,
  type DraftAuditRow,
} from '../jobs/audit-electronics-drafts.js';
import {
  SOURCED_SEED_SETS,
  isSourcedSeedModelKey,
  type PublishListing,
} from '../publish-predicate.js';
import type { RateSupabaseClient } from '../types.js';

const BASE_SEED = SOURCED_SEED_SETS.flat().find(
  s => s.categorySlug === 'smartphones' && s.images.length > 0 && isSourcedSeedModelKey(s.model_key)
) as FlagshipDeviceSeed;

function makeSeed(model_key: string, over: Partial<FlagshipDeviceSeed> = {}): FlagshipDeviceSeed {
  return { ...BASE_SEED, model_key, ...over };
}

function makeListing(platform: string, price = 10_000_000): PublishListing {
  return {
    platform,
    price_current: price,
    currency: 'VND',
    availability: 'in_stock',
    stock: null,
    origin: null,
  };
}

function makeDraft(model_key: string, over: Partial<DraftAuditInput> = {}): DraftAuditInput {
  return {
    model_key,
    category_slug: 'smartphones',
    images: BASE_SEED.images,
    slug: BASE_SEED.slug,
    category_id: 'cat-smartphones',
    thumbnail: BASE_SEED.images[0]!,
    specifications: BASE_SEED.specifications,
    listings: [makeListing('fptshop'), makeListing('hoanghamobile')],
    ...over,
  };
}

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
  eqFilters: Array<[string, unknown]>;
  inFilters: Array<[string, readonly unknown[]]>;
  gtFilter?: [string, unknown];
  orderCol?: string;
  limitN?: number;
}

class MockClassFilterBuilder {
  constructor(
    private readonly table: string,
    private readonly columns: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    private readonly eqFilters: Array<[string, unknown]> = [],
    private readonly inFilters: Array<[string, readonly unknown[]]> = [],
    private readonly gtFilter?: [string, unknown],
    private readonly orderCol?: string,
    private readonly limitN?: number
  ) {}

  eq(col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.table,
      this.columns,
      this.handler,
      [...this.eqFilters, [col, val]],
      this.inFilters,
      this.gtFilter,
      this.orderCol,
      this.limitN
    );
  }

  in(col: string, vals: readonly unknown[]): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.table,
      this.columns,
      this.handler,
      this.eqFilters,
      [...this.inFilters, [col, vals]],
      this.gtFilter,
      this.orderCol,
      this.limitN
    );
  }

  gt(col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.table,
      this.columns,
      this.handler,
      this.eqFilters,
      this.inFilters,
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
      this.eqFilters,
      this.inFilters,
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
      this.eqFilters,
      this.inFilters,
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
        eqFilters: this.eqFilters,
        inFilters: this.inFilters,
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

test('parseAuditArgs guards non-array, sparse, oversized, non-string, control-char, unsafe slug, and throwing-getter argv', async () => {
  await withPollutedPrototypes(
    {
      category: 'earbuds',
    },
    {
      0: '--polluted',
      1: 'earbuds',
    },
    () => {
      assert.throws(() => parseAuditArgs(null as unknown as string[]), /array/);
      assert.throws(() => parseAuditArgs(undefined as unknown as string[]), /array/);
      assert.throws(
        () =>
          parseAuditArgs({ 0: '--category', 1: 'smartphones', length: 2 } as unknown as string[]),
        /array/
      );

      const sparse = new Array<string>(2);
      sparse[1] = '--category';
      assert.throws(() => parseAuditArgs(sparse), /sparse/);

      // argv stays bounded at 50_000.
      const huge = new Array<string>(50_001);
      assert.throws(() => parseAuditArgs(huge), /bounds/);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(() => parseAuditArgs(throwingLengthProxy as unknown as string[]), /length/);

      const throwingElem = ['--category', 'smartphones'];
      Object.defineProperty(throwingElem, 0, {
        configurable: true,
        get() {
          throw new Error('arg getter exploded');
        },
      });
      assert.throws(() => parseAuditArgs(throwingElem), /could not be read/);

      assert.throws(() => parseAuditArgs([123 as unknown as string]), /string/);
      assert.throws(() => parseAuditArgs([null as unknown as string]), /string/);
      assert.throws(() => parseAuditArgs(['--category\u0000']), /invalid characters/);
      assert.throws(() => parseAuditArgs(['--category', 'smartphones\n']), /invalid characters/);
      assert.throws(() => parseAuditArgs(['x'.repeat(65_537)]), /length bounds/);
      assert.throws(() => parseAuditArgs(['--category', '__proto__']), /Invalid category slug/);
      assert.throws(() => parseAuditArgs(['--category', 'constructor']), /Invalid category slug/);
      assert.throws(() => parseAuditArgs(['--unknown']), /Unknown argument/);

      assert.deepEqual(parseAuditArgs([]).categories, DEFAULT_AUDIT_CATEGORIES);
      assert.deepEqual(parseAuditArgs(['--category', 'laptops, tablets']).categories, [
        'laptops',
        'tablets',
      ]);
    }
  );
});

test('explainDraft guards prototype pollution, throwing getters, sparse arrays, non-plain inputs, unsafe keys, and null-prototype objects', async () => {
  const categoryIds = new Map([['smartphones', 'cat-smartphones']]);
  const seeds: AuditSeeds = {
    sourced: [makeSeed('acme:alpha:128gb')],
    flagship: [makeSeed('acme:old:128gb', { sources: {} })],
  };

  await withPollutedPrototypes(
    {
      get: () => 'cat-polluted',
    },
    {},
    () => {
      assert.throws(
        () =>
          explainDraft(
            makeDraft('acme:alpha:128gb'),
            seeds,
            {} as unknown as ReadonlyMap<string, string>
          ),
        /categoryIds to be a Map/
      );
    }
  );

  await withPollutedPrototypes(
    {
      model_key: 'acme:alpha:128gb',
      category_slug: 'earbuds',
      entityType: 'service',
      currency: 'PCT',
      images: BASE_SEED.images,
      slug: BASE_SEED.slug,
      category_id: 'cat-smartphones',
      thumbnail: BASE_SEED.images[0],
      specifications: BASE_SEED.specifications,
      metadata: { m0_rekeyed_from: 'acme:old:128gb' },
      m0_rekeyed_from: 'acme:old:128gb',
      listings: [makeListing('fptshop'), makeListing('hoanghamobile')],
      sourced: [makeSeed('acme:alpha:128gb')],
      flagship: [makeSeed('acme:old:128gb')],
      categorySlug: 'earbuds',
      platform: 'polluted-chain',
      availability: 'in_stock',
      price_current: 99_000_000,
    },
    {
      0: makeSeed('acme:alpha:128gb'),
      1: 'polluted-model-segment',
    },
    () => {
      // Non-plain draft / seeds / categoryIds fail closed.
      assert.throws(
        () => explainDraft(null as unknown as DraftAuditInput, seeds, categoryIds),
        /plain draft/
      );
      assert.throws(
        () => explainDraft(new Date() as unknown as DraftAuditInput, seeds, categoryIds),
        /plain draft/
      );
      assert.throws(
        () =>
          explainDraft(
            makeDraft('acme:alpha:128gb'),
            new Date() as unknown as AuditSeeds,
            categoryIds
          ),
        /plain seeds/
      );
      assert.throws(
        () =>
          explainDraft(
            makeDraft('acme:alpha:128gb'),
            seeds,
            {} as unknown as ReadonlyMap<string, string>
          ),
        /categoryIds to be a Map/
      );

      // Unsafe / control-char model_key fails closed.
      assert.throws(
        () => explainDraft(makeDraft('__proto__'), seeds, categoryIds),
        /valid draft\.model_key/
      );
      assert.throws(
        () => explainDraft(makeDraft('constructor'), seeds, categoryIds),
        /valid draft\.model_key/
      );
      assert.throws(
        () => explainDraft(makeDraft('acme:alpha:128gb\u0000'), seeds, categoryIds),
        /valid draft\.model_key/
      );

      // Throwing getters on draft or seeds properties fail closed.
      assert.throws(
        () =>
          explainDraft(
            withThrowingGetter(makeDraft('acme:alpha:128gb'), 'listings'),
            seeds,
            categoryIds
          ),
        /could not read draft properties/
      );
      assert.throws(
        () =>
          explainDraft(
            makeDraft('acme:alpha:128gb'),
            withThrowingGetter({ ...seeds }, 'sourced'),
            categoryIds
          ),
        /could not read seeds properties/
      );

      // Null-prototype draft, seed, metadata, and listings work even under heavy pollution,
      // and sparse/non-plain elements in listings/seeds/images are handled safely.
      const sparseListings = new Array<PublishListing>(4);
      sparseListings[1] = new Date() as unknown as PublishListing;
      sparseListings[2] = nullProto(makeListing('fptshop'));
      sparseListings[3] = nullProto(makeListing('hoanghamobile'));

      const sparseSourced = new Array<FlagshipDeviceSeed>(4);
      sparseSourced[1] = new Date() as unknown as FlagshipDeviceSeed;
      sparseSourced[2] = withThrowingGetter(makeSeed('acme:bad-seed:128gb'), 'images');
      sparseSourced[3] = nullProto(makeSeed('acme:alpha:128gb'));

      const row = explainDraft(
        nullProto(
          makeDraft('acme:alpha:128gb', {
            listings: sparseListings,
            metadata: nullProto({}),
          })
        ),
        nullProto({ sourced: sparseSourced, flagship: [] }),
        categoryIds
      );
      assert.equal(row.publishable, true);
      assert.deepEqual(row.reasons, []);
      assert.equal(row.chains, 2);
      assert.equal(row.listings, 2);

      // Missing optional fields must not inherit Object.prototype.m0_rekeyed_from / entityType / currency.
      const unseeded = explainDraft(
        nullProto({
          model_key: 'acme:unseeded:128gb',
          category_slug: 'smartphones',
          images: BASE_SEED.images,
          listings: [makeListing('fptshop', 500_000), makeListing('hoanghamobile', 500_000)],
        }),
        seeds,
        categoryIds
      );
      // Device floor (1_200_000) still applies because Object.prototype.entityType/currency/category_slug are ignored.
      assert.equal(unseeded.chains, 0);
      assert.deepEqual(unseeded.reasons, ['no_seed', 'insufficient_chains']);

      // Array.prototype[1] pollution must not match a single-segment model_key without colons.
      const noColon = explainDraft(
        makeDraft('acme'),
        { sourced: [makeSeed('acme:polluted-model-segment:128gb')], flagship: [] },
        categoryIds
      );
      assert.deepEqual(noColon.reasons, ['no_seed']);

      // Nested throwing getter on draft.specifications fails publishBlockers safely instead of crashing.
      const throwingSpecs = withThrowingGetter({}, 'camera');
      const badSpecsRow = explainDraft(
        makeDraft('acme:alpha:128gb', { specifications: throwingSpecs }),
        seeds,
        categoryIds
      );
      assert.deepEqual(badSpecsRow.reasons, ['publish_job_blockers']);
    }
  );
});

test('summarizeDraftAudit guards prototype pollution, throwing getters, sparse/non-plain rows, unsafe keys, and null-prototype rows', async () => {
  await withPollutedPrototypes(
    {
      no_seed: 999,
      publishable: true,
      reasons: ['no_seed'],
    },
    {
      0: {
        model_key: 'polluted',
        category_slug: 'smartphones',
        seed: 'none',
        chains: 0,
        listings: 0,
        reasons: ['no_seed'],
        jobBlockers: [],
        publishable: false,
      },
    },
    () => {
      const sparseRows = new Array<DraftAuditRow>(7);
      sparseRows[1] = new Date() as unknown as DraftAuditRow;
      sparseRows[2] = new Map() as unknown as DraftAuditRow;
      sparseRows[3] = withThrowingGetter(
        {
          model_key: 'm-throw',
          category_slug: 'smartphones',
          seed: 'none',
          chains: 0,
          listings: 0,
          reasons: ['no_seed'],
          jobBlockers: [],
          publishable: false,
        } as DraftAuditRow,
        'reasons'
      );
      sparseRows[4] = nullProto<DraftAuditRow>({
        model_key: 'm1',
        category_slug: 'smartphones',
        seed: 'sourced',
        chains: 2,
        listings: 2,
        reasons: [],
        jobBlockers: [],
        publishable: true,
      });
      sparseRows[5] = nullProto<DraftAuditRow>({
        model_key: 'm2',
        category_slug: 'smartphones',
        seed: 'none',
        chains: 0,
        listings: 0,
        reasons: [
          'no_seed',
          '__proto__',
          'constructor',
          'toString',
          'bad\u0000reason',
        ] as unknown as DraftAuditRow['reasons'],
        jobBlockers: [],
        publishable: false,
      });
      // Missing own publishable must NOT read polluted Object.prototype.publishable = true.
      sparseRows[6] = {
        model_key: 'm3',
        category_slug: 'smartphones',
        seed: 'none',
        chains: 0,
        listings: 0,
        reasons: ['no_seed'],
        jobBlockers: [],
      } as unknown as DraftAuditRow;

      const summary = summarizeDraftAudit(sparseRows);
      assert.equal(summary.drafts, 3);
      assert.equal(summary.publishable, 1);
      assert.deepEqual(summary.byReason, { no_seed: 2 });
      assert.deepEqual(summary.byReasons, [
        { reasons: 'no_seed', count: 2 },
        { reasons: 'publishable', count: 1 },
      ]);
      assert.equal(Object.hasOwn(summary.byReason, '__proto__'), false);
      assert.equal(Object.hasOwn(summary.byReason, 'constructor'), false);
    }
  );
});

test('loadDrafts supports class-based and real @supabase/supabase-js clients under prototype pollution and fails closed on malformed responses', async () => {
  class RowClass {
    id = 'row-class';
    slug = 'smartphones';
  }

  await withPollutedPrototypes(
    {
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
      limit: () => {
        throw new Error('polluted Object.prototype.limit called');
      },
      error: { message: 'polluted Object.prototype.error' },
      message: 'polluted Object.prototype.message',
      data: [{ id: 'polluted-row' }],
      id: 'polluted-id',
      slug: 'earbuds',
      model_key: 'polluted:key:128gb',
      category_id: 'cat-polluted',
      cluster_id: 'm-1',
      platform: 'polluted-chain',
      availability: 'in_stock',
      price_current: 99_000_000,
    },
    {
      0: { id: 'polluted-array-row', slug: 'polluted' },
    },
    async () => {
      // 1. Class-based client with multi-page keyset pagination, sparse holes, non-plain rows, and nullProto rows.
      const manyListings = Array.from({ length: 1050 }, (_, i) =>
        nullProto({
          id: `p-${String(i + 1).padStart(5, '0')}`,
          cluster_id: 'm-1',
          platform: i < 1040 ? 'fptshop' : 'hoanghamobile',
          price_current: 10_000_000,
          currency: 'VND',
          availability: 'in_stock',
          stock: null,
          origin: 'crawl',
        })
      );

      const classClient = new MockClassSupabaseClient(op => {
        if (op.table === 'categories') {
          if (op.gtFilter) return { data: [], error: null };
          const cats = new Array<unknown>(5);
          cats[1] = new Date();
          cats[2] = new RowClass();
          cats[3] = { id: '__proto__', slug: 'earbuds' };
          cats[4] = nullProto({ id: 'cat-smartphones', slug: 'smartphones' });
          // Omit `error` property to verify Object.prototype.error is ignored.
          return { data: cats };
        }
        if (op.table === 'master_products') {
          if (op.gtFilter) return { data: [], error: null };
          const draftRows = new Array<unknown>(5);
          draftRows[1] = new Date();
          draftRows[2] = withThrowingGetter(
            {
              id: 'm-throw',
              model_key: 'acme:alpha:128gb',
              category_id: 'cat-smartphones',
            },
            'images'
          );
          draftRows[3] = {
            id: 'constructor',
            model_key: 'acme:alpha:128gb',
            category_id: 'cat-smartphones',
          };
          draftRows[4] = nullProto({
            id: 'm-1',
            model_key: 'acme:alpha:128gb',
            slug: BASE_SEED.slug,
            category_id: 'cat-smartphones',
            images: BASE_SEED.images,
            thumbnail: BASE_SEED.images[0],
            specifications: BASE_SEED.specifications,
            metadata: nullProto({}),
          });
          return { data: draftRows, error: null };
        }
        if (op.table === 'products') {
          const cursor = op.gtFilter ? String(op.gtFilter[1]) : '';
          const remaining = manyListings.filter(l => l.id > cursor);
          return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
        }
        return { data: [], error: null };
      });

      const loaded = await loadDrafts(classClient as unknown as RateSupabaseClient, [
        'smartphones',
      ]);
      assert.equal(loaded.categoryIds.get('smartphones'), 'cat-smartphones');
      assert.equal(loaded.drafts.length, 1);
      assert.equal(loaded.drafts[0]!.model_key, 'acme:alpha:128gb');
      assert.equal(loaded.drafts[0]!.listings.length, 1050);

      // 2. Non-array categories, plain {} client, and throwing client.from fail closed.
      await assert.rejects(
        () => loadDrafts(classClient as unknown as RateSupabaseClient, null as unknown as string[]),
        /categories to be an array/
      );
      await assert.rejects(
        () => loadDrafts({} as unknown as RateSupabaseClient, ['smartphones']),
        /method "from" is not available/
      );
      const throwingFromClient = withThrowingGetter({} as Record<string, unknown>, 'from');
      await assert.rejects(
        () => loadDrafts(throwingFromClient as unknown as RateSupabaseClient, ['smartphones']),
        /method "from" is not available/
      );

      // 3. Error objects without `message`, throwing `error.message`, and throwing `res.error` fail closed.
      await assert.rejects(
        () =>
          loadDrafts(
            new MockClassSupabaseClient(() => ({
              data: null,
              error: {},
            })) as unknown as RateSupabaseClient,
            ['smartphones']
          ),
        /Failed to read categories: unknown error/
      );
      await assert.rejects(
        () =>
          loadDrafts(
            new MockClassSupabaseClient(() => ({
              data: null,
              error: withThrowingGetter({}, 'message'),
            })) as unknown as RateSupabaseClient,
            ['smartphones']
          ),
        /Failed to read categories: unknown error/
      );
      await assert.rejects(
        () =>
          loadDrafts(
            new MockClassSupabaseClient(() =>
              withThrowingGetter({ data: null } as Record<string, unknown>, 'error')
            ) as unknown as RateSupabaseClient,
            ['smartphones']
          ),
        /Failed to read categories: unknown error/
      );

      // 4. Missing tail cursor, non-plain tail, throwing tail id, and stuck cursor fail closed.
      await assert.rejects(
        () =>
          loadDrafts(
            new MockClassSupabaseClient(() => ({
              data: [{ slug: 'smartphones' }],
              error: null,
            })) as unknown as RateSupabaseClient,
            ['smartphones']
          ),
        /categories: missing key "id" on page tail row/
      );
      await assert.rejects(
        () =>
          loadDrafts(
            new MockClassSupabaseClient(() => ({
              data: [new Date()],
              error: null,
            })) as unknown as RateSupabaseClient,
            ['smartphones']
          ),
        /categories: missing key "id" on page tail row/
      );
      await assert.rejects(
        () =>
          loadDrafts(
            new MockClassSupabaseClient(() => ({
              data: [withThrowingGetter({}, 'id')],
              error: null,
            })) as unknown as RateSupabaseClient,
            ['smartphones']
          ),
        /categories: missing key "id" on page tail row/
      );
      await assert.rejects(
        () =>
          loadDrafts(
            new MockClassSupabaseClient(() => ({
              data: [{ id: 'stuck-id', slug: 'smartphones' }],
              error: null,
            })) as unknown as RateSupabaseClient,
            ['smartphones']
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
              return new Response(
                JSON.stringify([{ id: 'cat-smartphones', slug: 'smartphones' }]),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            if (table === 'master_products') {
              return new Response(
                JSON.stringify([
                  {
                    id: 'm1',
                    model_key: 'acme:alpha:128gb',
                    slug: BASE_SEED.slug,
                    category_id: 'cat-smartphones',
                    images: BASE_SEED.images,
                    thumbnail: BASE_SEED.images[0],
                    specifications: BASE_SEED.specifications,
                    metadata: {},
                  },
                ]),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            if (table === 'products') {
              return new Response(
                JSON.stringify([
                  { id: 'p1', cluster_id: 'm1', ...makeListing('fptshop') },
                  { id: 'p2', cluster_id: 'm1', ...makeListing('hoanghamobile') },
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

      const realLoaded = await loadDrafts(realClient as unknown as RateSupabaseClient, [
        'smartphones',
      ]);
      assert.equal(realLoaded.drafts.length, 1);
      assert.equal(realLoaded.drafts[0]!.listings.length, 2);
      const explained = explainDraft(
        realLoaded.drafts[0]!,
        { sourced: [makeSeed('acme:alpha:128gb')], flagship: [] },
        realLoaded.categoryIds
      );
      assert.equal(explained.publishable, true);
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
        () => loadDrafts(failingRealClient as unknown as RateSupabaseClient, ['smartphones']),
        /Failed to read categories: db unavailable/
      );
    }
  );
});

test('explainDraft, summarizeDraftAudit, and loadDrafts process > 50_000 catalog items without truncation and fail closed at 2_000_001 (#2931 regression)', async () => {
  const categoryIds = new Map([['smartphones', 'cat-smartphones']]);

  // 1. explainDraft processes sparse arrays > 50_000 without silent truncation.
  const sparseSourced = new Array<FlagshipDeviceSeed>(50_005);
  sparseSourced[50_004] = makeSeed('acme:alpha:128gb');

  const sparseFlagship = new Array<FlagshipDeviceSeed>(50_005);
  sparseFlagship[50_004] = makeSeed('acme:old-key:128gb', { sources: {} });

  const sparseListings = new Array<PublishListing>(50_005);
  sparseListings[50_003] = makeListing('fptshop');
  sparseListings[50_004] = makeListing('hoanghamobile');

  const sparseExplained = explainDraft(
    makeDraft('acme:alpha:128gb', { listings: sparseListings }),
    { sourced: sparseSourced, flagship: sparseFlagship },
    categoryIds
  );
  assert.equal(sparseExplained.publishable, true);
  assert.equal(sparseExplained.chains, 2);
  assert.equal(sparseExplained.listings, 2);

  // Also test dense > 50_000 listings where the second chain is at index 50_004.
  const denseListings = Array.from({ length: 50_005 }, (_, i) =>
    makeListing(i < 50_004 ? 'fptshop' : 'hoanghamobile')
  );
  const denseExplained = explainDraft(
    makeDraft('acme:alpha:128gb', { listings: denseListings }),
    { sourced: [makeSeed('acme:alpha:128gb')], flagship: [] },
    categoryIds
  );
  assert.equal(denseExplained.publishable, true);
  assert.equal(denseExplained.chains, 2);
  assert.equal(denseExplained.listings, 50_005);

  // 2. summarizeDraftAudit processes > 50_000 rows without silent truncation.
  const sparseSummaryRows = new Array<DraftAuditRow>(50_005);
  sparseSummaryRows[50_004] = sparseExplained;
  const sparseSummary = summarizeDraftAudit(sparseSummaryRows);
  assert.equal(sparseSummary.drafts, 1);
  assert.equal(sparseSummary.publishable, 1);

  const denseSummaryRows = Array.from({ length: 50_005 }, () => sparseExplained);
  const denseSummary = summarizeDraftAudit(denseSummaryRows);
  assert.equal(denseSummary.drafts, 50_005);
  assert.equal(denseSummary.publishable, 50_005);

  // 3. Oversized (2_000_001) arrays fail closed in explainDraft and summarizeDraftAudit.
  const oversized = new Array<never>(2_000_001);
  assert.throws(
    () =>
      explainDraft(
        makeDraft('acme:alpha:128gb'),
        { sourced: oversized, flagship: [] },
        categoryIds
      ),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      explainDraft(
        makeDraft('acme:alpha:128gb'),
        { sourced: [], flagship: oversized },
        categoryIds
      ),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      explainDraft(
        makeDraft('acme:alpha:128gb', { listings: oversized }),
        { sourced: [makeSeed('acme:alpha:128gb')], flagship: [] },
        categoryIds
      ),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => summarizeDraftAudit(oversized),
    /Catalog array exceeds maximum length 2000000/
  );

  // 4. loadDrafts processes > 50_000 keyset-paged rows AND > 50_000 sparse single-page rows without truncation.
  const pagedListings = Array.from({ length: 50_005 }, (_, i) => ({
    id: `pl-${String(i + 1).padStart(6, '0')}`,
    cluster_id: 'm1',
    platform: i < 50_004 ? 'fptshop' : 'hoanghamobile',
    price_current: 10_000_000,
    currency: 'VND',
    availability: 'in_stock',
    stock: null,
    origin: 'crawl',
  }));
  const largePagedClient = new MockClassSupabaseClient(op => {
    if (op.table === 'categories') {
      if (op.gtFilter) return { data: [], error: null };
      return { data: [{ id: 'cat-smartphones', slug: 'smartphones' }], error: null };
    }
    if (op.table === 'master_products') {
      if (op.gtFilter) return { data: [], error: null };
      return {
        data: [
          {
            id: 'm1',
            model_key: 'acme:alpha:128gb',
            slug: BASE_SEED.slug,
            category_id: 'cat-smartphones',
            images: BASE_SEED.images,
            thumbnail: BASE_SEED.images[0],
            specifications: BASE_SEED.specifications,
            metadata: {},
          },
        ],
        error: null,
      };
    }
    if (op.table === 'products') {
      const cursor = op.gtFilter ? String(op.gtFilter[1]) : '';
      const remaining = pagedListings.filter(l => l.id > cursor);
      return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
    }
    return { data: [], error: null };
  });
  const largeLoaded = await loadDrafts(largePagedClient as unknown as RateSupabaseClient, [
    'smartphones',
  ]);
  assert.equal(largeLoaded.drafts.length, 1);
  assert.equal(largeLoaded.drafts[0]!.listings.length, 50_005);

  const sparseCatRows = new Array<unknown>(50_005);
  sparseCatRows[50_004] = { id: 'cat-smartphones', slug: 'smartphones' };
  const sparseDraftRows = new Array<unknown>(50_005);
  sparseDraftRows[50_004] = {
    id: 'm1',
    model_key: 'acme:alpha:128gb',
    slug: BASE_SEED.slug,
    category_id: 'cat-smartphones',
    images: BASE_SEED.images,
    thumbnail: BASE_SEED.images[0],
    specifications: BASE_SEED.specifications,
    metadata: {},
  };
  const sparseProdRows = new Array<unknown>(50_005);
  sparseProdRows[50_004] = { id: 'p-tail', cluster_id: 'm1', ...makeListing('fptshop') };

  const sparsePageClient = new MockClassSupabaseClient(op => {
    if (op.gtFilter) return { data: [], error: null };
    if (op.table === 'categories') return { data: sparseCatRows, error: null };
    if (op.table === 'master_products') return { data: sparseDraftRows, error: null };
    if (op.table === 'products') return { data: sparseProdRows, error: null };
    return { data: [], error: null };
  });
  const sparseLoaded = await loadDrafts(sparsePageClient as unknown as RateSupabaseClient, [
    'smartphones',
  ]);
  assert.equal(sparseLoaded.categoryIds.get('smartphones'), 'cat-smartphones');
  assert.equal(sparseLoaded.drafts.length, 1);
  assert.equal(sparseLoaded.drafts[0]!.listings.length, 1);

  // 5. loadDrafts fails closed at 2_000_001 on single-page arrays for each table.
  for (const failingTable of ['categories', 'master_products', 'products'] as const) {
    const oversizedPageClient = new MockClassSupabaseClient(op => {
      if (op.gtFilter) return { data: [], error: null };
      if (op.table === failingTable) {
        return { data: new Array<unknown>(2_000_001), error: null };
      }
      if (op.table === 'categories') {
        return { data: [{ id: 'cat-smartphones', slug: 'smartphones' }], error: null };
      }
      if (op.table === 'master_products') {
        return {
          data: [
            {
              id: 'm1',
              model_key: 'acme:alpha:128gb',
              slug: BASE_SEED.slug,
              category_id: 'cat-smartphones',
              images: BASE_SEED.images,
              thumbnail: BASE_SEED.images[0],
              specifications: BASE_SEED.specifications,
              metadata: {},
            },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });
    await assert.rejects(
      () => loadDrafts(oversizedPageClient as unknown as RateSupabaseClient, ['smartphones']),
      /Catalog array exceeds maximum length 2000000/
    );
  }

  // 6. loadDrafts fails closed when multi-page responses exceed 2_000_000 total rows.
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
    () => loadDrafts(multiPageOverflowClient as unknown as RateSupabaseClient, ['smartphones']),
    /Catalog array exceeds maximum length 2000000/
  );
});
