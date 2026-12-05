/**
 * Hardening tests for DOS/Rate#2962: prototype pollution, throwing getters,
 * sparse arrays, non-plain DB rows, unsafe object keys, invalid/non-finite dates,
 * class-based Supabase clients, real @supabase/supabase-js createClient, CLI
 * entrypoint guards, and #2931 catalog array caps (> 50,000 non-truncation and
 * 2,000,001 fail-closed) in listing-freshness-report.ts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  bucketKey,
  buildFreshnessReport,
  loadFreshnessListings,
  oldestInStockAgeDays,
  parseFreshnessArgs,
  runListingFreshnessReportCli,
  type FreshnessListing,
} from '../jobs/listing-freshness-report.js';
import type { RateSupabaseClient } from '../types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-05T00:00:00Z');
const isoDaysAgo = (days: number): string => new Date(NOW - days * DAY_MS).toISOString();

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

interface MockQueryOp {
  table: string;
  selectCols: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  limitN?: number;
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;
  private limitN?: number;

  constructor(
    private readonly table: string,
    private readonly selectCols: string,
    private readonly handler: (op: MockQueryOp) => { data?: unknown; error?: unknown },
    filters: Array<[string, string, unknown]> = [],
    orderCol?: string,
    limitN?: number
  ) {
    this.filters = [...filters];
    this.orderCol = orderCol;
    this.limitN = limitN;
  }

  private next(opName: string, col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.table,
      this.selectCols,
      this.handler,
      [...this.filters, [opName, col, val]],
      this.orderCol,
      this.limitN
    );
  }

  eq(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('eq', col, val);
  }

  gt(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('gt', col, val);
  }

  order(col: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.table,
      this.selectCols,
      this.handler,
      this.filters,
      col,
      this.limitN
    );
  }

  limit(n: number): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.table,
      this.selectCols,
      this.handler,
      this.filters,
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
        selectCols: this.selectCols,
        filters: this.filters,
        orderCol: this.orderCol,
        limitN: this.limitN,
      })
    ).then(onFulfilled, onRejected);
  }
}

class MockClassQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly handler: (op: MockQueryOp) => { data?: unknown; error?: unknown }
  ) {}

  select(cols: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder(this.table, cols, this.handler);
  }
}

class MockClassSupabaseClient {
  public readonly ops: MockQueryOp[] = [];

  constructor(private readonly handler: (op: MockQueryOp) => { data?: unknown; error?: unknown }) {}

  from(table: string): MockClassQueryBuilder {
    return new MockClassQueryBuilder(table, op => {
      this.ops.push(op);
      return this.handler(op);
    });
  }
}

test('bucketKey validates finite non-negative numbers and rejects non-number or throwing objects', () => {
  assert.equal(bucketKey(0), 'older_than_0d');
  assert.equal(bucketKey(-0), 'older_than_0d');
  assert.equal(bucketKey(3), 'older_than_3d');
  assert.equal(bucketKey(3.5), 'older_than_3.5d');
  assert.equal(bucketKey(14), 'older_than_14d');

  for (const badDays of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
    -0.1,
    '3',
    null,
    undefined,
    Symbol('days'),
    {
      toString() {
        throw new Error('toString exploded');
      },
      valueOf() {
        throw new Error('valueOf exploded');
      },
    },
  ]) {
    assert.throws(
      () => bucketKey(badDays as unknown as number),
      /Bucket days must be a finite non-negative number\./
    );
  }
});

test('parseFreshnessArgs guards non-array, sparse, oversized, non-string, control-char, and throwing-getter argv', async () => {
  await withPollutedPrototypes(
    {
      write: true,
    },
    {
      0: '--write',
    },
    () => {
      parseFreshnessArgs([]);

      assert.throws(() => parseFreshnessArgs(null as unknown as string[]), /array/);
      assert.throws(() => parseFreshnessArgs(undefined as unknown as string[]), /array/);
      assert.throws(
        () => parseFreshnessArgs({ 0: '--write', length: 1 } as unknown as string[]),
        /array/
      );

      const sparse = new Array<string>(2);
      sparse[1] = '--write';
      assert.throws(() => parseFreshnessArgs(sparse), /sparse/);

      const sparseEmpty = new Array<string>(1);
      assert.throws(() => parseFreshnessArgs(sparseEmpty), /sparse/);

      const huge = new Array<string>(50_001);
      assert.throws(() => parseFreshnessArgs(huge), /bounds/);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(() => parseFreshnessArgs(throwingLengthProxy as unknown as string[]), /length/);

      const throwingElem = ['--write'];
      Object.defineProperty(throwingElem, 0, {
        configurable: true,
        get() {
          throw new Error('arg getter exploded');
        },
      });
      assert.throws(() => parseFreshnessArgs(throwingElem), /could not be read/);

      assert.throws(() => parseFreshnessArgs([123 as unknown as string]), /string/);
      assert.throws(() => parseFreshnessArgs([null as unknown as string]), /string/);
      assert.throws(() => parseFreshnessArgs(['--write\u0000']), /invalid characters/);
      assert.throws(() => parseFreshnessArgs(['--write\n']), /invalid characters/);
      assert.throws(() => parseFreshnessArgs(['x'.repeat(1025)]), /length bounds/);
      assert.throws(() => parseFreshnessArgs(['--write']), /Unknown CLI argument: "--write"\./);
    }
  );
});

test('buildFreshnessReport and oldestInStockAgeDays guard prototype pollution, throwing getters, sparse/non-plain rows, unsafe keys, and invalid dates', async () => {
  class ListingClass {
    id = 'class-row';
    platform = 'shopee';
    availability = 'in_stock';
    last_crawled_at = isoDaysAgo(20);
  }

  await withPollutedPrototypes(
    {
      availability: 'in_stock',
      platform: 'polluted',
      last_crawled_at: isoDaysAgo(100),
      in_stock: { value: 999, writable: false, configurable: true },
      never_crawled: { value: 999, writable: false, configurable: true },
      older_than_3d: { value: 999, writable: false, configurable: true },
      older_than_7d: 999,
      older_than_14d: 999,
      shopee: { value: { in_stock: 999 }, writable: false, configurable: true },
      unknown: 999,
    },
    {
      0: {
        id: 'arr-polluted-0',
        platform: 'lazada',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(50),
      },
      1: 999,
    },
    () => {
      const inheritedListing = Object.create({
        id: 'inherited-row',
        platform: 'tiki',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(30),
      }) as FreshnessListing;

      const throwingAvailability = withThrowingGetter(
        { id: 'throw-avail', platform: 'shopee', last_crawled_at: isoDaysAgo(20) } as Record<
          string,
          unknown
        >,
        'availability'
      ) as unknown as FreshnessListing;

      const throwingPlatform = withThrowingGetter(
        { id: 'throw-plat', availability: 'in_stock', last_crawled_at: isoDaysAgo(5) } as Record<
          string,
          unknown
        >,
        'platform'
      ) as unknown as FreshnessListing;

      const throwingCrawled = withThrowingGetter(
        { id: 'throw-crawl', platform: 'shopee', availability: 'in_stock' } as Record<
          string,
          unknown
        >,
        'last_crawled_at'
      ) as unknown as FreshnessListing;

      const dateObj = Object.assign(new Date(), {
        id: 'date-row',
        platform: 'shopee',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(20),
      }) as unknown as FreshnessListing;

      const protoThrowProxy = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('getPrototypeOf exploded');
          },
        }
      ) as unknown as FreshnessListing;

      const sparseListings = new Array<FreshnessListing>(16);
      // Index 0 left as a sparse hole to confirm Array.prototype[0] is ignored.
      sparseListings[1] = nullProto({
        id: 'null-proto-1',
        platform: 'shopee',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(20),
      });
      sparseListings[2] = new ListingClass();
      sparseListings[3] = inheritedListing;
      sparseListings[4] = dateObj;
      sparseListings[5] = protoThrowProxy;
      sparseListings[6] = null as unknown as FreshnessListing;
      sparseListings[7] = throwingAvailability;
      sparseListings[8] = throwingPlatform;
      sparseListings[9] = throwingCrawled;
      // Unsafe object keys & control chars map to 'unknown'.
      sparseListings[10] = {
        id: 'unsafe-proto',
        platform: '__proto__',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(1),
      };
      sparseListings[11] = {
        id: 'unsafe-ctor',
        platform: 'constructor',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(1),
      };
      sparseListings[12] = {
        id: 'unsafe-ctrl',
        platform: 'shopee\u0000',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(1),
      };
      // Invalid / non-finite dates count as never_crawled and do not affect oldestInStockAgeDays.
      sparseListings[13] = {
        id: 'bad-date-1',
        platform: 'tiki',
        availability: 'in_stock',
        last_crawled_at: 'not-a-date',
      };
      sparseListings[14] = {
        id: 'bad-date-2',
        platform: 'tiki',
        availability: 'in_stock',
        last_crawled_at: `${isoDaysAgo(25)}\u0000`,
      };
      // Index getter throwing element is skipped.
      Object.defineProperty(sparseListings, 15, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('listing index getter exploded');
        },
      });

      const sparseDays = new Array<number>(5);
      sparseDays[1] = 3;
      sparseDays[2] = Number.NaN;
      sparseDays[3] = -5;
      sparseDays[4] = 14;

      const report = buildFreshnessReport(sparseListings, NOW, sparseDays);
      assert.deepEqual(report.buckets_days, [3, 14]);
      assert.equal(report.generated_at, new Date(NOW).toISOString());
      assert.deepEqual(Object.keys(report.by_platform), ['shopee', 'tiki', 'unknown']);
      assert.equal(Object.hasOwn(report.by_platform, '__proto__'), false);
      assert.equal(Object.hasOwn(report.by_platform, 'constructor'), false);
      assert.equal(Object.hasOwn(report.by_platform, 'lazada'), false);
      assert.equal(Object.hasOwn(report.by_platform, 'polluted'), false);

      assert.deepEqual(report.by_platform.shopee, {
        in_stock: 2,
        never_crawled: 1,
        older_than_3d: 1,
        older_than_14d: 1,
      });
      assert.deepEqual(report.by_platform.tiki, {
        in_stock: 2,
        never_crawled: 2,
        older_than_3d: 0,
        older_than_14d: 0,
      });
      assert.deepEqual(report.by_platform.unknown, {
        in_stock: 4,
        never_crawled: 0,
        older_than_3d: 1,
        older_than_14d: 0,
      });
      assert.deepEqual(report.total, {
        in_stock: 8,
        never_crawled: 3,
        older_than_3d: 2,
        older_than_14d: 1,
      });
      assert.equal(report.stale_now, 1);

      assert.equal(oldestInStockAgeDays(sparseListings, NOW), 20);

      // Non-array listings fail safe to empty report / null age.
      const nonArrayReport = buildFreshnessReport(null as unknown as FreshnessListing[], NOW);
      assert.equal(nonArrayReport.total.in_stock, 0);
      assert.deepEqual(nonArrayReport.by_platform, {});
      assert.equal(oldestInStockAgeDays(null as unknown as FreshnessListing[], NOW), null);

      // Invalid/non-finite `now` fails closed in buildFreshnessReport and returns null in oldestInStockAgeDays.
      for (const badNow of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        8_640_000_000_000_001,
        -8_640_000_000_000_001,
        '2026-12-05',
        null,
        {
          valueOf() {
            throw new Error('valueOf exploded');
          },
        },
      ]) {
        assert.throws(
          () => buildFreshnessReport(sparseListings, badNow as unknown as number),
          /finite valid epoch timestamp/
        );
        assert.equal(oldestInStockAgeDays(sparseListings, badNow as unknown as number), null);
      }
    }
  );
});

test('loadFreshnessListings guards class-based Supabase clients, prototype pollution, sparse/non-plain DB rows, throwing getters, and real createClient', async () => {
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
      gt: () => {
        throw new Error('polluted Object.prototype.gt called');
      },
      order: () => {
        throw new Error('polluted Object.prototype.order called');
      },
      limit: () => {
        throw new Error('polluted Object.prototype.limit called');
      },
      data: [{ id: 'polluted-data-row' }],
      error: { message: 'polluted Object.prototype.error' },
      message: 'polluted Object.prototype.message',
      id: 'polluted-cursor-id',
      availability: 'in_stock',
      platform: 'polluted-platform',
      last_crawled_at: isoDaysAgo(99),
    },
    {
      0: {
        id: 'arr-polluted-row',
        platform: 'lazada',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(10),
      },
      1: {
        id: 'arr-polluted-row-1',
        platform: 'lazada',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(10),
      },
    },
    async () => {
      // 1. Multi-page class-based Supabase client with sparse arrays, null-prototype rows, non-plain rows, and throwing getters.
      const page1 = new Array<unknown>(5);
      // Index 0 left as a sparse hole.
      page1[1] = nullProto({
        id: 'p1',
        platform: 'shopee',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(2),
      });
      page1[2] = new Date(); // non-plain DB row skipped
      page1[3] = Object.create({
        id: 'inherited-db-row',
        platform: 'tiki',
        availability: 'in_stock',
        last_crawled_at: isoDaysAgo(5),
      }); // non-plain DB row skipped
      page1[4] = withThrowingGetter(
        {
          id: 'p2',
          availability: 'in_stock',
          last_crawled_at: isoDaysAgo(8),
        } as Record<string, unknown>,
        'platform'
      );

      let pageCall = 0;
      const classClient = new MockClassSupabaseClient(op => {
        assert.equal(op.table, 'products');
        assert.equal(op.selectCols, 'id, platform, availability, last_crawled_at');
        assert.equal(op.orderCol, 'id');
        assert.equal(op.limitN, 1000);
        pageCall += 1;
        if (pageCall === 1) {
          return { data: page1 };
        }
        const gtFilter = op.filters.find(([kind]) => kind === 'gt');
        if (pageCall === 2) {
          assert.deepEqual(gtFilter, ['gt', 'id', 'p2']);
          return {
            data: [
              {
                id: 'p3',
                platform: 'tiki',
                availability: 'in_stock',
                last_crawled_at: null,
              },
            ],
            error: null,
          };
        }
        assert.deepEqual(gtFilter, ['gt', 'id', 'p3']);
        return { data: [], error: null };
      });

      const loaded = await loadFreshnessListings(classClient as unknown as RateSupabaseClient);
      assert.deepEqual(loaded, [
        {
          id: 'p1',
          platform: 'shopee',
          availability: 'in_stock',
          last_crawled_at: isoDaysAgo(2),
        },
        {
          id: 'p2',
          platform: null,
          availability: 'in_stock',
          last_crawled_at: isoDaysAgo(8),
        },
        {
          id: 'p3',
          platform: 'tiki',
          availability: 'in_stock',
          last_crawled_at: null,
        },
      ]);

      // 2. Plain {} client and throwing getter client reject without touching Object.prototype.from.
      await assert.rejects(
        () => loadFreshnessListings({} as unknown as RateSupabaseClient),
        /method "from" is not available/
      );
      const throwingFromClient = withThrowingGetter({} as Record<string, unknown>, 'from');
      await assert.rejects(
        () => loadFreshnessListings(throwingFromClient as unknown as RateSupabaseClient),
        /method "from" is not available/
      );

      // 3. Incomplete builder missing eq/order/limit fails closed.
      const missingEqClient = {
        from: () => ({
          select: () => ({
            order: () => ({
              limit: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        }),
      };
      await assert.rejects(
        () => loadFreshnessListings(missingEqClient as unknown as RateSupabaseClient),
        /method "eq" is not available/
      );

      // 4. Error object missing own message ignores polluted Object.prototype.message.
      const noMsgErrClient = new MockClassSupabaseClient(() => ({
        data: null,
        error: {},
      }));
      await assert.rejects(
        () => loadFreshnessListings(noMsgErrClient as unknown as RateSupabaseClient),
        /products: unknown error/
      );

      // 5. Throwing getter on response error / error.message fails closed.
      const throwingResErrClient = new MockClassSupabaseClient(() =>
        withThrowingGetter({ data: [] } as Record<string, unknown>, 'error')
      );
      await assert.rejects(
        () => loadFreshnessListings(throwingResErrClient as unknown as RateSupabaseClient),
        /products: unknown error/
      );
      const throwingMsgErrClient = new MockClassSupabaseClient(() => ({
        data: null,
        error: withThrowingGetter({} as Record<string, unknown>, 'message'),
      }));
      await assert.rejects(
        () => loadFreshnessListings(throwingMsgErrClient as unknown as RateSupabaseClient),
        /products: unknown error/
      );

      // 6. Missing, non-plain, or throwing tail cursor fails closed instead of looping.
      const missingTailIdClient = new MockClassSupabaseClient(() => ({
        data: [{ platform: 'shopee', availability: 'in_stock', last_crawled_at: null }],
        error: null,
      }));
      await assert.rejects(
        () => loadFreshnessListings(missingTailIdClient as unknown as RateSupabaseClient),
        /products: missing key "id" on page tail row/
      );

      const throwingTailIdClient = new MockClassSupabaseClient(() => ({
        data: [withThrowingGetter({} as Record<string, unknown>, 'id')],
        error: null,
      }));
      await assert.rejects(
        () => loadFreshnessListings(throwingTailIdClient as unknown as RateSupabaseClient),
        /products: missing key "id" on page tail row/
      );

      const stuckCursorClient = new MockClassSupabaseClient(() => ({
        data: [
          { id: 'same-id', platform: 'shopee', availability: 'in_stock', last_crawled_at: null },
        ],
        error: null,
      }));
      await assert.rejects(
        () => loadFreshnessListings(stuckCursorClient as unknown as RateSupabaseClient),
        /keyset cursor "id" did not advance past "same-id"/
      );

      // 7. Real @supabase/supabase-js createClient + PostgrestClient + PostgrestQueryBuilder + PostgrestFilterBuilder.
      let reqPage = 0;
      const seenUrls: string[] = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async input => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            seenUrls.push(reqUrl);
            reqPage += 1;
            const body =
              reqPage === 1
                ? [
                    {
                      id: 'real-001',
                      platform: 'shopee',
                      availability: 'in_stock',
                      last_crawled_at: isoDaysAgo(4),
                    },
                    {
                      id: 'real-002',
                      platform: 'tiki',
                      availability: 'in_stock',
                      last_crawled_at: isoDaysAgo(16),
                    },
                  ]
                : reqPage === 2
                  ? [
                      {
                        id: 'real-003',
                        platform: 'lazada',
                        availability: 'in_stock',
                        last_crawled_at: null,
                      },
                    ]
                  : [];
            return new Response(JSON.stringify(body), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      const realRows = await loadFreshnessListings(realClient as unknown as RateSupabaseClient);
      assert.equal(realRows.length, 3);
      assert.deepEqual(
        realRows.map(r => r.id),
        ['real-001', 'real-002', 'real-003']
      );
      assert.equal(seenUrls.length, 3);
      assert.equal(new URL(seenUrls[0]!).searchParams.get('availability'), 'eq.in_stock');
      assert.equal(new URL(seenUrls[1]!).searchParams.get('id'), 'gt.real-002');

      // Real client handles HTTP error response cleanly.
      const failingRealClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async () =>
            new Response(JSON.stringify({ message: 'bad query\u0000' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            }),
        },
      }).schema('rate');

      await assert.rejects(
        () => loadFreshnessListings(failingRealClient as unknown as RateSupabaseClient),
        /products: bad query/
      );
    }
  );
});

test('runListingFreshnessReportCli guards polluted env, broken clients, runners, and works end-to-end with real createClient', async () => {
  await withPollutedPrototypes(
    {
      SUPABASE_URL: 'https://polluted.supabase.co',
      NEXT_PUBLIC_SUPABASE_URL: 'https://polluted.supabase.co',
      SUPABASE_ANON_KEY: 'polluted-anon-key',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'polluted-anon-key',
      env: { SUPABASE_URL: 'https://polluted.supabase.co', SUPABASE_ANON_KEY: 'polluted' },
      schema: () => {
        throw new Error('polluted Object.prototype.schema called');
      },
      loadListings: async () => [],
      now: () => 0,
      writeStderr: () => {},
      writeStdout: () => {},
    },
    {
      0: '--write',
    },
    async () => {
      // Missing env vars fail closed despite Object.prototype pollution.
      await assert.rejects(
        () => runListingFreshnessReportCli([], { env: {} }),
        /Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment\./
      );

      // Control chars in anon key fail closed.
      await assert.rejects(
        () =>
          runListingFreshnessReportCli([], {
            env: {
              SUPABASE_URL: 'https://example.supabase.co',
              SUPABASE_ANON_KEY: 'anon-key\u0000',
            },
          }),
        /Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment\./
      );

      // Malformed URL fails closed via resolveBackfillSupabaseTarget.
      await assert.rejects(
        () =>
          runListingFreshnessReportCli([], {
            env: {
              SUPABASE_URL: 'https://user:pass@example.supabase.co',
              SUPABASE_ANON_KEY: 'anon-test-key',
            },
          }),
        /must not contain embedded credentials/
      );

      // Non-plain runners and throwing getters fail closed.
      await assert.rejects(
        () => runListingFreshnessReportCli([], new Date() as never),
        /CLI runners must be a plain object\./
      );
      await assert.rejects(
        () =>
          runListingFreshnessReportCli(
            [],
            withThrowingGetter({} as Record<string, unknown>, 'env') as never
          ),
        /CLI runners\.env must be a plain data property\./
      );
      await assert.rejects(
        () =>
          runListingFreshnessReportCli([], {
            env: new Date() as never,
          }),
        /CLI runners\.env must be a plain object\./
      );
      await assert.rejects(
        () =>
          runListingFreshnessReportCli([], {
            env: {
              SUPABASE_URL: 'https://example.supabase.co',
              SUPABASE_ANON_KEY: 'anon-test-key',
            },
            loadListings: 'bad' as never,
          }),
        /runners\.loadListings must be a function\./
      );

      // Broken client without own/prototype schema() fails closed before touching Object.prototype.schema.
      await assert.rejects(
        () =>
          runListingFreshnessReportCli([], {
            env: {
              SUPABASE_URL: 'https://example.supabase.co',
              SUPABASE_ANON_KEY: 'anon-test-key',
            },
            createClientFn: (() => ({})) as never,
          }),
        /Supabase client method "schema" is not available/
      );

      // End-to-end with real createClient and custom fetch.
      let fetchCalls = 0;
      const stderrChunks: string[] = [];
      const stdoutChunks: string[] = [];
      const report = await runListingFreshnessReportCli([], {
        env: nullProto({
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_ANON_KEY: 'anon-test-key',
        }),
        createClientFn: ((url, key, opts) =>
          createClient(url, key, {
            ...opts,
            global: {
              fetch: async () => {
                fetchCalls += 1;
                const body =
                  fetchCalls === 1
                    ? [
                        {
                          id: 'cli-1',
                          platform: 'shopee',
                          availability: 'in_stock',
                          last_crawled_at: isoDaysAgo(20),
                        },
                      ]
                    : [];
                return new Response(JSON.stringify(body), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              },
            },
          })) as typeof createClient,
        now: () => NOW,
        writeStderr: chunk => stderrChunks.push(chunk),
        writeStdout: chunk => stdoutChunks.push(chunk),
      });

      assert.equal(report.total.in_stock, 1);
      assert.equal(report.stale_now, 1);
      assert.deepEqual(stderrChunks, [
        'Target: example.supabase.co (read-only)\n',
        'Oldest in-stock crawl: 20 days\n',
      ]);
      const parsedOut = JSON.parse(stdoutChunks.join('')) as typeof report;
      assert.deepEqual(parsedOut, report);
    }
  );
});

test('freshness report and loader process > 50_000 catalog rows without truncation and fail closed above 2_000_000 (#2931 regression)', async () => {
  // 1. buildFreshnessReport & oldestInStockAgeDays process 50_005 rows without truncating at 50_000.
  const largeListings: FreshnessListing[] = Array.from({ length: 50_005 }, (_, i) => ({
    id: `l-${String(i + 1).padStart(6, '0')}`,
    platform: i === 50_004 ? 'tiki' : 'shopee',
    availability: 'in_stock',
    last_crawled_at: i === 50_004 ? isoDaysAgo(30) : isoDaysAgo(1),
  }));
  const largeReport = buildFreshnessReport(largeListings, NOW);
  assert.equal(largeReport.total.in_stock, 50_005);
  assert.equal(largeReport.by_platform.shopee?.in_stock, 50_004);
  assert.equal(largeReport.by_platform.tiki?.in_stock, 1);
  assert.equal(largeReport.by_platform.tiki?.older_than_14d, 1);
  assert.equal(largeReport.stale_now, 1);
  assert.equal(oldestInStockAgeDays(largeListings, NOW), 30);

  // 2. Sparse array of length 50_005 with valid entry at index 50_004 is not truncated.
  const sparseTail = new Array<FreshnessListing>(50_005);
  sparseTail[50_004] = {
    id: 'l-sparse-tail',
    platform: 'tiki',
    availability: 'in_stock',
    last_crawled_at: isoDaysAgo(21),
  };
  const sparseReport = buildFreshnessReport(sparseTail, NOW);
  assert.equal(sparseReport.total.in_stock, 1);
  assert.equal(sparseReport.by_platform.tiki?.older_than_14d, 1);
  assert.equal(oldestInStockAgeDays(sparseTail, NOW), 21);

  // 3. loadFreshnessListings processes > 50_000 paged rows across 51 pages without truncation.
  const pagedClient = new MockClassSupabaseClient(op => {
    const gtFilter = op.filters.find(([kind]) => kind === 'gt');
    const cursor = gtFilter ? String(gtFilter[2]) : '';
    const startIdx = cursor ? Number(cursor.slice(2)) : 0;
    const batch = largeListings.slice(startIdx, startIdx + (op.limitN ?? 1000));
    return { data: batch, error: null };
  });
  const loadedLarge = await loadFreshnessListings(pagedClient as unknown as RateSupabaseClient);
  assert.equal(loadedLarge.length, 50_005);
  assert.equal(loadedLarge[50_004]?.id, 'l-050005');

  // 4. Oversized (> 2_000_000) arrays fail closed in buildFreshnessReport, oldestInStockAgeDays, and loadFreshnessListings.
  const oversized = new Array<FreshnessListing>(2_000_001);
  assert.throws(
    () => buildFreshnessReport(oversized, NOW),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => oldestInStockAgeDays(oversized, NOW),
    /Catalog array exceeds maximum length 2000000/
  );

  const singlePageOverflowClient = new MockClassSupabaseClient(() => ({
    data: new Array<unknown>(2_000_001),
    error: null,
  }));
  await assert.rejects(
    () => loadFreshnessListings(singlePageOverflowClient as unknown as RateSupabaseClient),
    /Catalog array exceeds maximum length 2000000/
  );

  const pageOfThousand = Array.from({ length: 1000 }, (_, i) => ({
    id: `m-${i}`,
    platform: 'shopee',
    availability: 'in_stock',
    last_crawled_at: isoDaysAgo(1),
  }));
  let multiPageSeq = 0;
  const multiPageOverflowClient = new MockClassSupabaseClient(() => {
    multiPageSeq += 1;
    const base = (multiPageSeq - 1) * 1000;
    return {
      data: pageOfThousand.map((row, idx) => ({
        ...row,
        id: `m-${String(base + idx + 1).padStart(7, '0')}`,
      })),
      error: null,
    };
  });
  await assert.rejects(
    () => loadFreshnessListings(multiPageOverflowClient as unknown as RateSupabaseClient),
    /Catalog array exceeds maximum length 2000000/
  );
});
