import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  buildProductPoints,
  hideAiLinesFrom,
  parseProductPointsArgs,
  reviewPointWeight,
  runProductPointsJob,
  type CategoryRow,
  type PointListingRow,
  type PointMasterRow,
  type PointReviewRow,
  type ReviewPointRow,
} from '../jobs/product-points.js';
import {
  isMasterDueForAiPoints,
  parseProductPointsAiArgs,
  runProductPointsAiJob,
} from '../jobs/product-points-ai.js';
import {
  buildProductPointsAiMessages,
  formatGroundedProductVerdict,
  mergeAndSelectAiProductPoints,
  parseProductPointsAiResponse,
  resolveGroundedClusterLabel,
} from '../product-points-ai-prompt.js';
import type { PointCluster, PointLine } from '@repo/shared-data/rules';
import type { RateSupabaseClient } from '../types.js';

const NOW = new Date('2026-11-01T00:00:00Z');
const CAT_PHONES = 'c0000000-0000-4000-8000-000000000001';
const MASTER_PHONE = 'a0000000-0000-4000-8000-000000000001';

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

function makeReview(
  id: string,
  product_id: string,
  extra: Partial<PointReviewRow> = {}
): PointReviewRow {
  return {
    id,
    product_id,
    origin: 'crawl',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    created_at: '2026-11-01T00:00:00Z',
    platform_created_at: null,
    review_flags: { include_in_rating: true, verdict: 'authentic' },
    ...extra,
  };
}

interface QueryOperation {
  op: 'select' | 'insert' | 'delete';
  table: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  limitN?: number;
  payload?: unknown;
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;

  constructor(
    private readonly op: 'select' | 'insert' | 'delete',
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    filters: Array<[string, string, unknown]> = [],
    private readonly payload?: unknown
  ) {
    this.filters = [...filters];
  }

  private next(opName: string, col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      [...this.filters, [opName, col, val]],
      this.payload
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
      this.filters,
      this.payload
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
        payload: this.payload,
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

  select(): MockClassFilterBuilder {
    return new MockClassFilterBuilder('select', this.table, this.handler);
  }

  insert(rows: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder('insert', this.table, this.handler, [], rows);
  }

  delete(): MockClassFilterBuilder {
    return new MockClassFilterBuilder('delete', this.table, this.handler);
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

test('hideAiLinesFrom guards non-array/sparse argv, non-plain env, throwing getters, and prototype pollution', async () => {
  await withPollutedPrototypes(
    {
      PRODUCT_POINTS_HIDE_AI: 'true',
    },
    {
      0: '--hide-ai=true',
      2: '--hide-ai=false',
    },
    () => {
      // Missing own env property ignores Object.prototype.PRODUCT_POINTS_HIDE_AI.
      assert.equal(hideAiLinesFrom([], {}), false);

      // Non-plain env objects are ignored rather than reading inherited properties.
      assert.equal(hideAiLinesFrom([], null as unknown as Record<string, string>), false);
      assert.equal(hideAiLinesFrom([], undefined as unknown as Record<string, string>), false);
      assert.equal(hideAiLinesFrom([], new Date() as unknown as Record<string, string>), false);
      assert.equal(hideAiLinesFrom([], new Map() as unknown as Record<string, string>), false);
      class CustomEnv {
        PRODUCT_POINTS_HIDE_AI = 'true';
      }
      assert.equal(
        hideAiLinesFrom([], new CustomEnv() as unknown as Record<string, string>),
        false
      );

      // Non-array argv is ignored without throwing.
      assert.equal(hideAiLinesFrom(null as unknown as string[], {}), false);
      assert.equal(
        hideAiLinesFrom({ 0: '--hide-ai', length: 1 } as unknown as string[], {}),
        false
      );

      // Sparse argv skips holes and never reads Array.prototype[0] / Array.prototype[2].
      const sparseArgv = new Array<string>(3);
      sparseArgv[1] = '--apply';
      assert.equal(hideAiLinesFrom(sparseArgv, {}), false);

      const sparseEnable = new Array<string>(3);
      sparseEnable[1] = '--hide-ai';
      assert.equal(hideAiLinesFrom(sparseEnable, {}), true);

      // Non-string entries in argv do not crash and valid flags still apply.
      assert.equal(hideAiLinesFrom([null, 123, {}, '--hide-ai'] as unknown as string[], {}), true);

      // Throwing getter on env and throwing index getter on argv are safely handled.
      const throwingEnv = withThrowingGetter(
        {} as Record<string, string | undefined>,
        'PRODUCT_POINTS_HIDE_AI'
      );
      assert.equal(hideAiLinesFrom([], throwingEnv), false);

      const throwingArgv: string[] = [];
      Object.defineProperty(throwingArgv, 0, {
        configurable: true,
        get() {
          throw new Error('argv[0] exploded');
        },
      });
      throwingArgv[1] = '--hide-ai';
      assert.equal(hideAiLinesFrom(throwingArgv, {}), true);
    }
  );

  // Control characters and non-string env values fail closed.
  assert.throws(
    () => hideAiLinesFrom([], { PRODUCT_POINTS_HIDE_AI: 'true\u0000' }),
    /true or false/
  );
  assert.throws(
    () => hideAiLinesFrom([], { PRODUCT_POINTS_HIDE_AI: 123 as unknown as string }),
    /true or false/
  );
  assert.throws(() => hideAiLinesFrom(['--hide-ai=true\n'], {}), /true or false/);
  // Real process.env remains compatible.
  assert.equal(typeof hideAiLinesFrom([], process.env), 'boolean');
});

test('parseProductPointsArgs guards non-array/sparse argv, non-strings, control chars, and invalid bounds', async () => {
  await withPollutedPrototypes(
    {
      PRODUCT_POINTS_HIDE_AI: 'true',
    },
    {
      0: '--apply',
    },
    () => {
      // Non-array inputs fail closed.
      assert.throws(() => parseProductPointsArgs(null as unknown as string[], {}), /array/);
      assert.throws(() => parseProductPointsArgs(undefined as unknown as string[], {}), /array/);
      assert.throws(
        () => parseProductPointsArgs({ 0: '--apply', length: 1 } as unknown as string[], {}),
        /array/
      );

      // Sparse arrays fail closed and never read Array.prototype[0].
      const sparse = new Array<string>(2);
      sparse[1] = '--hide-ai';
      assert.throws(() => parseProductPointsArgs(sparse, {}), /sparse/);

      // Invalid length bounds (huge array length or throwing length getter).
      const huge = new Array<string>(50_001);
      assert.throws(() => parseProductPointsArgs(huge, {}), /bounds/);

      const throwingLengthProxy = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length exploded');
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.throws(
        () => parseProductPointsArgs(throwingLengthProxy as unknown as string[], {}),
        /length/
      );

      // Throwing index getter fails closed cleanly.
      const throwingElem = ['--apply'];
      Object.defineProperty(throwingElem, 0, {
        configurable: true,
        get() {
          throw new Error('arg getter exploded');
        },
      });
      assert.throws(() => parseProductPointsArgs(throwingElem, {}), /could not be read/);

      // Non-string arguments fail closed.
      assert.throws(() => parseProductPointsArgs([123 as unknown as string], {}), /string/);
      assert.throws(() => parseProductPointsArgs([null as unknown as string], {}), /string/);
      assert.throws(
        () => parseProductPointsArgs(['--master', 42 as unknown as string], {}),
        /string/
      );

      // Control characters and oversized arguments fail closed.
      assert.throws(() => parseProductPointsArgs(['--apply\u0000'], {}), /invalid characters/);
      assert.throws(
        () => parseProductPointsArgs(['--master', `${MASTER_PHONE}\n`], {}),
        /invalid characters/
      );
      assert.throws(
        () => parseProductPointsArgs([`--master=${MASTER_PHONE}\r`], {}),
        /invalid characters/
      );
      assert.throws(() => parseProductPointsArgs(['--hide-ai=true\t'], {}), /invalid characters/);
      assert.throws(() => parseProductPointsArgs(['x'.repeat(1025)], {}), /length bounds/);

      // Polluted Object.prototype.PRODUCT_POINTS_HIDE_AI does not affect clean `{}` env.
      assert.deepEqual(parseProductPointsArgs(['--apply'], {}), {
        apply: true,
        masterId: null,
        hideAiLines: false,
      });
    }
  );
});

test('reviewPointWeight enforces isPlainRecord, ownProp, denseArrayElements, and finite weight bounds', async () => {
  class ReviewClass {
    id = 'r-class';
    product_id = 'l-1';
    origin = 'crawl';
    reviewer_type = 'expert';
    helpfulness_weight = 3;
    created_at = null;
    platform_created_at = null;
    review_flags = { include_in_rating: true, verdict: 'authentic' };
  }

  // Non-plain objects return 0.
  for (const nonPlain of [
    null,
    undefined,
    123,
    'review',
    true,
    [],
    new Date(),
    new Map(),
    new ReviewClass(),
  ]) {
    assert.equal(reviewPointWeight(nonPlain as unknown as PointReviewRow), 0);
  }

  // NaN / Infinity / coerced object / base-prefixed weights fail safely to 0 (or 1 for unexcluded expert).
  for (const badWeight of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    'NaN',
    'Infinity',
    '-Infinity',
    -3,
    '0x10',
    '0b101',
    '0o77',
    true,
    [5],
    { valueOf: () => 5 },
    '9'.repeat(40),
  ]) {
    assert.equal(
      reviewPointWeight(makeReview('r-bad-w', 'l-1', { helpfulness_weight: badWeight as never })),
      0
    );
  }

  await withPollutedPrototypes(
    {
      helpfulness_weight: 10,
      reviewer_type: 'expert',
      review_flags: { include_in_rating: true, verdict: 'authentic' },
      include_in_rating: false,
      verdict: 'suspicious',
    },
    {
      0: { include_in_rating: false, verdict: 'suspicious' },
    },
    () => {
      // Missing own fields must not inherit Object.prototype.review_flags or helpfulness_weight.
      assert.equal(reviewPointWeight({} as unknown as PointReviewRow), 0);

      // Empty flag object ignores polluted Object.prototype.include_in_rating=false.
      assert.equal(
        reviewPointWeight(
          makeReview('r-empty-flag', 'l-1', {
            helpfulness_weight: 2,
            review_flags: {} as PointReviewRow['review_flags'],
          })
        ),
        2
      );

      // Expert with empty flag object is not excluded by polluted Object.prototype.include_in_rating / verdict.
      assert.equal(
        reviewPointWeight(
          makeReview('r-expert-empty-flag', 'l-1', {
            reviewer_type: 'expert',
            helpfulness_weight: 0,
            review_flags: {} as PointReviewRow['review_flags'],
          })
        ),
        1
      );

      // Sparse review_flags array skips hole (blocked from Array.prototype[0]) and non-plain Date item.
      const sparseFlags: Array<{ include_in_rating: boolean | null; verdict: string | null }> =
        new Array(3);
      sparseFlags[1] = new Date() as unknown as {
        include_in_rating: boolean | null;
        verdict: string | null;
      };
      sparseFlags[2] = { include_in_rating: true, verdict: 'authentic' };
      assert.equal(
        reviewPointWeight(
          makeReview('r-sparse-flag', 'l-1', {
            helpfulness_weight: 2.5,
            review_flags: sparseFlags,
          })
        ),
        2.5
      );

      // Throwing getters on review fields do not crash.
      const throwingReview = makeReview('r-throw', 'l-1');
      withThrowingGetter(throwingReview, 'review_flags');
      withThrowingGetter(throwingReview, 'helpfulness_weight');
      withThrowingGetter(throwingReview, 'reviewer_type');
      assert.equal(reviewPointWeight(throwingReview), 0);
    }
  );
});

test('buildProductPoints guards sparse/non-arrays, non-plain rows, throwing getters, unsafe keys, and prototype pollution', async () => {
  // Non-plain input returns empty Map; invalid Date throws.
  assert.equal(buildProductPoints(null as never, NOW).size, 0);
  assert.equal(buildProductPoints(new Date() as never, NOW).size, 0);
  assert.throws(
    () =>
      buildProductPoints(
        { points: [], reviews: [], listings: [], masters: [], categories: [] },
        new Date('invalid')
      ),
    /valid Date/
  );

  await withPollutedPrototypes(
    {
      origin: 'crawl',
      method: 'writer',
      reviewer_type: 'expert',
      hideAiLines: true,
      criterion_key: 'battery',
      criteria_version: 5,
      platform_created_at: '2026-11-01T00:00:00Z',
    },
    {
      0: {
        id: 'polluted-point',
        review_id: 'r1',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'Pin trâu dùng cả ngày',
        method: 'writer',
      },
    },
    () => {
      // Sparse arrays with Array.prototype[0] pollution + non-plain rows + throwing getters + unsafe keys.
      const sparseCategories = new Array<CategoryRow>(2);
      sparseCategories[1] = { id: CAT_PHONES, slug: 'smartphones' };

      const sparseMasters: PointMasterRow[] = [
        new Date() as unknown as PointMasterRow,
        { id: '__proto__', category_id: CAT_PHONES },
        { id: 'constructor', category_id: CAT_PHONES },
        { id: MASTER_PHONE, category_id: CAT_PHONES },
      ];

      const sparseListings: PointListingRow[] = [
        new Map() as unknown as PointListingRow,
        { id: 'l-unsafe', cluster_id: 'constructor', origin: 'crawl' },
        { id: 'l-phone', cluster_id: MASTER_PHONE, origin: 'crawl' },
      ];

      const throwingReview = makeReview('r-throw', 'l-phone');
      withThrowingGetter(throwingReview, 'id');

      const missingOriginReview = {
        id: 'r-no-origin',
        product_id: 'l-phone',
        reviewer_type: 'user',
        helpfulness_weight: 2,
        created_at: '2026-11-01T00:00:00Z',
        platform_created_at: null,
        review_flags: { include_in_rating: true, verdict: 'authentic' },
      } as unknown as PointReviewRow;

      const sparseReviews: PointReviewRow[] = [
        throwingReview,
        missingOriginReview,
        makeReview('__proto__', 'l-phone'),
        makeReview('r1', 'l-phone', { helpfulness_weight: 1 }),
        makeReview('r2', 'l-phone', { helpfulness_weight: 0.8 }),
      ];

      const throwingPoint = {
        id: 'p-throw',
        review_id: 'r1',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'Pin trâu',
      } as ReviewPointRow;
      withThrowingGetter(throwingPoint, 'body');

      const sparsePoints = new Array<ReviewPointRow>(7);
      sparsePoints[1] = throwingPoint;
      sparsePoints[2] = new Date() as unknown as ReviewPointRow;
      sparsePoints[3] = {
        id: 'p-unsafe-crit',
        review_id: 'r1',
        criterion_key: '__proto__',
        kind: 'pro',
        body: 'Pin trâu dùng cả ngày',
      };
      sparsePoints[4] = {
        id: 'p-unsafe-id',
        review_id: 'r1',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'Pin trâu dùng cả ngày',
      };
      // Overwrite id with unsafe key to ensure skipped.
      sparsePoints[4].id = 'constructor';
      sparsePoints[5] = {
        id: 'p1',
        review_id: 'r1',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'Pin trâu, dùng cả ngày',
      };
      sparsePoints[6] = {
        id: 'p2',
        review_id: 'r2',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'pin rất trâu dùng cả ngày',
      };

      // Passing empty options `{}` must ignore polluted Object.prototype.hideAiLines=true.
      const built = buildProductPoints(
        {
          points: sparsePoints,
          reviews: sparseReviews,
          listings: sparseListings,
          masters: sparseMasters,
          categories: sparseCategories,
        },
        NOW,
        {}
      );

      assert.equal(built.size, 1);
      assert.equal(built.has('__proto__'), false);
      assert.equal(built.has('constructor'), false);
      const phoneRows = built.get(MASTER_PHONE)!;
      assert.equal(phoneRows.length, 1);
      assert.equal(phoneRows[0]!.criterion_key, 'battery');
      assert.equal(phoneRows[0]!.support, 1.8);
      assert.equal(phoneRows[0]!.reviewer_count, 2);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
    }
  );
});

test('runProductPointsJob supports class-based SupabaseClient mocks and real createClient while blocking Object.prototype pollution', async () => {
  const categories: CategoryRow[] = [{ id: CAT_PHONES, slug: 'smartphones' }];
  const masters: PointMasterRow[] = [{ id: MASTER_PHONE, category_id: CAT_PHONES }];
  const listings: PointListingRow[] = [
    { id: 'l-phone', cluster_id: MASTER_PHONE, origin: 'crawl' },
  ];
  const reviews: PointReviewRow[] = [
    makeReview('r1', 'l-phone', { helpfulness_weight: 1 }),
    makeReview('r2', 'l-phone', { helpfulness_weight: 0.8 }),
  ];
  const points: ReviewPointRow[] = [
    {
      id: 'p1',
      review_id: 'r1',
      criterion_key: 'battery',
      kind: 'pro',
      body: 'Pin trâu, dùng cả ngày',
      method: 'writer',
    },
    {
      id: 'p2',
      review_id: 'r2',
      criterion_key: 'battery',
      kind: 'pro',
      body: 'pin rất trâu dùng cả ngày',
      method: 'writer',
    },
  ];
  const existingCodeRows = [{ id: 'old-code-1', master_id: MASTER_PHONE, method: 'code' }];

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
      insert: () => {
        throw new Error('polluted Object.prototype.insert called');
      },
      delete: () => {
        throw new Error('polluted Object.prototype.delete called');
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
      apply: true,
      hideAiLines: true,
      masterId: MASTER_PHONE,
    },
    {
      0: { id: 'polluted-array-row' },
    },
    async () => {
      const sparseProducts = new Array<Record<string, unknown>>(3);
      sparseProducts[0] = new Date() as unknown as Record<string, unknown>;
      sparseProducts[2] = listings[0] as unknown as Record<string, unknown>;

      const tables: Record<string, Array<Record<string, unknown>>> = {
        review_points: points as unknown as Array<Record<string, unknown>>,
        reviews: reviews as unknown as Array<Record<string, unknown>>,
        products: sparseProducts,
        master_products: masters as unknown as Array<Record<string, unknown>>,
        categories: categories as unknown as Array<Record<string, unknown>>,
        product_points: existingCodeRows,
      };

      const selectFromTables = (op: QueryOperation): { data?: unknown; error?: unknown } => {
        if (op.op !== 'select') return { data: null, error: null };
        const rawTable = tables[op.table] ?? [];
        const rows: Array<Record<string, unknown>> = [];
        for (let i = 0; i < rawTable.length; i += 1) {
          if (!Object.prototype.hasOwnProperty.call(rawTable, i)) continue;
          const row = rawTable[i]!;
          let keep = true;
          for (const [kind, col, val] of op.filters) {
            if (kind === 'eq') {
              if (col in row && row[col] !== val) keep = false;
            } else if (kind === 'in') {
              const allowed = new Set(val as unknown[]);
              if (col in row && !allowed.has(row[col])) keep = false;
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

      const classClient = new MockClassSupabaseClient(op => {
        if (op.op === 'insert' || op.op === 'delete') {
          // Return object missing `error` own property to verify Object.prototype.error is ignored.
          return { data: null };
        }
        if (op.table === 'products' && op.filters.every(([kind]) => kind !== 'gt')) {
          // Return a sparse array with a non-plain Date item before the real row.
          return { data: sparseProducts, error: null };
        }
        return selectFromTables(op);
      });

      const res = await runProductPointsJob(classClient as unknown as RateSupabaseClient, {
        apply: true,
        now: NOW,
      });
      assert.deepEqual(res, { apply: true, masters: 1, points: 1, inserted: 1, deleted: 1 });
      assert.ok(classClient.ops.some(o => o.op === 'insert' && o.table === 'product_points'));
      assert.ok(classClient.ops.some(o => o.op === 'delete' && o.table === 'product_points'));

      // Empty options `{}` ignores polluted Object.prototype.apply=true and Object.prototype.hideAiLines=true.
      const dryClassClient = new MockClassSupabaseClient(op => {
        if (op.op === 'insert' || op.op === 'delete') {
          throw new Error('write called during dry run');
        }
        return { data: [], error: null };
      });
      const dryRes = await runProductPointsJob(dryClassClient as unknown as RateSupabaseClient, {});
      assert.deepEqual(dryRes, { apply: false, masters: 0, points: 0, inserted: 0, deleted: 0 });

      // Plain `{}` client without own/class `from` rejects without calling Object.prototype.from.
      await assert.rejects(
        () => runProductPointsJob({} as unknown as RateSupabaseClient, {}),
        /method "from" is not available/
      );

      // Throwing getter on `insert` response error.message falls back to `unknown error`.
      const throwingErrClient = new MockClassSupabaseClient(op => {
        if (op.op === 'insert') {
          const err = withThrowingGetter({} as Record<string, unknown>, 'message');
          return { data: null, error: err };
        }
        return selectFromTables(op);
      });
      await assert.rejects(
        () =>
          runProductPointsJob(throwingErrClient as unknown as RateSupabaseClient, {
            apply: true,
            now: NOW,
          }),
        /product_points insert for .*: unknown error/
      );

      // Error object missing `message` does not read Object.prototype.message.
      const missingMsgErrClient = new MockClassSupabaseClient(op => {
        if (op.op === 'delete') {
          return { data: null, error: {} };
        }
        return selectFromTables(op);
      });
      await assert.rejects(
        () =>
          runProductPointsJob(missingMsgErrClient as unknown as RateSupabaseClient, {
            apply: true,
            now: NOW,
          }),
        /product_points delete for .*: unknown error/
      );

      // Real @supabase/supabase-js SupabaseClient + PostgrestClient + PostgrestQueryBuilder + PostgrestFilterBuilder.
      const seenMethods: Array<{ method: string; path: string }> = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsedUrl = new URL(reqUrl);
            const tableName = parsedUrl.pathname.split('/').pop() ?? '';
            const method = (init?.method ?? 'GET').toUpperCase();
            seenMethods.push({ method, path: tableName });

            if (method === 'POST') {
              return new Response(null, { status: 201 });
            }
            if (method === 'DELETE') {
              return new Response(null, { status: 204 });
            }
            const idParams = parsedUrl.searchParams.getAll('id');
            if (idParams.some(v => v.startsWith('gt.'))) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            const data = tables[tableName] ?? [];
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

      const realRes = await runProductPointsJob(realClient as unknown as RateSupabaseClient, {
        apply: true,
        now: NOW,
      });
      assert.deepEqual(realRes, { apply: true, masters: 1, points: 1, inserted: 1, deleted: 1 });
      assert.ok(seenMethods.some(m => m.method === 'POST' && m.path === 'product_points'));
      assert.ok(seenMethods.some(m => m.method === 'DELETE' && m.path === 'product_points'));
    }
  );
});

test('buildProductPoints and runProductPointsJob handle > 50_000 catalog items without truncation and fail closed above MAX_CATALOG_ARRAY_ITEMS', async () => {
  const categories: CategoryRow[] = [{ id: CAT_PHONES, slug: 'smartphones' }];
  const masters: PointMasterRow[] = [{ id: MASTER_PHONE, category_id: CAT_PHONES }];
  const listings: PointListingRow[] = [
    { id: 'l-phone', cluster_id: MASTER_PHONE, origin: 'crawl' },
  ];
  const reviews: PointReviewRow[] = [
    makeReview('r1', 'l-phone', { helpfulness_weight: 1 }),
    makeReview('r2', 'l-phone', { helpfulness_weight: 0.8 }),
  ];

  // Put valid point rows past index 50_000 so silent 50_000 truncation would drop them.
  const largePoints = new Array<ReviewPointRow>(50_005);
  largePoints[50_001] = {
    id: 'p-tail-1',
    review_id: 'r1',
    criterion_key: 'battery',
    kind: 'pro',
    body: 'Pin trâu, dùng cả ngày',
    method: 'writer',
  };
  largePoints[50_002] = {
    id: 'p-tail-2',
    review_id: 'r2',
    criterion_key: 'battery',
    kind: 'pro',
    body: 'pin rất trâu dùng cả ngày',
    method: 'writer',
  };

  const built = buildProductPoints(
    {
      points: largePoints,
      reviews,
      listings,
      masters,
      categories,
    },
    NOW
  );
  const phonePoints = built.get(MASTER_PHONE) ?? [];
  assert.equal(phonePoints.length, 1);
  assert.equal(phonePoints[0]!.criterion_key, 'battery');
  assert.equal(phonePoints[0]!.support, 1.8);

  // Oversized catalog array (> 2_000_000) fails closed instead of silently truncating.
  const oversizedPoints = new Array<ReviewPointRow>(2_000_001);
  assert.throws(
    () =>
      buildProductPoints(
        {
          points: oversizedPoints,
          reviews,
          listings,
          masters,
          categories,
        },
        NOW
      ),
    /Catalog array exceeds maximum length 2000000/
  );

  // runProductPointsJob also processes > 50_000 concatenated rows across keyset pages via sanitizePlainRows.
  const pagedReviewPoints: ReviewPointRow[] = Array.from({ length: 50_005 }, (_, i) => ({
    id: `rp-${String(i + 1).padStart(6, '0')}`,
    review_id: i === 50_004 ? 'r2' : i === 50_003 ? 'r1' : 'r-unmatched',
    criterion_key: 'battery',
    kind: 'pro',
    body: 'Pin trâu, dùng cả ngày',
    method: 'writer',
  }));
  const largeClient = new MockClassSupabaseClient(op => {
    if (op.op === 'insert' || op.op === 'delete') {
      return { data: null, error: null };
    }
    if (op.table === 'review_points') {
      const gtFilter = op.filters.find(([kind]) => kind === 'gt');
      const cursor = gtFilter ? String(gtFilter[2]) : '';
      const remaining = pagedReviewPoints.filter(row => row.id > cursor);
      return { data: remaining.slice(0, op.limitN ?? 1000), error: null };
    }
    if (op.table === 'reviews') {
      return { data: op.filters.some(([k]) => k === 'gt') ? [] : reviews, error: null };
    }
    if (op.table === 'products') {
      return { data: op.filters.some(([k]) => k === 'gt') ? [] : listings, error: null };
    }
    if (op.table === 'master_products') {
      return { data: op.filters.some(([k]) => k === 'gt') ? [] : masters, error: null };
    }
    if (op.table === 'categories') {
      return { data: op.filters.some(([k]) => k === 'gt') ? [] : categories, error: null };
    }
    return { data: [], error: null };
  });

  const jobRes = await runProductPointsJob(largeClient as unknown as RateSupabaseClient, {
    apply: true,
    now: NOW,
  });
  assert.deepEqual(jobRes, { apply: true, masters: 1, points: 1, inserted: 1, deleted: 0 });
});

function makeHoleWatchedSparseArray<T>(
  length: number,
  populated: ReadonlyArray<[number, T]>
): {
  proxy: T[];
  holeAccesses: string[];
} {
  const backing = new Array<T>(length);
  const populatedKeys = new Set<string>();
  for (const [idx, val] of populated) {
    backing[idx] = val;
    populatedKeys.add(String(idx));
  }
  const holeAccesses: string[] = [];
  const isHoleIndex = (prop: PropertyKey): boolean => {
    if (typeof prop !== 'string') return false;
    const n = Number(prop);
    return (
      Number.isInteger(n) && n >= 0 && n < length && String(n) === prop && !populatedKeys.has(prop)
    );
  };
  const proxy = new Proxy(backing, {
    get(target, prop, receiver) {
      if (isHoleIndex(prop)) holeAccesses.push(`get:${String(prop)}`);
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (isHoleIndex(prop)) holeAccesses.push(`has:${String(prop)}`);
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (isHoleIndex(prop)) holeAccesses.push(`desc:${String(prop)}`);
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  return { proxy, holeAccesses };
}

test('Issue #3247: sparse-array hole-watch proxies verify zero hole accesses across all 3 modules', () => {
  // 1. product-points.ts: hideAiLinesFrom on 1e7 sparse array
  const sparseArgv = makeHoleWatchedSparseArray<string>(10_000_000, [[9_999_999, '--hide-ai']]);
  assert.equal(hideAiLinesFrom(sparseArgv.proxy, {}), true);
  assert.deepEqual(sparseArgv.holeAccesses, []);

  // 2. product-points.ts: buildProductPoints on sparse catalog arrays
  const sparsePoints = makeHoleWatchedSparseArray<ReviewPointRow>(100_000, [
    [
      99_998,
      {
        id: 'p-sparse-1',
        review_id: 'r1',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'Pin rat ben dung ca ngay',
        method: 'writer',
      },
    ],
    [
      99_999,
      {
        id: 'p-sparse-2',
        review_id: 'r2',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'Pin rat ben dung ca ngay luon',
        method: 'writer',
      },
    ],
  ]);
  const built = buildProductPoints(
    {
      points: sparsePoints.proxy,
      reviews: [
        makeReview('r1', 'l-phone', { helpfulness_weight: 1 }),
        makeReview('r2', 'l-phone', { helpfulness_weight: 1 }),
      ],
      listings: [{ id: 'l-phone', cluster_id: MASTER_PHONE, origin: 'crawl' }],
      masters: [{ id: MASTER_PHONE, category_id: CAT_PHONES }],
      categories: [{ id: CAT_PHONES, slug: 'smartphones' }],
    },
    NOW
  );
  assert.equal((built.get(MASTER_PHONE) ?? []).length, 1);
  assert.deepEqual(sparsePoints.holeAccesses, []);

  // 3. product-points-ai.ts: isMasterDueForAiPoints on 1e7 sparse arrays
  const sparseCodeRows = makeHoleWatchedSparseArray<{ updated_at: string }>(10_000_000, [
    [9_999_999, { updated_at: '2026-11-02T00:00:00Z' }],
  ]);
  const sparseAiRows = makeHoleWatchedSparseArray<{ updated_at: string }>(10_000_000, [
    [9_999_999, { updated_at: '2026-11-01T00:00:00Z' }],
  ]);
  assert.equal(isMasterDueForAiPoints(sparseCodeRows.proxy, sparseAiRows.proxy), true);
  assert.deepEqual(sparseCodeRows.holeAccesses, []);
  assert.deepEqual(sparseAiRows.holeAccesses, []);

  // 4. product-points-ai-prompt.ts: resolveGroundedClusterLabel, mergeAndSelectAiProductPoints,
  //    formatGroundedProductVerdict, buildProductPointsAiMessages on 1e7 sparse arrays
  const sparseLines = makeHoleWatchedSparseArray<string>(10_000_000, [
    [9_999_999, 'Pin trau dung ca ngay khong het'],
  ]);
  const resolved = resolveGroundedClusterLabel(
    'Pin trau dung ca ngay',
    'Pin trau',
    sparseLines.proxy,
    'pro'
  );
  assert.equal(resolved, 'Pin trau dung ca ngay');
  assert.deepEqual(sparseLines.holeAccesses, []);

  const sparseClusters = makeHoleWatchedSparseArray<PointCluster>(10_000_000, []);
  const sparsePointLines = makeHoleWatchedSparseArray<PointLine>(10_000_000, []);
  const merged = mergeAndSelectAiProductPoints(
    sparseClusters.proxy,
    sparsePointLines.proxy,
    [],
    NOW
  );
  assert.deepEqual(merged.shown, []);
  assert.deepEqual(sparseClusters.holeAccesses, []);
  assert.deepEqual(sparsePointLines.holeAccesses, []);

  const sparseSummaryPros = makeHoleWatchedSparseArray<PointCluster>(10_000_000, [
    [
      9_999_999,
      {
        key: 'k1',
        criterionKey: 'battery',
        kind: 'pro',
        label: 'Pin trau dung ca ngay',
        support: 2,
        reviewerCount: 2,
        aiReviewerCount: 0,
        hasExpert: false,
        firstSeen: NOW,
        lastSeen: NOW,
        lineIds: ['l1'],
        visible: true,
      },
    ],
  ]);
  const verdict = formatGroundedProductVerdict({
    summary: { pros: sparseSummaryPros.proxy, cons: [] },
    reviewCount: 5,
    updatedAt: NOW,
  });
  assert.ok(typeof verdict === 'string' && verdict.includes('Pin trau dung ca ngay'));
  assert.deepEqual(sparseSummaryPros.holeAccesses, []);

  const msgs = buildProductPointsAiMessages('smartphones', sparseSummaryPros.proxy, new Map());
  assert.equal(msgs.length, 2);
  assert.deepEqual(sparseSummaryPros.holeAccesses, []);
});

test('Issue #3247: revoked Proxy inputs never throw raw TypeError across all 3 modules', async () => {
  const revokedArr = Proxy.revocable<string[]>([], {});
  revokedArr.revoke();
  const revokedObj = Proxy.revocable<Record<string, unknown>>({}, {});
  revokedObj.revoke();
  const revokedDate = Proxy.revocable(new Date(NOW.getTime()), {});
  revokedDate.revoke();

  // product-points.ts
  assert.equal(
    hideAiLinesFrom(
      revokedArr.proxy,
      revokedObj.proxy as unknown as Record<string, string | undefined>
    ),
    false
  );
  assert.throws(
    () => parseProductPointsArgs(revokedArr.proxy, {}),
    /CLI arguments must be an array/
  );
  assert.equal(reviewPointWeight(revokedObj.proxy as unknown as PointReviewRow), 0);
  assert.equal(
    buildProductPoints(revokedObj.proxy as unknown as Parameters<typeof buildProductPoints>[0], NOW)
      .size,
    0
  );
  assert.throws(
    () =>
      buildProductPoints(
        { points: [], reviews: [], listings: [], masters: [], categories: [] },
        revokedDate.proxy
      ),
    /valid Date/
  );
  await assert.rejects(
    () =>
      runProductPointsJob({} as unknown as RateSupabaseClient, {
        now: revokedDate.proxy,
      }),
    /valid Date/
  );

  // product-points-ai.ts
  assert.throws(
    () => parseProductPointsAiArgs(revokedArr.proxy, {}),
    /CLI arguments must be an array/
  );
  assert.equal(
    isMasterDueForAiPoints(
      revokedArr.proxy as unknown as Array<{ updated_at: string }>,
      revokedArr.proxy as unknown as Array<{ updated_at: string }>
    ),
    false
  );
  await assert.rejects(
    () =>
      runProductPointsAiJob({} as unknown as RateSupabaseClient, {
        now: revokedDate.proxy,
      }),
    /valid Date/
  );

  // product-points-ai-prompt.ts
  const merged = mergeAndSelectAiProductPoints(
    revokedArr.proxy as unknown as PointCluster[],
    revokedArr.proxy as unknown as PointLine[],
    revokedArr.proxy as unknown as Array<{ clusterKeys: string[] }>,
    revokedDate.proxy
  );
  assert.deepEqual(merged.shown, []);
  assert.equal(
    formatGroundedProductVerdict(
      revokedObj.proxy as unknown as Parameters<typeof formatGroundedProductVerdict>[0]
    ),
    null
  );
  const msgs = buildProductPointsAiMessages(
    null,
    revokedArr.proxy as unknown as PointCluster[],
    revokedObj.proxy as unknown as Map<string, PointLine>
  );
  assert.equal(msgs.length, 2);
});

test('Issue #3247: numeric -0/non-finite safety, deep LLM JSON nesting, and UTF-16 surrogate-pair safety', () => {
  // reviewPointWeight normalizes -0, NaN, Infinity, negative, and hex strings to +0
  for (const hostileWeight of [
    -0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -3,
    '0x10',
    '-0',
  ]) {
    const w = reviewPointWeight(
      makeReview('r-num', 'l1', { helpfulness_weight: hostileWeight as number | string })
    );
    assert.equal(Object.is(w, 0), true, `expected +0 for weight ${String(hostileWeight)}`);
  }

  // parseProductPointsAiArgs rejects oversized CLI arg (> 1024 chars)
  assert.throws(
    () => parseProductPointsAiArgs(['--' + 'a'.repeat(1100)], {}),
    /exceed length bounds/
  );

  // parseProductPointsAiResponse rejects deeply nested JSON before stack overflow
  const deepJson = '{"a":'.repeat(40) + '1' + '}'.repeat(40);
  assert.throws(
    () => parseProductPointsAiResponse(deepJson),
    /JSON nesting depth exceeds maximum allowed/
  );

  // parseProductPointsAiResponse strips prototype pollution keys and control-char cluster keys
  const innerBody = JSON.stringify({
    groups: [
      {
        cluster_keys: ['valid-key', 'bad\u0000key', 'key\nwith\rctrl'],
        sentence: 'Pin \uD800 ben',
      },
    ],
    verdict: 'Pin \uDC00 tot',
  }).slice(1);
  const hostilePayload =
    '{"__proto__":{"polluted3247":true},"constructor":{"prototype":{"x":1}},' + innerBody;
  const parsed = parseProductPointsAiResponse(hostilePayload);
  assert.equal(({} as Record<string, unknown>).polluted3247, undefined);
  assert.deepEqual(parsed.rewrites[0]?.clusterKeys, ['valid-key']);
  assert.equal(parsed.rewrites[0]?.sentence, 'Pin \uFFFD ben');
  assert.equal(parsed.verdict, 'Pin \uFFFD tot');

  // Surrogate-pair boundary truncation never splits an emoji pair into a lone high surrogate
  const boundaryPayload = JSON.stringify({
    groups: [{ cluster_keys: ['k1'], sentence: 'a'.repeat(16_383) + '\u{1F600}tail' }],
    verdict: 'a'.repeat(16_383) + '\u{1F600}tail',
  });
  const parsedBoundary = parseProductPointsAiResponse(boundaryPayload);
  assert.equal(parsedBoundary.rewrites[0]?.sentence?.length, 16_383);
  assert.equal(parsedBoundary.verdict?.length, 16_383);
  assert.equal(parsedBoundary.verdict?.includes('\uFFFD'), false);

  // Lone surrogates in buildProductPoints point body are healed cleanly
  const built = buildProductPoints(
    {
      points: [
        {
          id: 'p-sur-1',
          review_id: 'r1',
          criterion_key: 'battery',
          kind: 'pro',
          body: 'Pin trau dung ca ngay \uD800',
          method: 'writer',
        },
        {
          id: 'p-sur-2',
          review_id: 'r2',
          criterion_key: 'battery',
          kind: 'pro',
          body: 'Pin trau dung ca ngay \uDC00',
          method: 'writer',
        },
      ],
      reviews: [
        makeReview('r1', 'l-phone', { helpfulness_weight: 1 }),
        makeReview('r2', 'l-phone', { helpfulness_weight: 1 }),
      ],
      listings: [{ id: 'l-phone', cluster_id: MASTER_PHONE, origin: 'crawl' }],
      masters: [{ id: MASTER_PHONE, category_id: CAT_PHONES }],
      categories: [{ id: CAT_PHONES, slug: 'smartphones' }],
    },
    NOW
  );
  const rows = built.get(MASTER_PHONE) ?? [];
  assert.equal(rows.length, 1);
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(rows[0]!.label),
    false
  );
});
