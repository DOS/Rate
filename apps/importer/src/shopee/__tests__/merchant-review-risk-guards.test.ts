import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_VALID_VND_PRICE } from '@repo/shared-data';
import { AiReviewAnalyzer } from '../ai-review-analyzer.js';
import {
  MAX_MERCHANT_FOLLOWER_COUNT,
  MERCHANT_RISK_SELECT,
  PRODUCT_RISK_SELECT,
  REVIEW_RISK_SELECT,
  loadAndScoreMerchant,
  mapStoredReview,
  normalizeSafeId,
  scoreMerchants,
  scoreSellerReviewRisk,
  strongestPriceAnomaly,
  toValidPrice,
  uniqueIds,
  type MerchantRow,
  type ProductRow,
  type ReviewRow,
} from '../merchant-review-risk.js';
import type { RateSupabaseClient } from '../types.js';

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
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

interface QueryCall {
  table: string;
  selectCols: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  limitN?: number;
  single?: boolean;
}

class MockPostgrestFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;
  private limitN?: number;

  constructor(
    private readonly table: string,
    private readonly selectCols: string,
    private readonly handler: (call: QueryCall) => { data: unknown; error: unknown },
    filters: Array<[string, string, unknown]> = []
  ) {
    this.filters = [...filters];
  }

  eq(col: string, val: unknown): MockPostgrestFilterBuilder {
    return new MockPostgrestFilterBuilder(this.table, this.selectCols, this.handler, [
      ...this.filters,
      ['eq', col, val],
    ]);
  }

  in(col: string, vals: unknown[]): MockPostgrestFilterBuilder {
    return new MockPostgrestFilterBuilder(this.table, this.selectCols, this.handler, [
      ...this.filters,
      ['in', col, vals],
    ]);
  }

  gt(col: string, val: unknown): MockPostgrestFilterBuilder {
    return new MockPostgrestFilterBuilder(this.table, this.selectCols, this.handler, [
      ...this.filters,
      ['gt', col, val],
    ]);
  }

  order(col: string): MockPostgrestFilterBuilder {
    const next = new MockPostgrestFilterBuilder(
      this.table,
      this.selectCols,
      this.handler,
      this.filters
    );
    next.orderCol = col;
    next.limitN = this.limitN;
    return next;
  }

  limit(n: number): Promise<{ data: unknown; error: unknown }> {
    return Promise.resolve(
      this.handler({
        table: this.table,
        selectCols: this.selectCols,
        filters: this.filters,
        orderCol: this.orderCol,
        limitN: n,
      })
    );
  }

  maybeSingle(): Promise<{ data: unknown; error: unknown }> {
    return Promise.resolve(
      this.handler({
        table: this.table,
        selectCols: this.selectCols,
        filters: this.filters,
        single: true,
      })
    );
  }
}

class MockPostgrestQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly handler: (call: QueryCall) => { data: unknown; error: unknown }
  ) {}

  select(cols: string): MockPostgrestFilterBuilder {
    return new MockPostgrestFilterBuilder(this.table, cols, this.handler);
  }
}

class MockClassSupabaseClient {
  public readonly calls: QueryCall[] = [];

  constructor(private readonly handler: (call: QueryCall) => { data: unknown; error: unknown }) {}

  from(table: string): MockPostgrestQueryBuilder {
    return new MockPostgrestQueryBuilder(table, call => {
      this.calls.push(call);
      return this.handler(call);
    });
  }
}

test('normalizeSafeId and uniqueIds guard unsafe keys, control chars, non-arrays, and sparse arrays', async () => {
  const unsafeIds: unknown[] = [
    null,
    undefined,
    123,
    true,
    {},
    [],
    '',
    '   ',
    'a'.repeat(129),
    'id with space',
    'id\u0000bad',
    'id\nbad',
    '\tid-leading-tab',
    'id\r',
    '0',
    '0000',
    '-._',
    'null',
    'undefined',
    'NaN',
    'Infinity',
    '-Infinity',
    'true',
    'false',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'toLocaleString',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'CONSTRUCTOR',
    'ToString',
  ];

  for (const bad of unsafeIds) {
    assert.equal(normalizeSafeId(bad), null, `Expected null for unsafe id: ${String(bad)}`);
  }

  assert.equal(normalizeSafeId('  seller-123  '), 'seller-123');

  assert.deepEqual(uniqueIds(null as unknown as string[]), []);
  assert.deepEqual(uniqueIds({ 0: 'seller-1', length: 1 } as unknown as string[]), []);

  await withPollutedPrototypes(
    {},
    {
      0: 'polluted-array-id',
      2: 'another-polluted-id',
    },
    () => {
      const sparse: Array<string | null | undefined> = new Array(4);
      sparse[1] = '  seller-b  ';
      sparse[3] = 'seller-a';
      assert.deepEqual(uniqueIds(sparse), ['seller-a', 'seller-b']);

      const throwingArray: Array<string | null> = [];
      Object.defineProperty(throwingArray, 0, {
        configurable: true,
        get() {
          throw new Error('index 0 getter exploded');
        },
      });
      throwingArray[1] = 'seller-c';
      assert.deepEqual(uniqueIds(throwingArray), ['seller-c']);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.deepEqual(uniqueIds(throwingLengthProxy as unknown as string[]), []);
    }
  );
});

test('toValidPrice rejects non-number/non-string, control chars, prefixed bases, non-finite, and out-of-range values', () => {
  const invalidPrices: unknown[] = [
    null,
    undefined,
    true,
    false,
    {},
    [],
    new Date(),
    Symbol('price'),
    10n,
    { valueOf: () => 25_000_000 },
    '',
    '   ',
    '0x100000',
    '-0x1000',
    '+0b101010',
    '0o7777',
    '0b111111',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    'NaN',
    'Infinity',
    '-Infinity',
    '1e400',
    '1'.repeat(33),
    0,
    -1,
    -5_000_000,
    0.4,
    MAX_VALID_VND_PRICE + 1,
  ];

  for (const bad of invalidPrices) {
    assert.equal(toValidPrice(bad), 0, `Expected 0 for invalid price: ${String(bad)}`);
  }

  assert.equal(toValidPrice(19_990_000.6), 19_990_001);
  assert.equal(toValidPrice('\u0000 15000000 \n'), 15_000_000);
  assert.equal(toValidPrice(MAX_VALID_VND_PRICE), MAX_VALID_VND_PRICE);
});

test('mapStoredReview enforces isPlainRecord, ownProp, and denseArrayElements under prototype pollution and throwing getters', async () => {
  class ReviewClass {
    id = 'class-rev';
    product_id = 'p-1';
    rating_star = 5;
    comment = 'ok';
    review_flags = null;
  }

  assert.equal(mapStoredReview(null as unknown as ReviewRow), null);
  assert.equal(mapStoredReview(undefined as unknown as ReviewRow), null);
  assert.equal(mapStoredReview('rev-1' as unknown as ReviewRow), null);
  assert.equal(mapStoredReview(new Date() as unknown as ReviewRow), null);
  assert.equal(mapStoredReview(new Map() as unknown as ReviewRow), null);
  assert.equal(mapStoredReview(new ReviewClass() as unknown as ReviewRow), null);

  await withPollutedPrototypes(
    {
      id: 'polluted-id',
      review_flags: { verdict: 'fake', flag_category: 'seeding_fake', include_in_rating: false },
      verdict: 'fake',
      flag_category: 'seeding_fake',
      include_in_rating: false,
      rating_star: 1,
      comment: 'polluted comment',
    },
    {
      0: { verdict: 'fake', flag_category: 'seeding_fake', include_in_rating: false },
    },
    () => {
      // Missing own id must not inherit Object.prototype.id.
      assert.equal(mapStoredReview({} as ReviewRow), null);

      // Missing own review_flags / rating_star / comment must not inherit Object.prototype.
      const cleanMinimal = mapStoredReview({
        id: 'rev-clean-min',
        product_id: 'p-1',
      } as unknown as ReviewRow);
      assert.ok(cleanMinimal);
      assert.equal(cleanMinimal.result.verdict, 'authentic');
      assert.equal(cleanMinimal.result.flag_category, 'authentic');
      assert.equal(cleanMinimal.result.include_in_rating, true);
      assert.equal(cleanMinimal.raw.rating_star, 5);
      assert.equal(cleanMinimal.raw.comment, '');

      // Empty review_flags object must not inherit polluted verdict/flag_category/include_in_rating.
      const emptyFlags = mapStoredReview({
        id: 'rev-empty-flags',
        product_id: 'p-1',
        rating_star: 4,
        comment: 'Good',
        review_flags: {},
      });
      assert.ok(emptyFlags);
      assert.equal(emptyFlags.result.verdict, 'authentic');
      assert.equal(emptyFlags.result.include_in_rating, true);

      // Sparse review_flags array skips hole (blocked from Array.prototype[0]).
      const sparseFlags: Array<{
        verdict?: string;
        flag_category?: string;
        include_in_rating?: boolean;
      }> = new Array(2);
      sparseFlags[1] = {
        verdict: 'authentic',
        flag_category: 'authentic',
        include_in_rating: true,
      };
      const sparseMapped = mapStoredReview({
        id: 'rev-sparse-flags',
        product_id: 'p-1',
        rating_star: 5,
        comment: 'Solid',
        review_flags: sparseFlags,
      });
      assert.equal(sparseMapped?.result.verdict, 'authentic');
      assert.equal(sparseMapped?.result.include_in_rating, true);

      // Non-plain flag item is skipped before reading plain flag item.
      const mixedFlags = [
        new Date() as unknown as { verdict?: string },
        { verdict: 'suspicious', flag_category: 'low_value_coin_spam' },
      ];
      const mixedMapped = mapStoredReview({
        id: 'rev-mixed-flags',
        product_id: 'p-1',
        rating_star: 3,
        comment: 'Meh',
        review_flags: mixedFlags,
      });
      assert.equal(mixedMapped?.result.verdict, 'suspicious');
      assert.equal(mixedMapped?.result.flag_category, 'low_value_coin_spam');
    }
  );

  // Null-prototype record works.
  const nullProtoRow = Object.create(null) as ReviewRow;
  nullProtoRow.id = 'rev-null-proto';
  nullProtoRow.product_id = 'p-1';
  nullProtoRow.rating_star = 4;
  nullProtoRow.comment = 'Nice\u0000text';
  nullProtoRow.review_flags = Object.assign(Object.create(null), {
    verdict: 'authentic',
    flag_category: 'authentic',
    include_in_rating: true,
  });
  const mappedNullProto = mapStoredReview(nullProtoRow);
  assert.equal(mappedNullProto?.result.review_id, 'rev-null-proto');
  assert.equal(mappedNullProto?.raw.comment, 'Nice text');

  // Throwing getters are survived.
  assert.equal(mapStoredReview(withThrowingGetter({} as ReviewRow, 'id')), null);
  const throwingFieldsRow = { id: 'rev-throw-fields', product_id: 'p-1' } as ReviewRow;
  withThrowingGetter(throwingFieldsRow, 'review_flags');
  withThrowingGetter(throwingFieldsRow, 'rating_star');
  withThrowingGetter(throwingFieldsRow, 'comment');
  const mappedThrow = mapStoredReview(throwingFieldsRow);
  assert.equal(mappedThrow?.result.verdict, 'authentic');
  assert.equal(mappedThrow?.raw.rating_star, 5);
  assert.equal(mappedThrow?.raw.comment, '');
});

test('strongestPriceAnomaly and scoreMerchants enforce plain records, dense arrays, Map safety, and analyzer method resolution', async () => {
  const analyzer = new AiReviewAnalyzer();

  // Non-plain merchant or non-array listings returns null.
  class MerchantClass {
    id = 'm-class';
    platform = 'shopee';
    is_official = false;
    follower_count = 0;
  }
  assert.equal(
    strongestPriceAnomaly(
      new MerchantClass() as unknown as MerchantRow,
      [{ id: 'p1', merchant_id: 'm-class', cluster_id: 'c1', price_current: 5_000_000 }],
      new Map([
        ['c1', [{ id: 'p2', merchant_id: 'm-mall', cluster_id: 'c1', price_current: 20_000_000 }]],
      ]),
      new Map([['m-mall', true]]),
      new Map([['c1', 20_000_000]])
    ),
    null
  );
  assert.equal(
    strongestPriceAnomaly(
      { id: 'm1', platform: 'shopee', is_official: false, follower_count: 0 },
      null as unknown as ProductRow[],
      new Map(),
      new Map(),
      new Map()
    ),
    null
  );

  // Fake Map (Object.create(Map.prototype)) does not crash.
  const fakeMap = Object.create(Map.prototype) as ReadonlyMap<string, number>;
  assert.equal(
    strongestPriceAnomaly(
      { id: 'm1', platform: 'shopee', is_official: false, follower_count: 0 },
      [{ id: 'p1', merchant_id: 'm1', cluster_id: 'c1', price_current: 5_000_000 }],
      fakeMap as unknown as ReadonlyMap<string, readonly ProductRow[]>,
      fakeMap as unknown as ReadonlyMap<string, boolean>,
      fakeMap
    ),
    null
  );

  await withPollutedPrototypes(
    {
      is_official: true,
      price_current: 1_000_000,
      cluster_id: 'c-polluted',
      merchant_id: 'm-polluted',
      product_id: 'p-polluted',
      platform: 'polluted-platform',
      follower_count: 99_999,
      review_risk_score: 99,
      get: () => {
        throw new Error('polluted Object.prototype.get called');
      },
      evaluateMerchantRisk: () => {
        throw new Error('polluted Object.prototype.evaluateMerchantRisk called');
      },
    },
    {
      0: {
        id: 'polluted-item',
        merchant_id: 'm-real',
        cluster_id: 'c-real',
        price_current: 1_000_000,
      },
    },
    () => {
      // Polluted Object.prototype.is_official must not hide an unofficial seller's price anomaly.
      const seller = Object.create(null) as MerchantRow;
      seller.id = 'm-real';
      seller.platform = 'shopee';
      seller.follower_count = 10;

      const sparseListings: ProductRow[] = new Array(2);
      sparseListings[1] = {
        id: 'p-real',
        merchant_id: 'm-real',
        cluster_id: 'c-real',
        price_current: 5_000_000,
      };
      const sparsePeers: ProductRow[] = new Array(2);
      sparsePeers[1] = {
        id: 'p-mall',
        merchant_id: 'm-mall',
        cluster_id: 'c-real',
        price_current: 20_000_000,
      };

      const anomaly = strongestPriceAnomaly(
        seller,
        sparseListings,
        new Map([['c-real', sparsePeers]]),
        new Map([['m-mall', true]]),
        new Map()
      );
      assert.deepEqual(anomaly, { listingPrice: 5_000_000, canonicalMinPrice: 20_000_000 });

      // Empty {} map objects do not call Object.prototype.get.
      const anomalyWithPlainMaps = strongestPriceAnomaly(
        seller,
        sparseListings,
        {} as unknown as ReadonlyMap<string, readonly ProductRow[]>,
        {} as unknown as ReadonlyMap<string, boolean>,
        new Map([['c-real', 20_000_000]])
      );
      assert.deepEqual(anomalyWithPlainMaps, {
        listingPrice: 5_000_000,
        canonicalMinPrice: 20_000_000,
      });

      // scoreMerchants survives sparse arrays, non-plain rows, throwing getters, and polluted Object.prototype.
      const throwingMerchant = { id: 'm-throw' } as MerchantRow;
      withThrowingGetter(throwingMerchant, 'platform');
      withThrowingGetter(throwingMerchant, 'follower_count');

      const sparseMerchants: MerchantRow[] = new Array(4);
      sparseMerchants[1] = seller;
      sparseMerchants[2] = new MerchantClass() as unknown as MerchantRow;
      sparseMerchants[3] = throwingMerchant;

      const sparseProducts: ProductRow[] = new Array(3);
      sparseProducts[1] = {
        id: 'p-real',
        merchant_id: 'm-real',
        cluster_id: 'c-real',
        price_current: 5_000_000,
      };
      sparseProducts[2] = {
        id: 'p-mall',
        merchant_id: 'm-mall',
        cluster_id: 'c-real',
        price_current: 20_000_000,
      };

      const sparseReviews: ReviewRow[] = new Array(3);
      sparseReviews[1] = {
        id: 'r-real',
        product_id: 'p-real',
        rating_star: 5,
        comment: 'Good',
        review_flags: null,
      };
      sparseReviews[2] = withThrowingGetter(
        { id: 'r-throw-prod', rating_star: 5, comment: 'x', review_flags: null } as ReviewRow,
        'product_id'
      );

      const scored = scoreMerchants(
        analyzer,
        sparseMerchants,
        sparseProducts,
        sparseReviews,
        new Map([['c-real', 20_000_000]])
      );
      assert.equal(scored.length, 1);
      assert.equal(scored[0]?.merchantId, 'm-real');
      assert.equal(scored[0]?.previousScore, null);
      assert.equal(scored[0]?.risk.price_anomaly_detected, true);

      // Analyzer without own/class evaluateMerchantRisk must not call Object.prototype.evaluateMerchantRisk.
      assert.throws(
        () =>
          scoreMerchants(
            {} as unknown as AiReviewAnalyzer,
            sparseMerchants,
            sparseProducts,
            sparseReviews,
            new Map([['c-real', 20_000_000]])
          ),
        /evaluateMerchantRisk method is not available/
      );
    }
  );

  // Large merchant catalog > 1000 items (up to 50_000 ceiling) is not truncated.
  const largeProducts: ProductRow[] = [];
  const largeReviews: ReviewRow[] = [];
  for (let i = 0; i < 1500; i += 1) {
    const pid = `lp-${i}`;
    largeProducts.push({
      id: pid,
      merchant_id: 'm-large',
      cluster_id: null,
      price_current: 10_000_000,
    });
    largeReviews.push({
      id: `lr-${i}`,
      product_id: pid,
      rating_star: 5,
      comment: 'Solid product',
      review_flags: { verdict: 'authentic', flag_category: 'authentic', include_in_rating: true },
    });
  }
  const largeScored = scoreMerchants(
    analyzer,
    [
      {
        id: 'm-large',
        platform: 'toString',
        is_official: false,
        follower_count: MAX_MERCHANT_FOLLOWER_COUNT,
      },
    ],
    largeProducts,
    largeReviews,
    new Map()
  );
  assert.equal(largeScored.length, 1);
  assert.equal(largeScored[0]?.risk.total_reviews, 1500);
});

test('loadAndScoreMerchant and scoreSellerReviewRisk work with class-based SupabaseClient and resist prototype pollution', async () => {
  const analyzer = new AiReviewAnalyzer();
  const merchantsData: MerchantRow[] = [
    { id: 'seller-1', platform: 'shopee', is_official: false, follower_count: 100 },
    { id: 'mall-1', platform: 'shopee', is_official: true, follower_count: 10_000 },
  ];
  const productsData: ProductRow[] = [
    { id: 'prod-1', merchant_id: 'seller-1', cluster_id: 'clus-1', price_current: 5_000_000 },
    { id: 'prod-2', merchant_id: 'mall-1', cluster_id: 'clus-1', price_current: 20_000_000 },
  ];
  const reviewsData: ReviewRow[] = [
    {
      id: 'rev-1',
      product_id: 'prod-1',
      rating_star: 5,
      comment: 'Great value',
      review_flags: { verdict: 'authentic', flag_category: 'authentic', include_in_rating: true },
    },
    {
      id: 'rev-2',
      product_id: 'prod-1',
      rating_star: 1,
      comment: 'Broken',
      review_flags: { verdict: 'fake', flag_category: 'seeding_fake', include_in_rating: false },
    },
  ];
  const mastersData = [{ id: 'clus-1', min_price: 20_000_000 }];

  const expected = scoreMerchants(
    analyzer,
    merchantsData,
    productsData,
    reviewsData,
    new Map([['clus-1', 20_000_000]])
  ).find(s => s.merchantId === 'seller-1');
  assert.ok(expected);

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
      maybeSingle: () => {
        throw new Error('polluted Object.prototype.maybeSingle called');
      },
      error: { message: 'polluted Object.prototype.error' },
      data: [{ id: 'polluted-row' }],
      is_official: true,
      merchants: { is_official: false },
    },
    {
      0: {
        id: 'polluted-hole-row',
        merchant_id: 'mall-bad',
        cluster_id: 'clus-1',
        price_current: 100_000,
      },
    },
    async () => {
      const db = new MockClassSupabaseClient(call => {
        if (call.table === 'merchants' && call.single) {
          assert.equal(call.selectCols, MERCHANT_RISK_SELECT);
          const idFilter = call.filters.find(([op, col]) => op === 'eq' && col === 'id')?.[2];
          return {
            data: merchantsData.find(m => m.id === idFilter) ?? null,
            error: null,
          };
        }
        if (call.table === 'products') {
          const gtFilter = call.filters.find(([op]) => op === 'gt')?.[2] as string | undefined;
          const inFilter = call.filters.find(([op]) => op === 'in');
          let matched = productsData;
          if (inFilter) {
            const [, col, vals] = inFilter;
            const set = new Set(vals as string[]);
            matched = matched.filter(p =>
              set.has(String((p as unknown as Record<string, unknown>)[col]))
            );
          }
          if (gtFilter !== undefined) {
            matched = matched.filter(p => p.id > gtFilter);
          }
          if (call.selectCols.includes('merchants(is_official)')) {
            assert.equal(call.selectCols, `${PRODUCT_RISK_SELECT}, merchants(is_official)`);
            const withEmbedded = matched.map(p => ({
              ...p,
              merchants: p.merchant_id === 'mall-1' ? [{ is_official: true }] : null,
            }));
            // Inject sparse hole and non-plain row to verify denseArrayElements + isPlainRecord.
            const sparse = new Array<unknown>(withEmbedded.length + 2);
            sparse[1] = new Date();
            withEmbedded.forEach((row, idx) => {
              sparse[idx + 2] = row;
            });
            return { data: sparse, error: undefined };
          }
          assert.equal(call.selectCols, PRODUCT_RISK_SELECT);
          return { data: matched, error: undefined };
        }
        if (call.table === 'reviews') {
          assert.equal(call.selectCols, REVIEW_RISK_SELECT);
          const gtFilter = call.filters.find(([op]) => op === 'gt')?.[2] as string | undefined;
          const vals = (call.filters.find(([op]) => op === 'in')?.[2] as string[]) ?? [];
          let matched = reviewsData.filter(r => vals.includes(r.product_id));
          if (gtFilter !== undefined) matched = matched.filter(r => r.id > gtFilter);
          return { data: matched, error: undefined };
        }
        if (call.table === 'master_products') {
          const gtFilter = call.filters.find(([op]) => op === 'gt')?.[2] as string | undefined;
          const vals = (call.filters.find(([op]) => op === 'in')?.[2] as string[]) ?? [];
          let matched = mastersData.filter(m => vals.includes(m.id));
          if (gtFilter !== undefined) matched = matched.filter(m => m.id > gtFilter);
          return { data: matched, error: undefined };
        }
        return { data: [], error: null };
      });

      const actual = await loadAndScoreMerchant(
        db as unknown as RateSupabaseClient,
        analyzer,
        '  seller-1  '
      );
      assert.deepEqual(actual, expected);

      const viaWrapper = await scoreSellerReviewRisk(
        db as unknown as RateSupabaseClient,
        analyzer,
        'seller-1'
      );
      assert.deepEqual(viaWrapper, expected);

      // Unsafe IDs short-circuit without hitting Supabase.
      const beforeCalls = db.calls.length;
      for (const unsafeId of [
        '__proto__',
        'constructor',
        'toString',
        'hasOwnProperty',
        'bad\u0000id',
      ]) {
        assert.equal(
          await loadAndScoreMerchant(db as unknown as RateSupabaseClient, analyzer, unsafeId),
          null
        );
        assert.equal(
          await scoreSellerReviewRisk(db as unknown as RateSupabaseClient, analyzer, unsafeId),
          null
        );
      }
      assert.equal(db.calls.length, beforeCalls);

      // Plain {} client must be rejected instead of calling polluted Object.prototype.from.
      await assert.rejects(
        () => loadAndScoreMerchant({} as unknown as RateSupabaseClient, analyzer, 'seller-1'),
        /method "from" is not available/
      );

      // Throwing getter on supabase.from is not invoked.
      const throwingSupabase = withThrowingGetter({} as Record<string, unknown>, 'from');
      await assert.rejects(
        () =>
          loadAndScoreMerchant(
            throwingSupabase as unknown as RateSupabaseClient,
            analyzer,
            'seller-1'
          ),
        /method "from" is not available/
      );
    }
  );
});

test('loadAndScoreMerchant handles DB errors, non-plain merchant rows, and throwing response getters', async () => {
  const analyzer = new AiReviewAnalyzer();

  const errDb = new MockClassSupabaseClient(() => ({
    data: null,
    error: { message: 'connection\u0000reset' },
  }));
  await assert.rejects(
    () => loadAndScoreMerchant(errDb as unknown as RateSupabaseClient, analyzer, 'seller-1'),
    /merchants: connection reset/
  );

  const nonPlainMerchantDb = new MockClassSupabaseClient(() => ({
    data: new Date(),
    error: null,
  }));
  await assert.rejects(
    () =>
      loadAndScoreMerchant(
        nonPlainMerchantDb as unknown as RateSupabaseClient,
        analyzer,
        'seller-1'
      ),
    /merchants: PostgREST returned a malformed response envelope/
  );

  const throwingResDb = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            const res = {};
            withThrowingGetter(res, 'data');
            withThrowingGetter(res, 'error');
            return res;
          },
        }),
      }),
    }),
  };
  await assert.rejects(
    () =>
      loadAndScoreMerchant(throwingResDb as unknown as RateSupabaseClient, analyzer, 'seller-1'),
    /merchants: PostgREST response error getter threw/
  );
});
