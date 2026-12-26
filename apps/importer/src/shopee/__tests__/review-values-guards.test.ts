import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { getRatingCriteria } from '@repo/shared-data/rules';
import {
  batchValues,
  buildReviewValues,
  canonical,
  changedValues,
  expectedMasterRatings,
  masterRatingMatches,
  parseReviewValuesArgs,
  reviewValueInput,
  runReviewValuesJob,
  storeBatch,
  type MasterRatingRow,
  type ReviewValueWrite,
  type StoredValueRow,
  type ValueListingRow,
  type ValuePointRow,
  type ValueReviewRow,
} from '../jobs/review-values.js';
import type { CategoryRow, PointMasterRow } from '../jobs/product-points.js';
import type { RateSupabaseClient } from '../types.js';

const CAT_PHONES = 'c0000000-0000-4000-8000-000000000001';
const MASTER_PHONE = 'a0000000-0000-4000-8000-000000000001';
const MASTER_ALT = 'a0000000-0000-4000-8000-000000000002';
const REVIEW_1 = 'd0000000-0000-4000-8000-000000000001';
const REVIEW_2 = 'd0000000-0000-4000-8000-000000000002';
const REVIEW_3 = 'd0000000-0000-4000-8000-000000000003';
const ALL_RATED = Object.fromEntries(getRatingCriteria('smartphones').map(c => [c.key, 4]));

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

function makeReview(
  id: string,
  product_id: string | null,
  extra: Partial<ValueReviewRow> = {}
): ValueReviewRow {
  return {
    id,
    product_id,
    origin: 'crawl',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    rating_star: 5,
    rating_exact: null,
    comment: 'Pin dung het mot ngay ruoi, man hinh sang ro ngoai nang, camera chup dem on.',
    verdict: null,
    criteria_ratings: null,
    images: null,
    is_verified_buyer: true,
    upvotes: 0,
    downvotes: 0,
    value_tier: null,
    review_flags: { include_in_rating: true, verdict: 'authentic', flag_category: null },
    ...extra,
  };
}

interface QueryOperation {
  op: 'select' | 'rpc';
  table: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  limitN?: number;
  rpcArgs?: unknown;
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;

  constructor(
    private readonly op: 'select' | 'rpc',
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    filters: Array<[string, string, unknown]> = [],
    private readonly rpcArgs?: unknown
  ) {
    this.filters = [...filters];
  }

  private next(opName: string, col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      [...this.filters, [opName, col, val]],
      this.rpcArgs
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
    const next = new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.filters,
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
        filters: this.filters,
        orderCol: this.orderCol,
        limitN: n,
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
        filters: this.filters,
        orderCol: this.orderCol,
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

test('parseReviewValuesArgs guards non-array, sparse, oversized, non-string, control-char, and throwing-getter argv', async () => {
  await withPollutedPrototypes(
    {
      apply: true,
      masterId: MASTER_PHONE,
    },
    {
      0: '--apply',
    },
    () => {
      assert.throws(() => parseReviewValuesArgs(null as unknown as string[]), /array/);
      assert.throws(() => parseReviewValuesArgs(undefined as unknown as string[]), /array/);
      assert.throws(
        () => parseReviewValuesArgs({ 0: '--apply', length: 1 } as unknown as string[]),
        /array/
      );

      const sparse = new Array<string>(2);
      sparse[1] = '--apply';
      assert.throws(() => parseReviewValuesArgs(sparse), /sparse/);

      const huge = new Array<string>(50_001);
      assert.throws(() => parseReviewValuesArgs(huge), /bounds/);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(
        () => parseReviewValuesArgs(throwingLengthProxy as unknown as string[]),
        /length/
      );

      const throwingElem = ['--apply'];
      Object.defineProperty(throwingElem, 0, {
        configurable: true,
        get() {
          throw new Error('arg getter exploded');
        },
      });
      assert.throws(() => parseReviewValuesArgs(throwingElem), /could not be read/);

      assert.throws(() => parseReviewValuesArgs([123 as unknown as string]), /string/);
      assert.throws(() => parseReviewValuesArgs([null as unknown as string]), /string/);
      assert.throws(() => parseReviewValuesArgs(['--master', 42 as unknown as string]), /string/);

      assert.throws(() => parseReviewValuesArgs(['--apply\u0000']), /invalid characters/);
      assert.throws(
        () => parseReviewValuesArgs(['--master', `${MASTER_PHONE}\n`]),
        /invalid characters/
      );
      assert.throws(
        () => parseReviewValuesArgs([`--master=${MASTER_PHONE}\r`]),
        /invalid characters/
      );
      assert.throws(() => parseReviewValuesArgs(['x'.repeat(1025)]), /length bounds/);

      assert.deepEqual(parseReviewValuesArgs(['--apply', `--master=${MASTER_PHONE}`]), {
        apply: true,
        masterId: MASTER_PHONE,
      });
    }
  );
});

test('reviewValueInput guards prototype pollution, throwing getters, sparse arrays, non-plain objects, and null-prototype inputs', async () => {
  class ReviewClass {
    id = 'r-class';
    product_id = 'l1';
    origin = 'crawl';
    reviewer_type = 'user';
    helpfulness_weight = 2;
    comment = 'Pin rat tot, man hinh dep va muot.';
    is_verified_buyer = true;
    upvotes = 5;
    downvotes = 0;
    images = ['https://cf.shopee.vn/file/class.jpg'];
    review_flags = { include_in_rating: true, verdict: 'authentic', flag_category: null };
  }

  for (const nonPlain of [
    null,
    undefined,
    123,
    'str',
    [],
    new Date(),
    new Map(),
    new ReviewClass(),
  ]) {
    const out = reviewValueInput(nonPlain as unknown as ValueReviewRow, [], 'smartphones');
    assert.equal(out.gated, true);
    assert.equal(out.hasRealPhoto, false);
    assert.equal(out.verifiedPurchase, false);
    assert.equal(out.helpfulVotes, 0);
    assert.equal(out.unhelpfulVotes, 0);
  }

  await withPollutedPrototypes(
    {
      origin: 'crawl',
      reviewer_type: 'user',
      helpfulness_weight: 5,
      comment: 'Polluted comment should never be read',
      verdict: 'Polluted verdict',
      images: ['https://cf.shopee.vn/file/polluted.jpg'],
      is_verified_buyer: true,
      upvotes: 99,
      downvotes: 1,
      review_flags: { include_in_rating: true, verdict: 'authentic', flag_category: null },
      include_in_rating: false,
      flag_category: 'low_value_coin_spam',
      criteria_version: 2,
      criteria_ratings: ALL_RATED,
      kind: 'pro',
      body: 'Polluted line body',
      criterion_key: 'battery',
      method: 'writer',
    },
    {
      0: {
        id: 'polluted-line',
        review_id: REVIEW_1,
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Polluted sparse line',
        method: 'writer',
      },
    },
    () => {
      // Missing own properties ignore Object.prototype pollution.
      const emptyOut = reviewValueInput({} as unknown as ValueReviewRow, [], 'smartphones');
      assert.equal(emptyOut.gated, true);
      assert.equal(emptyOut.hasRealPhoto, false);
      assert.equal(emptyOut.verifiedPurchase, false);
      assert.equal(emptyOut.helpfulVotes, 0);
      assert.equal(emptyOut.unhelpfulVotes, 0);
      assert.equal(emptyOut.criteriaVersion, null);
      assert.equal(emptyOut.criteriaRatings, null);

      // Sparse images array with only a hole must not count as having a photo.
      const sparseImagesOnlyHole = new Array<string>(2);
      const holePhotoOut = reviewValueInput(
        makeReview(REVIEW_1, 'l1', { images: sparseImagesOnlyHole }),
        [],
        'smartphones'
      );
      assert.equal(holePhotoOut.hasRealPhoto, false);

      // Sparse review_flags skips hole and Date item, picks valid plain flag.
      const sparseFlags: Array<{
        include_in_rating: boolean | null;
        verdict: string | null;
        flag_category: string | null;
      }> = new Array(3);
      sparseFlags[1] = new Date() as never;
      sparseFlags[2] = { include_in_rating: true, verdict: 'authentic', flag_category: null };

      // Sparse lines array skips hole, Date, throwing getter, and unsafe criterion_key.
      const throwingLine = {
        id: 'p-throw',
        review_id: REVIEW_1,
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin tot',
        method: 'writer',
      } as ValuePointRow;
      withThrowingGetter(throwingLine, 'body');

      const sparseLines = new Array<ValuePointRow>(5);
      sparseLines[1] = new Date() as unknown as ValuePointRow;
      sparseLines[2] = throwingLine;
      sparseLines[3] = {
        id: 'p-unsafe',
        review_id: REVIEW_1,
        kind: 'pro',
        criterion_key: '__proto__',
        body: 'Pin dung ca ngay dai',
        method: 'writer',
      };
      sparseLines[4] = nullProto<ValuePointRow>({
        id: 'p-null-proto',
        review_id: REVIEW_1,
        kind: 'con',
        criterion_key: 'display',
        body: 'Man hoi toi ngoai nang',
        method: 'writer',
      });

      const nullProtoReview = nullProto<ValueReviewRow>(
        makeReview(REVIEW_1, 'l1', {
          origin: 'community',
          is_verified_buyer: false,
          images: null,
          upvotes: { valueOf: () => 50 } as unknown as number,
          downvotes: '0x10' as unknown as number,
          review_flags: sparseFlags,
          criteria_ratings: nullProto({ ...ALL_RATED }),
        })
      );
      const validOut = reviewValueInput(nullProtoReview, sparseLines, 'smartphones');
      assert.equal(validOut.gated, false);
      assert.equal(validOut.helpfulVotes, 0);
      assert.equal(validOut.unhelpfulVotes, 0);
      assert.equal(validOut.points.length, 2);
      assert.equal(validOut.points[0]!.criterionKey, null);
      assert.equal(validOut.points[1]!.criterionKey, 'display');

      // Throwing getters on review fields do not crash.
      const throwingReview = makeReview(REVIEW_2, 'l1');
      withThrowingGetter(throwingReview, 'comment');
      withThrowingGetter(throwingReview, 'verdict');
      withThrowingGetter(throwingReview, 'images');
      withThrowingGetter(throwingReview, 'review_flags');
      withThrowingGetter(throwingReview, 'criteria_ratings');
      withThrowingGetter(throwingReview, 'upvotes');
      const throwOut = reviewValueInput(throwingReview, [], 'smartphones');
      assert.equal(throwOut.gated, true);
      assert.equal(throwOut.hasRealPhoto, false);
      assert.equal(throwOut.helpfulVotes, 0);
    }
  );
});

test('canonical, changedValues, and batchValues guard throwing getters, non-plain rows, sparse arrays, and prototype pollution', async () => {
  await withPollutedPrototypes(
    {
      review_id: REVIEW_1,
      value_score: 50,
      value_breakdown: { score: 50 },
      id: 'polluted-write',
      score: 99,
      pollutedProp: 'should-not-appear',
    },
    {
      0: 'polluted-array-item',
    },
    () => {
      // canonical handles throwing getters, sparse arrays, non-plain objects, unsafe keys, and null-proto objects.
      const objWithThrow = { a: 1, b: 2 };
      withThrowingGetter(objWithThrow, 'b');
      assert.equal(canonical(objWithThrow), '{"a":1}');

      const sparseArr = new Array<unknown>(3);
      sparseArr[2] = 'ok';
      assert.equal(canonical(sparseArr), '[null,null,"ok"]');

      const throwingArr = [1, 2];
      Object.defineProperty(throwingArr, 0, {
        configurable: true,
        get() {
          throw new Error('idx 0 exploded');
        },
      });
      assert.equal(canonical(throwingArr), '[null,2]');

      assert.equal(canonical(new Date()), '{}');
      assert.equal(canonical(nullProto({ z: 1, a: 2 })), '{"a":2,"z":1}');
      assert.equal(canonical(JSON.parse('{"__proto__":1,"safe":2}')), '{"safe":2}');
      assert.equal(canonical(123n), '"123"');
      assert.equal(canonical(Symbol('x')), 'null');

      // buildReviewValues ignores non-plain input/rows, throwing getters, sparse arrays, and unsafe IDs.
      assert.equal(buildReviewValues(null as never).size, 0);
      assert.equal(buildReviewValues(new Date() as never).size, 0);

      const throwingReview = makeReview(REVIEW_3, 'l1');
      withThrowingGetter(throwingReview, 'id');

      const sparseCategories = new Array<CategoryRow>(2);
      sparseCategories[1] = nullProto({ id: CAT_PHONES, slug: 'smartphones' });
      const sparseMasters: PointMasterRow[] = [
        new Date() as unknown as PointMasterRow,
        { id: '__proto__', category_id: CAT_PHONES },
        nullProto({ id: MASTER_PHONE, category_id: CAT_PHONES }),
      ];
      const sparseListings: ValueListingRow[] = [
        new Map() as unknown as ValueListingRow,
        nullProto({ id: 'l1', cluster_id: MASTER_PHONE, origin: 'crawl' }),
      ];
      const sparseReviews: ValueReviewRow[] = [
        new Date() as unknown as ValueReviewRow,
        throwingReview,
        makeReview('__proto__', 'l1'),
        nullProto(makeReview(REVIEW_1, 'l1')),
      ];
      const built = buildReviewValues({
        reviews: sparseReviews,
        points: [new Date() as unknown as ValuePointRow],
        listings: sparseListings,
        masters: sparseMasters,
        categories: sparseCategories,
      });
      assert.deepEqual([...built.keys()], [REVIEW_1]);

      // changedValues skips non-plain stored rows, throwing getters, coerced scores, and polluted prototypes.
      const throwingStored = {
        review_id: REVIEW_1,
        value_score: built.get(REVIEW_1)!.score,
        value_breakdown: built.get(REVIEW_1)!,
      } as StoredValueRow;
      withThrowingGetter(throwingStored, 'value_breakdown');

      const sparseStored = new Array<StoredValueRow>(4);
      sparseStored[1] = new Date() as unknown as StoredValueRow;
      sparseStored[2] = throwingStored;
      sparseStored[3] = {
        review_id: REVIEW_1,
        value_score: { valueOf: () => built.get(REVIEW_1)!.score } as unknown as number,
        value_breakdown: built.get(REVIEW_1)!,
      };
      const changes = changedValues(built, sparseStored, new Map());
      assert.equal(changes.length, 1);
      assert.equal(changes[0]!.id, REVIEW_1);

      assert.deepEqual(changedValues(null as never, [], new Map()), []);

      // batchValues skips non-plain items, throwing getters, and circular objects.
      const throwingWrite = {
        id: REVIEW_1,
        score: 10,
        breakdown: built.get(REVIEW_1)!,
      } as ReviewValueWrite;
      withThrowingGetter(throwingWrite, 'score');
      const circularWrite: Record<string, unknown> = { id: REVIEW_2, score: 10 };
      circularWrite.breakdown = circularWrite;

      const sparseWrites = new Array<ReviewValueWrite>(5);
      sparseWrites[1] = new Date() as unknown as ReviewValueWrite;
      sparseWrites[2] = throwingWrite;
      sparseWrites[3] = circularWrite as unknown as ReviewValueWrite;
      sparseWrites[4] = changes[0]!;
      const batches = batchValues(sparseWrites);
      assert.equal(batches.length, 1);
      assert.deepEqual(
        batches[0]!.map(r => r.id),
        [REVIEW_1]
      );
    }
  );
});

test('expectedMasterRatings and masterRatingMatches enforce plain records, own props, finite numbers, and throwing-getter safety', async () => {
  await withPollutedPrototypes(
    {
      origin: 'crawl',
      reviewer_type: 'user',
      helpfulness_weight: 2,
      rating_star: 5,
      rating_score: 4.4,
      rating_weight_sum: 1,
      criteria_scores: { battery: { score: 4.4, weight_sum: 1, writers: 3 } },
      score: 4.4,
      weight_sum: 1,
      writers: 3,
      battery: { score: 4.4, weight_sum: 1, writers: 3 },
    },
    {
      0: makeReview('polluted-r', 'l1'),
    },
    () => {
      assert.equal(expectedMasterRatings(null as never).size, 0);
      assert.equal(expectedMasterRatings(new Date() as never).size, 0);

      const throwingCrit = { battery: 5, display: 4 };
      withThrowingGetter(throwingCrit, 'battery');

      const sparseListings = new Array<ValueListingRow>(3);
      sparseListings[1] = new Date() as unknown as ValueListingRow;
      sparseListings[2] = nullProto<ValueListingRow>({
        id: 'l1',
        cluster_id: MASTER_PHONE,
        origin: 'crawl',
      });

      const sparseReviews = new Array<ValueReviewRow>(5);
      sparseReviews[1] = new Date() as unknown as ValueReviewRow;
      sparseReviews[2] = makeReview(REVIEW_1, 'l1', {
        rating_star: 5,
        criteria_ratings: throwingCrit,
      });
      sparseReviews[3] = makeReview(REVIEW_2, 'l1', {
        rating_star: { valueOf: () => 5 } as unknown as number,
        helpfulness_weight: 1,
      });
      sparseReviews[4] = makeReview(REVIEW_3, 'l1', {
        rating_star: 5,
        helpfulness_weight: '0x10' as unknown as number,
      });

      const ratings = expectedMasterRatings({
        reviews: sparseReviews,
        listings: sparseListings,
        values: new Map(),
      });
      // Only REVIEW_1 counts: (12.6 + 5) / 4 = 4.4; battery getter threw so it was skipped.
      const m1Expected = ratings.get(MASTER_PHONE)!;
      assert.deepEqual(m1Expected, {
        rating_score: 4.4,
        rating_weight_sum: 1,
        criteria_scores: {},
      });

      // masterRatingMatches rejects non-plain objects, throwing getters, coerced objects, and whitespace strings.
      assert.equal(
        masterRatingMatches(new Date() as unknown as MasterRatingRow, m1Expected),
        false
      );
      assert.equal(
        masterRatingMatches(
          {
            id: MASTER_PHONE,
            rating_score: { valueOf: () => 4.4 } as unknown as number,
            rating_weight_sum: 1,
            criteria_scores: {},
          },
          m1Expected
        ),
        false
      );
      assert.equal(
        masterRatingMatches(
          {
            id: MASTER_PHONE,
            rating_score: '   ',
            rating_weight_sum: 0,
            criteria_scores: {},
          },
          { rating_score: 0, rating_weight_sum: 0, criteria_scores: {} }
        ),
        false
      );
      const throwingMaster = {
        id: MASTER_PHONE,
        rating_score: 4.4,
        rating_weight_sum: 1,
        criteria_scores: {},
      } as MasterRatingRow;
      withThrowingGetter(throwingMaster, 'criteria_scores');
      assert.equal(masterRatingMatches(throwingMaster, m1Expected), false);

      const expectedWithCrit = {
        rating_score: 4.4,
        rating_weight_sum: 2,
        criteria_scores: { battery: { score: 4.4, weight_sum: 2, writers: 3 } },
      };
      const throwingEntry: Record<string, unknown> = { score: 4.4, weight_sum: 2, writers: 3 };
      withThrowingGetter(throwingEntry, 'writers');
      assert.equal(
        masterRatingMatches(
          {
            id: MASTER_PHONE,
            rating_score: 4.4,
            rating_weight_sum: 2,
            criteria_scores: { battery: throwingEntry },
          },
          expectedWithCrit
        ),
        false
      );
      assert.equal(
        masterRatingMatches(
          nullProto({
            id: MASTER_PHONE,
            rating_score: 4.4,
            rating_weight_sum: 2,
            criteria_scores: nullProto({
              battery: nullProto({ score: 4.4, weight_sum: 2, writers: 3 }),
            }),
          }),
          expectedWithCrit
        ),
        true
      );
    }
  );
});

test('runReviewValuesJob and storeBatch support class-based SupabaseClient mocks and real createClient while blocking prototype pollution', async () => {
  const categories: CategoryRow[] = [{ id: CAT_PHONES, slug: 'smartphones' }];
  const masters = [
    {
      id: MASTER_PHONE,
      category_id: CAT_PHONES,
      item_id: null,
      rating_score: null,
      rating_weight_sum: 0,
      criteria_scores: {},
    },
  ];
  const listings: ValueListingRow[] = [
    { id: 'l1', cluster_id: MASTER_PHONE, origin: 'crawl', item_id: null },
  ];
  const reviews: ValueReviewRow[] = [
    makeReview(REVIEW_1, 'l1', {
      comment: 'Pin dung het mot ngay ruoi, man hinh sang ro ngoai nang, camera chup dem on.',
      images: ['https://cf.shopee.vn/file/a.jpg'],
    }),
  ];
  const points: ValuePointRow[] = [
    {
      id: 'p1',
      review_id: REVIEW_1,
      kind: 'pro',
      criterion_key: 'battery',
      body: 'Pin dung ca ngay',
      method: 'writer',
    },
  ];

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
      in: () => {
        throw new Error('polluted Object.prototype.in called');
      },
      is: () => {
        throw new Error('polluted Object.prototype.is called');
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
      error: { code: '99999', message: 'polluted Object.prototype.error' },
      code: '99999',
      message: 'polluted Object.prototype.message',
      data: [{ id: 'polluted-row' }],
      apply: true,
      masterId: MASTER_ALT,
    },
    {
      0: { id: 'polluted-array-row' },
    },
    async () => {
      const sparseProducts = new Array<Record<string, unknown>>(3);
      sparseProducts[2] = listings[0] as unknown as Record<string, unknown>;

      const tables: Record<string, Array<Record<string, unknown>>> = {
        reviews: reviews as unknown as Array<Record<string, unknown>>,
        review_points: points as unknown as Array<Record<string, unknown>>,
        review_values: [],
        products: sparseProducts,
        master_products: masters as unknown as Array<Record<string, unknown>>,
        categories: categories as unknown as Array<Record<string, unknown>>,
      };

      const selectFromTables = (op: QueryOperation): { data?: unknown; error?: unknown } => {
        const rawTable = tables[op.table] ?? [];
        const rows: Array<Record<string, unknown>> = [];
        for (let i = 0; i < rawTable.length; i += 1) {
          if (!Object.prototype.hasOwnProperty.call(rawTable, i)) continue;
          const row = rawTable[i]!;
          let keep = true;
          for (const [kind, col, val] of op.filters) {
            if (kind === 'in') {
              const allowed = new Set(val as unknown[]);
              if (col in row && !allowed.has(row[col])) keep = false;
            } else if (kind === 'is') {
              if ((row[col] ?? null) !== val) keep = false;
            } else if (kind === 'gt') {
              if (String(row[col] ?? '') <= String(val)) keep = false;
            }
          }
          if (keep) rows.push(row);
        }
        if (op.orderCol) {
          const orderCol = op.orderCol;
          rows.sort((a, b) => (String(a[orderCol] ?? '') < String(b[orderCol] ?? '') ? -1 : 1));
        }
        return {
          data: op.limitN !== undefined ? rows.slice(0, op.limitN) : rows,
          error: null,
        };
      };

      // Class-based client: rpc returns object missing `error` own property (ignores Object.prototype.error) and retries 40P01 once.
      let rpcCalls = 0;
      const classClient = new MockClassSupabaseClient(op => {
        if (op.op === 'rpc') {
          rpcCalls += 1;
          if (rpcCalls === 1) {
            return { data: null, error: { code: '40P01', message: 'deadlock' } };
          }
          return { data: 1 };
        }
        if (op.table === 'products' && op.filters.every(([kind]) => kind !== 'gt')) {
          return { data: sparseProducts, error: null };
        }
        return selectFromTables(op);
      });

      const classRes = await runReviewValuesJob(classClient as unknown as RateSupabaseClient, {
        apply: true,
        wait: async () => {},
      });
      assert.equal(classRes.apply, true);
      assert.equal(classRes.reviews, 1);
      assert.equal(classRes.changed, 1);
      assert.equal(classRes.stored, 1);
      assert.equal(rpcCalls, 2);
      assert.ok(classClient.ops.some(o => o.op === 'rpc' && o.table === 'store_review_values'));

      // Empty options `{}` ignores polluted Object.prototype.apply=true and Object.prototype.masterId.
      const dryClient = new MockClassSupabaseClient(op => {
        if (op.op === 'rpc') throw new Error('rpc called in dry run');
        return selectFromTables(op);
      });
      const dryRes = await runReviewValuesJob(dryClient as unknown as RateSupabaseClient, {});
      assert.equal(dryRes.apply, false);
      assert.equal(dryRes.stored, 0);

      // Plain `{}` client without own/class `from` or `rpc` rejects without calling Object.prototype.
      await assert.rejects(
        () => runReviewValuesJob({} as unknown as RateSupabaseClient, {}),
        /method "from" is not available/
      );
      await assert.rejects(
        () => storeBatch({} as unknown as RateSupabaseClient, []),
        /method "rpc" is not available/
      );

      // storeBatch error object missing `code`/`message` ignores Object.prototype.code/message.
      const emptyErrClient = new MockClassSupabaseClient(() => ({ data: null, error: {} }));
      await assert.rejects(
        () => storeBatch(emptyErrClient as unknown as RateSupabaseClient, []),
        /store_review_values \(no code\): unknown error/
      );

      // storeBatch with throwing getters on error.code, error.message, and res.error fails closed.
      const throwingErrProps = withThrowingGetter(
        withThrowingGetter({} as Record<string, unknown>, 'code'),
        'message'
      );
      const throwingErrClient = new MockClassSupabaseClient(() => ({
        data: null,
        error: throwingErrProps,
      }));
      await assert.rejects(
        () => storeBatch(throwingErrClient as unknown as RateSupabaseClient, []),
        /store_review_values \(no code\): unknown error/
      );

      const throwingResError = withThrowingGetter({ data: 1 } as Record<string, unknown>, 'error');
      const throwingResClient = new MockClassSupabaseClient(() => throwingResError);
      await assert.rejects(
        () => storeBatch(throwingResClient as unknown as RateSupabaseClient, []),
        /store_review_values \(no code\): PostgREST response error getter threw/
      );

      // storeBatch fails closed on non-integer rpc `data` (ignores valueOf and never coerces to 0).
      const coercedDataClient = new MockClassSupabaseClient(() => ({
        data: { valueOf: () => 42 },
        error: null,
      }));
      await assert.rejects(
        () => storeBatch(coercedDataClient as unknown as RateSupabaseClient, []),
        /store_review_values \(no code\): PostgREST RPC returned invalid stored count \(object\)/
      );

      // Real @supabase/supabase-js SupabaseClient + PostgrestClient + PostgrestQueryBuilder + PostgrestFilterBuilder.
      const seenRequests: Array<{ method: string; path: string }> = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            const pathTail = parsedUrl.pathname.split('/').pop() ?? '';
            const method = (init?.method ?? 'GET').toUpperCase();
            seenRequests.push({ method, path: parsedUrl.pathname });

            if (parsedUrl.pathname.endsWith('/rpc/store_review_values')) {
              return new Response(JSON.stringify(1), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            const idParams = [
              ...parsedUrl.searchParams.getAll('id'),
              ...parsedUrl.searchParams.getAll('review_id'),
            ];
            if (idParams.some(v => v.startsWith('gt.'))) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            const data = tables[pathTail] ?? [];
            return new Response(
              JSON.stringify(
                data.filter(r => Boolean(r) && Object.getPrototypeOf(r) === Object.prototype)
              ),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }
            );
          },
        },
      }).schema('rate');

      const realRes = await runReviewValuesJob(realClient as unknown as RateSupabaseClient, {
        apply: true,
      });
      assert.equal(realRes.apply, true);
      assert.equal(realRes.reviews, 1);
      assert.equal(realRes.stored, 1);
      assert.ok(seenRequests.some(r => r.method === 'GET' && r.path.endsWith('/reviews')));
      assert.ok(
        seenRequests.some(r => r.method === 'POST' && r.path.endsWith('/rpc/store_review_values'))
      );

      // Real client handles malformed RPC HTTP error response without crashing.
      const failingRpcClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async () =>
            new Response(JSON.stringify({ code: '22023', message: 'invalid value\u0000' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            }),
        },
      }).schema('rate');
      await assert.rejects(
        () => storeBatch(failingRpcClient as unknown as RateSupabaseClient, []),
        /store_review_values \(22023\): invalid value/
      );
    }
  );
});

test('catalog arrays process > 50_000 rows without silent truncation and fail closed above 2_000_000 (#2931 regression)', async () => {
  const categories: CategoryRow[] = [{ id: CAT_PHONES, slug: 'smartphones' }];
  const masters: PointMasterRow[] = [{ id: MASTER_PHONE, category_id: CAT_PHONES }];
  const listings: ValueListingRow[] = [
    { id: 'l1', cluster_id: MASTER_PHONE, origin: 'crawl', item_id: null },
  ];

  // Put valid rows past index 50_000 in sparse catalog arrays.
  const largeReviews = new Array<ValueReviewRow>(50_005);
  largeReviews[50_002] = makeReview(REVIEW_1, 'l1', {
    comment: 'Pin dung het mot ngay ruoi, man hinh sang ro ngoai nang, camera chup dem on.',
  });
  largeReviews[50_004] = makeReview(REVIEW_2, 'l1', {
    comment: 'May muot, pin dung het ngay, dang tien trong tam gia.',
  });

  const largePoints = new Array<ValuePointRow>(50_005);
  largePoints[50_001] = {
    id: 'p-tail-pro',
    review_id: REVIEW_1,
    kind: 'pro',
    criterion_key: null,
    body: 'Pin dung ca ngay',
    method: 'writer',
  };
  largePoints[50_003] = {
    id: 'p-tail-con',
    review_id: REVIEW_1,
    kind: 'con',
    criterion_key: null,
    body: 'Sac hoi cham mot chut',
    method: 'writer',
  };

  const built = buildReviewValues({
    reviews: largeReviews,
    points: largePoints,
    listings,
    masters,
    categories,
  });
  assert.equal(built.size, 2);
  assert.equal(built.get(REVIEW_1)!.gaps.includes('pros_cons'), false);

  const largeStored = new Array<StoredValueRow>(50_005);
  largeStored[50_003] = {
    review_id: REVIEW_1,
    value_score: built.get(REVIEW_1)!.score,
    value_breakdown: built.get(REVIEW_1)!,
  };
  const changed = changedValues(
    built,
    largeStored,
    new Map([[REVIEW_1, built.get(REVIEW_1)!.tier]])
  );
  assert.deepEqual(
    changed.map(c => c.id),
    [REVIEW_2]
  );

  const largeWrites = new Array<ReviewValueWrite>(50_005);
  largeWrites[50_004] = changed[0]!;
  const batches = batchValues(largeWrites);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]![0]!.id, REVIEW_2);

  const expected = expectedMasterRatings({
    reviews: largeReviews,
    listings,
    values: built,
  });
  assert.ok(expected.has(MASTER_PHONE));
  assert.equal(expected.get(MASTER_PHONE)!.rating_weight_sum, 2.07);

  // Oversized (> 2_000_000) catalog arrays fail closed everywhere.
  const oversized = new Array<never>(2_000_001);
  assert.throws(
    () =>
      buildReviewValues({
        reviews: oversized,
        points: [],
        listings,
        masters,
        categories,
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      buildReviewValues({
        reviews: [],
        points: oversized,
        listings,
        masters,
        categories,
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      buildReviewValues({
        reviews: [],
        points: [],
        listings: oversized,
        masters,
        categories,
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      buildReviewValues({
        reviews: [],
        points: [],
        listings,
        masters: oversized,
        categories,
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () =>
      buildReviewValues({
        reviews: [],
        points: [],
        listings,
        masters,
        categories: oversized,
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => changedValues(built, oversized, new Map()),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(() => batchValues(oversized), /Catalog array exceeds maximum length 2000000/);
  assert.throws(
    () => expectedMasterRatings({ reviews: oversized, listings, values: built }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.throws(
    () => expectedMasterRatings({ reviews: [], listings: oversized, values: built }),
    /Catalog array exceeds maximum length 2000000/
  );

  // runReviewValuesJob also processes > 50_000 concatenated rows across keyset pages via sanitizePlainRows.
  const pagedReviews: ValueReviewRow[] = Array.from({ length: 50_005 }, (_, i) =>
    makeReview(
      `d0000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      i === 50_004 ? 'l1' : 'l-unmatched',
      {
        origin: 'crawl',
      }
    )
  );
  const pagedPoints: ValuePointRow[] = Array.from({ length: 50_005 }, (_, i) => ({
    id: `rp-${String(i + 1).padStart(6, '0')}`,
    review_id:
      i === 50_004
        ? 'd0000000-0000-4000-8000-000000050005'
        : 'd0000000-0000-4000-8000-999999999999',
    kind: 'pro',
    criterion_key: 'battery',
    body: 'Pin dung ca ngay',
    method: 'writer',
  }));
  const largeClient = new MockClassSupabaseClient(op => {
    if (op.op === 'rpc') {
      const payload = op.rpcArgs as { p_values?: unknown[] } | undefined;
      return { data: Array.isArray(payload?.p_values) ? payload.p_values.length : 0, error: null };
    }
    if (op.table === 'reviews') {
      const gtFilter = op.filters.find(([kind]) => kind === 'gt');
      const cursor = gtFilter ? String(gtFilter[2]) : '';
      const remaining = pagedReviews.filter(r => r.id > cursor);
      return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
    }
    if (op.table === 'review_points') {
      const gtFilter = op.filters.find(([kind]) => kind === 'gt');
      const cursor = gtFilter ? String(gtFilter[2]) : '';
      const remaining = pagedPoints.filter(p => p.id! > cursor);
      return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
    }
    if (op.table === 'products') {
      return { data: op.filters.some(([k]) => k === 'gt') ? [] : listings, error: null };
    }
    if (op.table === 'master_products') {
      return {
        data: op.filters.some(([k]) => k === 'gt')
          ? []
          : [
              {
                id: MASTER_PHONE,
                category_id: CAT_PHONES,
                item_id: null,
                rating_score: 4.4,
                rating_weight_sum: 1,
                criteria_scores: {},
              },
            ],
        error: null,
      };
    }
    if (op.table === 'categories') {
      return { data: op.filters.some(([k]) => k === 'gt') ? [] : categories, error: null };
    }
    return { data: [], error: null };
  });

  const jobRes = await runReviewValuesJob(largeClient as unknown as RateSupabaseClient, {
    apply: true,
  });
  assert.equal(jobRes.apply, true);
  assert.equal(jobRes.reviews, 50_005);
  assert.equal(jobRes.changed, 50_005);
  assert.equal(jobRes.stored, 50_005);
  assert.deepEqual(jobRes.staleMasters, []);
});
