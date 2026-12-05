import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { AiReviewAnalyzer } from '../ai-review-analyzer.js';
import {
  REVIEW_RISK_OWNER_MESSAGE,
  loadAndScore,
  mapStoredReview,
  parseReviewRiskBackfillArgs,
  runReviewRiskBackfill,
  scoreMerchants,
  strongestPriceAnomaly,
  type MerchantRow,
  type ProductRow,
  type ReviewRow,
} from '../jobs/backfill-review-risk.js';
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
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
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

  in(col: string, vals: unknown[]): MockClassFilterBuilder {
    return this.next('in', col, vals);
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
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown }
  ) {}

  select(cols: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder(this.table, cols, this.handler);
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

test('re-exports from backfill-review-risk remain intact', () => {
  assert.equal(typeof scoreMerchants, 'function');
  assert.equal(typeof mapStoredReview, 'function');
  assert.equal(typeof strongestPriceAnomaly, 'function');
  assert.equal(typeof REVIEW_RISK_OWNER_MESSAGE, 'string');
});

test('parseReviewRiskBackfillArgs guards non-array, sparse, oversized, non-string, control-char, and throwing-getter argv', async () => {
  await withPollutedPrototypes(
    {
      apply: true,
    },
    {
      0: '--apply',
    },
    () => {
      assert.throws(() => parseReviewRiskBackfillArgs(null as unknown as string[]), /array/);
      assert.throws(() => parseReviewRiskBackfillArgs(undefined as unknown as string[]), /array/);
      assert.throws(
        () => parseReviewRiskBackfillArgs({ 0: '--apply', length: 1 } as unknown as string[]),
        /array/
      );

      const sparse = new Array<string>(2);
      sparse[1] = '--apply';
      assert.throws(() => parseReviewRiskBackfillArgs(sparse), /sparse/);

      const huge = new Array<string>(50_001);
      assert.throws(() => parseReviewRiskBackfillArgs(huge), /bounds/);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(
        () => parseReviewRiskBackfillArgs(throwingLengthProxy as unknown as string[]),
        /length/
      );

      const throwingElem = ['--apply'];
      Object.defineProperty(throwingElem, 0, {
        configurable: true,
        get() {
          throw new Error('arg getter exploded');
        },
      });
      assert.throws(() => parseReviewRiskBackfillArgs(throwingElem), /could not be read/);

      assert.throws(() => parseReviewRiskBackfillArgs([123 as unknown as string]), /string/);
      assert.throws(() => parseReviewRiskBackfillArgs([null as unknown as string]), /string/);
      assert.throws(() => parseReviewRiskBackfillArgs([{} as unknown as string]), /string/);

      assert.throws(() => parseReviewRiskBackfillArgs(['--apply\u0000']), /invalid characters/);
      assert.throws(() => parseReviewRiskBackfillArgs(['--apply\n']), /invalid characters/);
      assert.throws(() => parseReviewRiskBackfillArgs(['x'.repeat(1025)]), /length bounds/);

      assert.throws(() => parseReviewRiskBackfillArgs(['--apply', '--apply']), /repeated/);
      assert.throws(() => parseReviewRiskBackfillArgs(['--unknown']), /Unknown CLI argument/);

      assert.deepEqual(parseReviewRiskBackfillArgs([]), { apply: false });
      assert.deepEqual(parseReviewRiskBackfillArgs(['--apply']), { apply: true });
    }
  );
});

test('loadAndScore and runReviewRiskBackfill guard prototype pollution, throwing getters, sparse/non-plain DB rows, and null-prototype objects', async () => {
  class MerchantClass {
    id = 'm-class';
    platform = 'shopee';
    is_official = false;
    follower_count = 0;
  }

  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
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
      apply: true,
      id: 'polluted-id',
      merchant_id: 'm-null-proto',
      cluster_id: 'c-null-proto',
      product_id: 'p-null-proto',
      price_current: 1_000_000,
      min_price: 99_000_000,
      platform: 'polluted-platform',
      is_official: true,
      follower_count: 1_000_000,
      review_risk_score: 99,
      rating_star: 1,
      comment: 'polluted comment',
      review_flags: { verdict: 'fake', flag_category: 'seeding_fake', include_in_rating: false },
      verdict: 'fake',
      flag_category: 'seeding_fake',
      include_in_rating: false,
      evaluateMerchantRisk: () => {
        throw new Error('polluted Object.prototype.evaluateMerchantRisk called');
      },
    },
    {
      0: {
        id: 'polluted-array-row',
        merchant_id: 'm-null-proto',
        cluster_id: 'c-null-proto',
        price_current: 1_000_000,
      },
    },
    async () => {
      const throwingMaster = { id: 'c-throw', min_price: 20_000_000 };
      withThrowingGetter(throwingMaster, 'min_price');

      const throwingMasterId = { id: 'c-throw-id', min_price: 20_000_000 };
      withThrowingGetter(throwingMasterId, 'id');

      const merchantRows = new Array<unknown>(5);
      merchantRows[1] = new Date();
      merchantRows[2] = new Map();
      merchantRows[3] = new MerchantClass();
      merchantRows[4] = nullProto({
        id: 'm-null-proto',
        platform: 'shopee',
        is_official: false,
        follower_count: 0,
        review_risk_score: 0,
      });

      const productRows = new Array<unknown>(4);
      productRows[1] = new Date();
      productRows[2] = {
        id: '__proto__',
        merchant_id: 'm-null-proto',
        cluster_id: 'c-null-proto',
        price_current: 5_000_000,
      };
      productRows[3] = nullProto({
        id: 'p-null-proto',
        merchant_id: 'm-null-proto',
        cluster_id: 'c-null-proto',
        price_current: 5_000_000,
      });

      const reviewRows = new Array<unknown>(4);
      reviewRows[1] = new Date();
      reviewRows[2] = Object.create({
        id: 'r-inherited',
        product_id: 'p-null-proto',
        rating_star: 5,
        comment: 'Inherited',
        review_flags: null,
      });
      reviewRows[3] = nullProto({
        id: 'r-null-proto',
        product_id: 'p-null-proto',
        rating_star: 5,
        comment: 'Good product',
        review_flags: null,
      });

      const masterRows = new Array<unknown>(7);
      masterRows[1] = new Date();
      masterRows[2] = throwingMasterId;
      masterRows[3] = throwingMaster;
      masterRows[4] = { id: 'constructor', min_price: 50_000_000 };
      masterRows[5] = { id: 'c-bad\u0000', min_price: 50_000_000 };
      masterRows[6] = nullProto({
        id: '  c-null-proto  ',
        min_price: 20_000_000,
      });

      const tables: Record<string, unknown[]> = {
        merchants: merchantRows,
        products: productRows,
        reviews: reviewRows,
        master_products: masterRows,
      };

      const classClient = new MockClassSupabaseClient(op => {
        const hasGt = op.filters.some(([kind]) => kind === 'gt');
        if (hasGt) {
          // Omit own `error` property to verify polluted Object.prototype.error is ignored.
          return { data: [] };
        }
        return { data: tables[op.table] ?? [] };
      });

      const scores = await loadAndScore(classClient as unknown as RateSupabaseClient);
      assert.equal(scores.length, 1);
      assert.equal(scores[0]!.merchantId, 'm-null-proto');
      assert.equal(scores[0]!.risk.price_anomaly_detected, true);
      assert.equal(scores[0]!.risk.risk_score, 60);

      // Plain `{}` options ignores polluted Object.prototype.apply = true.
      const res = await runReviewRiskBackfill(classClient as unknown as RateSupabaseClient, {});
      assert.deepEqual(res, { apply: false, scored: 1, changed: 1, written: 0 });

      // Non-plain options objects ignore inherited apply = true.
      const nonPlainOpts = Object.create({ apply: true }) as { apply?: boolean };
      const nonPlainRes = await runReviewRiskBackfill(
        classClient as unknown as RateSupabaseClient,
        nonPlainOpts
      );
      assert.deepEqual(nonPlainRes, { apply: false, scored: 1, changed: 1, written: 0 });

      // Null-prototype options with apply: false succeeds, apply: true fails closed.
      const nullFalse = await runReviewRiskBackfill(
        classClient as unknown as RateSupabaseClient,
        nullProto({ apply: false })
      );
      assert.equal(nullFalse.apply, false);

      await assert.rejects(
        () =>
          runReviewRiskBackfill(
            classClient as unknown as RateSupabaseClient,
            nullProto({ apply: true })
          ),
        err => err instanceof Error && err.message === REVIEW_RISK_OWNER_MESSAGE
      );

      // Throwing getter on options.apply fails closed.
      const throwingOpts = withThrowingGetter({} as { apply?: boolean }, 'apply');
      await assert.rejects(
        () => runReviewRiskBackfill(classClient as unknown as RateSupabaseClient, throwingOpts),
        /could not read options\.apply/
      );

      // Plain `{}` client or throwing getter on `from` fails closed without reading Object.prototype.from.
      await assert.rejects(
        () => loadAndScore({} as unknown as RateSupabaseClient),
        /method "from" is not available/
      );
      const throwingClient = withThrowingGetter({} as Record<string, unknown>, 'from');
      await assert.rejects(
        () => loadAndScore(throwingClient as unknown as RateSupabaseClient),
        /method "from" is not available/
      );

      // DB error object missing `message`, throwing `error.message`, and throwing `res.error` all fail closed.
      const emptyErrClient = new MockClassSupabaseClient(() => ({ data: null, error: {} }));
      await assert.rejects(
        () => loadAndScore(emptyErrClient as unknown as RateSupabaseClient),
        /merchants: unknown error/
      );

      const throwingErrMsgClient = new MockClassSupabaseClient(() => ({
        data: null,
        error: withThrowingGetter({} as Record<string, unknown>, 'message'),
      }));
      await assert.rejects(
        () => loadAndScore(throwingErrMsgClient as unknown as RateSupabaseClient),
        /merchants: unknown error/
      );

      const throwingResErrClient = new MockClassSupabaseClient(() =>
        withThrowingGetter({ data: [] } as Record<string, unknown>, 'error')
      );
      await assert.rejects(
        () => loadAndScore(throwingResErrClient as unknown as RateSupabaseClient),
        /merchants: unknown error/
      );
    }
  );
});

test('loadAndScore and runReviewRiskBackfill support real @supabase/supabase-js createClient with custom fetch under prototype pollution', async () => {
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
      apply: true,
    },
    {},
    async () => {
      const seenPaths: string[] = [];
      const tables: Record<string, Array<Record<string, unknown>>> = {
        merchants: [
          {
            id: 'm1',
            platform: 'shopee',
            is_official: false,
            follower_count: 0,
            review_risk_score: 0,
          },
        ],
        products: [
          {
            id: 'p1',
            merchant_id: 'm1',
            cluster_id: 'c1',
            price_current: 5_000_000,
          },
        ],
        reviews: [
          {
            id: 'r1',
            product_id: 'p1',
            rating_star: 5,
            comment: 'Good',
            review_flags: {
              verdict: 'authentic',
              flag_category: 'authentic',
              include_in_rating: true,
            },
          },
        ],
        master_products: [{ id: 'c1', min_price: 20_000_000 }],
      };

      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async input => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            const pathTail = parsedUrl.pathname.split('/').pop() ?? '';
            seenPaths.push(pathTail);
            const idParams = parsedUrl.searchParams.getAll('id');
            if (idParams.some(v => v.startsWith('gt.'))) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify(tables[pathTail] ?? []), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      const res = await runReviewRiskBackfill(realClient as unknown as RateSupabaseClient, {});
      assert.deepEqual(res, { apply: false, scored: 1, changed: 1, written: 0 });
      assert.ok(seenPaths.includes('merchants'));
      assert.ok(seenPaths.includes('products'));
      assert.ok(seenPaths.includes('reviews'));
      assert.ok(seenPaths.includes('master_products'));

      const failingClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async () =>
            new Response(JSON.stringify({ message: 'db read failed\u0000' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            }),
        },
      }).schema('rate');

      await assert.rejects(
        () => loadAndScore(failingClient as unknown as RateSupabaseClient),
        /merchants: db read failed/
      );
    }
  );
});

test('catalog arrays process > 50_000 rows without silent truncation and fail closed above 2_000_000 (#2931 regression)', async () => {
  const analyzer = new AiReviewAnalyzer();
  const merchants: MerchantRow[] = [
    {
      id: 'm-tail',
      platform: 'shopee',
      is_official: false,
      follower_count: 0,
      review_risk_score: 0,
    },
  ];
  const products: ProductRow[] = [
    {
      id: 'p-tail',
      merchant_id: 'm-tail',
      cluster_id: 'c-tail',
      price_current: 5_000_000,
    },
  ];

  // Place valid reviews past index 50_000 in sparse catalog arrays.
  const largeReviews = new Array<ReviewRow>(50_005);
  largeReviews[50_002] = {
    id: 'r-tail-1',
    product_id: 'p-tail',
    rating_star: 5,
    comment: 'Fake seeding',
    review_flags: { verdict: 'fake', flag_category: 'seeding_fake', include_in_rating: false },
  };
  largeReviews[50_004] = {
    id: 'r-tail-2',
    product_id: 'p-tail',
    rating_star: 5,
    comment: 'Authentic review',
    review_flags: { verdict: 'authentic', flag_category: 'authentic', include_in_rating: true },
  };

  const directScores = scoreMerchants(
    analyzer,
    merchants,
    products,
    largeReviews,
    new Map([['c-tail', 20_000_000]])
  );
  assert.equal(directScores.length, 1);
  assert.equal(directScores[0]!.risk.total_reviews, 2);
  assert.equal(directScores[0]!.risk.price_anomaly_detected, true);

  // Oversized (> 2_000_000) catalog arrays fail closed in scoreMerchants.
  const oversized = new Array<never>(2_000_001);
  assert.throws(
    () => scoreMerchants(analyzer, oversized, products, [], new Map()),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => scoreMerchants(analyzer, merchants, oversized, [], new Map()),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => scoreMerchants(analyzer, merchants, products, oversized, new Map()),
    /Catalog array exceeds maximum length 2000000/
  );

  // loadAndScore processes > 50_000 paged reviews across keyset pages without truncation.
  const pagedReviews: ReviewRow[] = Array.from({ length: 50_005 }, (_, i) => ({
    id: `r-${String(i + 1).padStart(6, '0')}`,
    product_id: i === 50_004 ? 'p-tail' : 'p-unmatched',
    rating_star: 5,
    comment: 'Good',
    review_flags: { verdict: 'authentic', flag_category: 'authentic', include_in_rating: true },
  }));
  const pagedMasters = [{ id: 'c-tail', min_price: 20_000_000 }];

  const pagedClient = new MockClassSupabaseClient(op => {
    const gtFilter = op.filters.find(([kind]) => kind === 'gt');
    const cursor = gtFilter ? String(gtFilter[2]) : '';
    if (op.table === 'reviews') {
      const remaining = pagedReviews.filter(r => r.id > cursor);
      return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
    }
    if (op.table === 'merchants') {
      return { data: cursor ? [] : merchants, error: null };
    }
    if (op.table === 'products') {
      return { data: cursor ? [] : products, error: null };
    }
    if (op.table === 'master_products') {
      return { data: cursor ? [] : pagedMasters, error: null };
    }
    return { data: [], error: null };
  });

  const pagedResult = await runReviewRiskBackfill(pagedClient as unknown as RateSupabaseClient, {});
  assert.deepEqual(pagedResult, { apply: false, scored: 1, changed: 1, written: 0 });

  // loadAndScore fails closed when paged DB rows exceed 2_000_000 across pages.
  let pageNum = 0;
  const fixedPage = Array.from({ length: 1000 }, (_, i) => ({
    id: `m-page-base-${String(i).padStart(4, '0')}`,
    platform: 'shopee',
    is_official: false,
    follower_count: 0,
  }));
  const overflowPagedClient = new MockClassSupabaseClient(op => {
    if (op.table !== 'merchants') {
      return { data: [], error: null };
    }
    pageNum += 1;
    const prefix = String(pageNum).padStart(5, '0');
    const page = fixedPage.map((row, idx) => ({
      ...row,
      id: `${prefix}-${String(idx).padStart(4, '0')}`,
    }));
    return { data: page, error: null };
  });

  await assert.rejects(
    () => loadAndScore(overflowPagedClient as unknown as RateSupabaseClient),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.equal(pageNum, 2001);
});
