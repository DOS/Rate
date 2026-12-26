import assert from 'node:assert/strict';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
} from '@/lib/rate-api';
import {
  getCachedMasterProductPoints,
  getMasterProductPoints,
  type ProductPointsDeps,
} from '../product-points';

const MASTER_ID = '11111111-1111-4111-8111-111111110001';
const ITEM_ID = '22222222-2222-4222-8222-222222220002';

function makeNullProto<T extends Record<string, unknown>>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

interface QueryState {
  table: string;
  selectCols: string;
  eqs: Record<string, unknown>;
  ins: Record<string, readonly unknown[]>;
  isNulls: string[];
  filters: Array<{ col: string; op: string; val: unknown }>;
  ltes: Record<string, unknown>;
  from: number;
  to: number;
}

type QueryExecutor = (state: QueryState) => Promise<unknown>;

function makeStubQuery(table: string, exec: QueryExecutor) {
  const state: QueryState = {
    table,
    selectCols: '',
    eqs: Object.create(null) as Record<string, unknown>,
    ins: Object.create(null) as Record<string, readonly unknown[]>,
    isNulls: [],
    filters: [],
    ltes: Object.create(null) as Record<string, unknown>,
    from: 0,
    to: 999,
  };

  const builder = {
    select(cols: string) {
      state.selectCols = cols;
      return builder;
    },
    eq(col: string, val: unknown) {
      state.eqs[col] = val;
      return builder;
    },
    in(col: string, vals: readonly unknown[]) {
      state.ins[col] = vals;
      return builder;
    },
    is(col: string, _val: null) {
      state.isNulls.push(col);
      return builder;
    },
    filter(col: string, op: string, val: unknown) {
      state.filters.push({ col, op, val });
      return builder;
    },
    lte(col: string, val: unknown) {
      state.ltes[col] = val;
      return builder;
    },
    order(_col: string, _opts?: { ascending?: boolean }) {
      return builder;
    },
    async range(from: number, to: number) {
      state.from = from;
      state.to = to;
      return exec(state);
    },
    async maybeSingle() {
      return exec(state);
    },
  };

  return builder;
}

function makeStubClient(
  exec: QueryExecutor,
  nullProto = false
): NonNullable<ProductPointsDeps['client']> {
  const obj = {
    from(table: string) {
      return makeStubQuery(table, exec);
    },
  };
  return (nullProto ? makeNullProto(obj) : obj) as unknown as NonNullable<
    ProductPointsDeps['client']
  >;
}

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayZeroValue: unknown,
  fn: () => Promise<void>
): Promise<void> {
  const savedObjectDescs = new Map<string, PropertyDescriptor | undefined>();
  const savedArrayZero = Object.getOwnPropertyDescriptor(Array.prototype, '0');
  try {
    for (const [key, value] of Object.entries(objectProps)) {
      savedObjectDescs.set(
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key)
      );
      Object.defineProperty(Object.prototype, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
    Object.defineProperty(Array.prototype, '0', {
      value: arrayZeroValue,
      configurable: true,
      writable: true,
    });
    await fn();
  } finally {
    for (const [key, desc] of savedObjectDescs.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    if (savedArrayZero) {
      Object.defineProperty(Array.prototype, '0', savedArrayZero);
    } else {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
    }
  }
}

function makeValidPointRow(
  id: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id,
    master_id: MASTER_ID,
    criterion_key: 'battery',
    kind: 'pro',
    label: 'Pin dung lau ca ngay',
    support: 1.5,
    reviewer_count: 3,
    has_expert: false,
    first_seen: '2026-11-01T00:00:00Z',
    last_seen: '2026-11-02T00:00:00Z',
    method: 'ai',
    updated_at: '2026-11-03T00:00:00Z',
    ...overrides,
  };
}

function makeValidReviewRow(
  id: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id,
    reviewer_type: 'user',
    helpfulness_weight: 1,
    created_at: '2026-11-01T12:00:00Z',
    platform_created_at: '2026-11-01T12:00:00Z',
    criteria_version: 7,
    review_points: [
      {
        id: `rp-${id}`,
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin dung lau ca ngay',
        method: 'writer',
        created_at: '2026-11-01T12:00:00Z',
      },
    ],
    review_flags: { include_in_rating: true, verdict: 'authentic' },
    ...overrides,
  };
}

async function testInvalidIdsAndPrototypeTokens(): Promise<void> {
  let called = 0;
  const client = makeStubClient(async () => {
    called += 1;
    return { data: [], error: null, count: 0 };
  });

  for (const badId of [
    '',
    'not-a-uuid',
    '00000000-0000-0000-0000-000000000000',
    null as unknown as string,
    undefined as unknown as string,
    {} as unknown as string,
    [] as unknown as string,
    Object.create(null) as unknown as string,
  ]) {
    assert.deepEqual(
      await getMasterProductPoints(badId, 'smartphones', null, { client }),
      { rows: [], reviewCount: 0 }
    );
    assert.deepEqual(await getCachedMasterProductPoints(badId, 'smartphones'), {
      rows: [],
      reviewCount: 0,
    });
  }
  assert.equal(called, 0);
}

async function testNullProtoParityAndMalformedRows(): Promise<void> {
  const buildDataset = (useNullProto: boolean) => {
    const wrap = <T extends Record<string, unknown>>(obj: T): T =>
      useNullProto ? makeNullProto(obj) : obj;

    return makeStubClient(async (state) => {
      if (state.table === 'product_points') {
        if (state.from > 0) {
          return wrap({ data: [], error: null, count: 3 });
        }
        return wrap({
          data: [
            wrap(
              makeValidPointRow('code-fallback', {
                method: 'code',
                label: 'Code only point',
              })
            ),
            wrap(
              makeValidPointRow('__proto__', {
                kind: 'pro',
                criterion_key: 'battery',
                label: 'Pin dung lau ca ngay',
              })
            ),
            wrap(
              makeValidPointRow('constructor', {
                kind: 'con',
                criterion_key: 'toString',
                label: 'Sac hoi cham mot chut',
                support: 1,
                reviewer_count: 2,
              })
            ),
          ],
          error: null,
          count: 3,
        });
      }

      if (state.table === 'master_products') {
        return wrap({
          data: wrap({ item_id: ITEM_ID }),
          error: null,
        });
      }

      if (state.table === 'reviews' && state.isNulls.includes('product_id')) {
        if (state.from > 0) {
          return wrap({ data: [], error: null, count: 1 });
        }
        return wrap({
          data: [
            wrap(
              makeValidReviewRow('__proto__', {
                review_points: [
                  wrap({
                    id: 'constructor',
                    kind: 'pro',
                    criterion_key: 'battery',
                    body: 'Pin dung lau ca ngay',
                    method: 'writer',
                    created_at: '2026-11-01T12:00:00Z',
                  }),
                ],
                review_flags: [
                  'bad-flag',
                  wrap({ include_in_rating: true, verdict: 'authentic' }),
                ],
              })
            ),
          ],
          error: null,
          count: 1,
        });
      }

      if (state.table === 'reviews') {
        if (state.from > 0) {
          return wrap({ data: [], error: null, count: 2 });
        }
        return wrap({
          data: [
            wrap(
              makeValidReviewRow('rev-plain', {
                review_points: [
                  'bad-point',
                  Object.assign([], {
                    id: 'arr-pt',
                    kind: 'con',
                    body: 'Ignored array point',
                    method: 'writer',
                    created_at: '2026-11-01T12:00:00Z',
                  }),
                  wrap({
                    id: 'toString',
                    kind: 'con',
                    criterion_key: 'constructor',
                    body: 'Sac hoi cham mot chut',
                    method: 'ai',
                    created_at: '2026-11-01T12:00:00Z',
                  }),
                ],
                review_flags: wrap({
                  include_in_rating: true,
                  verdict: 'authentic',
                }),
              })
            ),
            // Excluded review
            wrap(
              makeValidReviewRow('rev-excluded', {
                review_flags: wrap({
                  include_in_rating: false,
                  verdict: 'spam',
                }),
              })
            ),
          ],
          error: null,
          count: 2,
        });
      }

      return wrap({ data: [], error: null, count: 0 });
    }, useNullProto);
  };

  const plainClient = buildDataset(false);
  const nullProtoClient = buildDataset(true);

  const plainResult = await getMasterProductPoints(
    MASTER_ID,
    'smartphones',
    null,
    { client: plainClient }
  );
  const nullProtoResult = await getMasterProductPoints(
    MASTER_ID,
    'smartphones',
    null,
    makeNullProto({ client: nullProtoClient })
  );

  assert.deepEqual(nullProtoResult, plainResult);
  assert.deepEqual(
    plainResult.rows.map((r) => r.id),
    ['__proto__', 'constructor']
  );
  assert.equal(plainResult.rows[0]?.has_own_words, true);
  assert.equal(plainResult.rows[1]?.has_own_words, false);
  assert.equal(plainResult.reviewCount, 2);

  // Malformed or sparse top-level rows must fail closed with RateDataUnavailableError.
  const sparseRows: unknown[] = new Array(2);
  sparseRows[1] = makeValidPointRow('after-hole');
  const malformedRowPayloads: unknown[][] = [
    [null],
    ['bad-row'],
    [Object.assign([], makeValidPointRow('arr-row'))],
    [new Date('2026-11-01T00:00:00Z')],
    [Object.create(makeValidPointRow('proto-row'))],
    sparseRows,
  ];
  for (const badRows of malformedRowPayloads) {
    const badPointsClient = makeStubClient(async (state) => {
      if (state.table === 'product_points') {
        return { data: badRows, error: null, count: badRows.length };
      }
      return { data: [], error: null, count: 0 };
    });
    await assert.rejects(
      () =>
        getMasterProductPoints(MASTER_ID, 'smartphones', null, {
          client: badPointsClient,
        }),
      RateDataUnavailableError
    );

    const badReviewsClient = makeStubClient(async (state) => {
      if (state.table === 'product_points') {
        return { data: [makeValidPointRow('pt-ok')], error: null, count: 1 };
      }
      if (state.table === 'reviews') {
        return { data: badRows, error: null, count: badRows.length };
      }
      return { data: [], error: null, count: 0 };
    });
    await assert.rejects(
      () =>
        getMasterProductPoints(MASTER_ID, 'smartphones', null, {
          client: badReviewsClient,
        }),
      RateDataUnavailableError
    );
  }
}

async function testMissingSchemaAndErrorHandling(): Promise<void> {
  // Missing schema on master_products and item-direct reviews degrades cleanly.
  const missingSchemaNullProto = makeStubClient(async (state) => {
    if (state.table === 'product_points') {
      return {
        data: [makeValidPointRow('pt-1')],
        error: null,
        count: 1,
      };
    }
    if (state.table === 'master_products') {
      return {
        data: null,
        error: makeNullProto({
          code: '42703',
          message: 'column master_products.item_id does not exist',
        }),
      };
    }
    if (state.table === 'reviews' && state.isNulls.includes('product_id')) {
      return {
        data: null,
        error: makeNullProto({
          code: 'PGRST204',
          message: 'item_id missing in schema cache',
        }),
      };
    }
    return {
      data: [makeValidReviewRow('rev-1')],
      error: null,
      count: 1,
    };
  }, true);

  const resWithoutItemId = await getMasterProductPoints(
    MASTER_ID,
    'smartphones',
    null,
    { client: missingSchemaNullProto }
  );
  assert.equal(resWithoutItemId.rows.length, 1);
  assert.equal(resWithoutItemId.reviewCount, 1);

  const resWithItemId = await getMasterProductPoints(
    MASTER_ID,
    'smartphones',
    ITEM_ID,
    { client: missingSchemaNullProto }
  );
  assert.equal(resWithItemId.rows.length, 1);
  assert.equal(resWithItemId.reviewCount, 1);

  // Genuine DB errors, including non-plain / array-shaped errors, must throw RateDataUnavailableError.
  for (const errorPayload of [
    { code: 'XX000', message: 'internal failure' },
    makeNullProto({ code: '57014', message: 'statement timeout' }),
    ['array-shaped-error'],
    'string-error',
  ]) {
    const failingPointsClient = makeStubClient(async (state) => {
      if (state.table === 'product_points') {
        return { data: null, error: errorPayload, count: null };
      }
      return { data: [], error: null, count: 0 };
    });
    await assert.rejects(
      () =>
        getMasterProductPoints(MASTER_ID, 'smartphones', null, {
          client: failingPointsClient,
        }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );

    const failingMasterClient = makeStubClient(async (state) => {
      if (state.table === 'product_points') {
        return { data: [makeValidPointRow('pt-1')], error: null, count: 1 };
      }
      if (state.table === 'master_products') {
        return { data: null, error: errorPayload };
      }
      return { data: [], error: null, count: 0 };
    });
    await assert.rejects(
      () =>
        getMasterProductPoints(MASTER_ID, 'smartphones', null, {
          client: failingMasterClient,
        }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
  }

  // Non-plain master_products.data (array / inherited) fails closed with RateDataUnavailableError.
  let itemDirectQueried = false;
  const badMasterDataClient = makeStubClient(async (state) => {
    if (state.table === 'product_points') {
      return { data: [makeValidPointRow('pt-1')], error: null, count: 1 };
    }
    if (state.table === 'master_products') {
      return {
        data: Object.assign([], { item_id: ITEM_ID }),
        error: null,
      };
    }
    if (state.table === 'reviews' && state.isNulls.includes('product_id')) {
      itemDirectQueried = true;
    }
    return { data: [], error: null, count: 0 };
  });
  await assert.rejects(
    () =>
      getMasterProductPoints(MASTER_ID, 'smartphones', null, {
        client: badMasterDataClient,
      }),
    RateDataUnavailableError
  );
  assert.equal(itemDirectQueried, false);
}

async function testJsonDynamicPrototypeKeys(): Promise<void> {
  const parsedPoints = JSON.parse(
    JSON.stringify([
      {
        id: 'toString',
        criterion_key: 'battery',
        kind: 'pro',
        label: 'Pin dung ben bi',
        support: 1.5,
        reviewer_count: 3,
        has_expert: false,
        method: 'ai',
        updated_at: '2026-11-03T00:00:00Z',
      },
    ])
  ) as unknown[];
  // Inject own __proto__ property via JSON.parse on row and review
  const protoKeyedRow = JSON.parse(
    '{"__proto__":{"polluted":true},"id":"valueOf","criterion_key":"battery","kind":"pro","label":"Pin dung ben bi","support":1.5,"reviewer_count":3,"has_expert":false,"method":"ai","updated_at":"2026-11-03T00:00:00Z"}'
  ) as Record<string, unknown>;
  const protoKeyedReview = JSON.parse(
    '{"__proto__":{"polluted":true},"id":"constructor","reviewer_type":"user","helpfulness_weight":1,"created_at":"2026-11-01T12:00:00Z","review_points":[{"__proto__":{"polluted":true},"id":"hasOwnProperty","kind":"pro","criterion_key":"battery","body":"Pin dung ben bi","method":"writer","created_at":"2026-11-01T12:00:00Z"}],"review_flags":{"include_in_rating":true,"verdict":"authentic"}}'
  ) as Record<string, unknown>;

  const client = makeStubClient(async (state) => {
    if (state.table === 'product_points') {
      return {
        data: [protoKeyedRow, ...parsedPoints],
        error: null,
        count: 2,
      };
    }
    if (state.table === 'master_products') {
      return { data: null, error: null };
    }
    return { data: [protoKeyedReview], error: null, count: 1 };
  });

  const result = await getMasterProductPoints(MASTER_ID, 'toString', null, {
    client,
  });
  assert.deepEqual(
    result.rows.map((r) => r.id),
    ['valueOf', 'toString']
  );
  assert.equal(Object.hasOwn(result.rows[0]!, '__proto__'), false);
  assert.equal(result.rows[0]?.has_own_words, true);
  assert.equal(result.reviewCount, 1);
}

async function testPrototypePollutionGuards(): Promise<void> {
  let pollutedClientCalled = false;
  const pollutedClient = makeStubClient(async () => {
    pollutedClientCalled = true;
    return {
      data: [makeValidPointRow('evil-client-row')],
      error: null,
      count: 1,
    };
  });

  await withPollutedPrototypes(
    {
      client: pollutedClient,
      from: () => {
        pollutedClientCalled = true;
        throw new Error('polluted client.from must not be called');
      },
      data: [makeValidPointRow('polluted-data-row')],
      error: { code: '42703', message: 'polluted missing schema' },
      count: 99,
      code: '42703',
      status: 404,
      message: 'polluted message',
      item_id: ITEM_ID,
      id: 'polluted-id',
      method: 'ai',
      kind: 'pro',
      label: 'Polluted label',
      support: 5,
      reviewer_count: 1,
      has_expert: true,
      has_own_words: true,
      first_seen: '2026-11-01T00:00:00Z',
      last_seen: '2026-11-02T00:00:00Z',
      updated_at: '2026-11-03T00:00:00Z',
      criterion_key: 'camera',
      reviewer_type: 'expert',
      helpfulness_weight: 2,
      created_at: '2026-11-01T12:00:00Z',
      platform_created_at: '2026-11-01T12:00:00Z',
      criteria_version: 7,
      review_points: [
        {
          id: 'polluted-pt',
          kind: 'pro',
          criterion_key: 'camera',
          body: 'Polluted point body',
          method: 'writer',
          created_at: '2026-11-01T12:00:00Z',
        },
      ],
      review_flags: { include_in_rating: true, verdict: 'authentic' },
      include_in_rating: true,
      verdict: 'authentic',
      body: 'Polluted body',
    },
    makeValidPointRow('array-proto-polluted'),
    async () => {
      // 1. Empty response object `{}` fails closed and ignores polluted Object.prototype.data/error.
      const emptyRespClient = makeStubClient(async () => ({}));
      await assert.rejects(
        () =>
          getMasterProductPoints(MASTER_ID, 'smartphones', null, {
            client: emptyRespClient,
          }),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          !err.message.includes('polluted')
      );

      // 2. Non-plain deps (array / inherited) & empty `{}` deps ignore polluted Object.prototype.client.
      const emptyDbStubClient = makeStubClient(async () => ({
        data: [],
        error: null,
        count: 0,
      }));
      const prevFetch = globalThis.fetch;
      const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
      resetRateClientForTests();
      globalThis.fetch = (async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Range': '0-0/0',
          },
        })) as typeof fetch;

      try {
        assert.deepEqual(
          await getMasterProductPoints(
            MASTER_ID,
            'smartphones',
            null,
            {} as ProductPointsDeps
          ),
          { rows: [], reviewCount: 0 }
        );
        assert.deepEqual(
          await getMasterProductPoints(
            MASTER_ID,
            'smartphones',
            null,
            Object.assign([], {
              client: pollutedClient,
            }) as unknown as ProductPointsDeps
          ),
          { rows: [], reviewCount: 0 }
        );
        assert.deepEqual(
          await getMasterProductPoints(
            MASTER_ID,
            'smartphones',
            null,
            Object.create({ client: pollutedClient }) as ProductPointsDeps
          ),
          { rows: [], reviewCount: 0 }
        );
        assert.deepEqual(
          await getMasterProductPoints(MASTER_ID, 'smartphones', null, {
            client: {} as NonNullable<ProductPointsDeps['client']>,
          }),
          { rows: [], reviewCount: 0 }
        );
        assert.equal(pollutedClientCalled, false);
        assert.deepEqual(
          await getMasterProductPoints(MASTER_ID, 'smartphones', null, {
            client: emptyDbStubClient,
          }),
          { rows: [], reviewCount: 0 }
        );
      } finally {
        globalThis.fetch = prevFetch;
        if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
        if (prevAnon === undefined) {
          delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        } else {
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
        }
        resetRateClientForTests();
      }

      // 3. Real error `{}` without own `code` must NOT inherit polluted `42703` missing-schema code.
      const errorWithoutCodeClient = makeStubClient(async (state) => {
        if (state.table === 'product_points') {
          return {
            data: [makeValidPointRow('pt-err')],
            error: null,
            count: 1,
          };
        }
        if (state.table === 'master_products') {
          return { data: null, error: {} };
        }
        return { data: [], error: null, count: 0 };
      });
      await assert.rejects(
        () =>
          getMasterProductPoints(MASTER_ID, 'smartphones', null, {
            client: errorWithoutCodeClient,
          }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );

      // 4. Top-level sparse arrays fail closed under polluted Array.prototype[0],
      // while dense rows missing optional fields and nested sparse review_points/review_flags
      // still ignore polluted prototypes.
      const sparseTopLevelPointsClient = makeStubClient(async (state) => {
        if (state.table === 'product_points') {
          const rows: unknown[] = new Array(2);
          rows[1] = {
            id: 'clean-ai-row',
            criterion_key: null,
            kind: 'pro',
            label: 'Man hinh sang dep',
            support: 1,
            reviewer_count: 2,
            has_expert: false,
            method: 'ai',
            updated_at: '2026-11-03T00:00:00Z',
          };
          return { data: rows, error: null, count: 2 };
        }
        return { data: [], error: null, count: 0 };
      });
      await assert.rejects(
        () =>
          getMasterProductPoints(MASTER_ID, 'smartphones', null, {
            client: sparseTopLevelPointsClient,
          }),
        RateDataUnavailableError
      );

      const sparseTopLevelReviewsClient = makeStubClient(async (state) => {
        if (state.table === 'product_points') {
          return {
            data: [
              {
                id: 'clean-ai-row',
                criterion_key: null,
                kind: 'pro',
                label: 'Man hinh sang dep',
                support: 1,
                reviewer_count: 2,
                has_expert: false,
                method: 'ai',
                updated_at: '2026-11-03T00:00:00Z',
              },
            ],
            error: null,
            count: 1,
          };
        }
        if (state.table === 'reviews') {
          const sparseReviews: unknown[] = new Array(2);
          sparseReviews[1] = makeValidReviewRow('rev-after-hole');
          return { data: sparseReviews, error: null, count: 2 };
        }
        return { data: [], error: null, count: 0 };
      });
      await assert.rejects(
        () =>
          getMasterProductPoints(MASTER_ID, 'smartphones', null, {
            client: sparseTopLevelReviewsClient,
          }),
        RateDataUnavailableError
      );

      const denseRowsWithNestedSparseClient = makeStubClient(async (state) => {
        if (state.table === 'product_points') {
          if (state.from > 0) {
            return { data: [], error: null, count: 1 };
          }
          return {
            data: [
              {
                id: 'clean-ai-row',
                criterion_key: null,
                kind: 'pro',
                label: 'Man hinh sang dep',
                support: 1,
                reviewer_count: 2,
                has_expert: false,
                method: 'ai',
                updated_at: '2026-11-03T00:00:00Z',
              },
            ],
            error: null,
            count: 1,
          };
        }
        if (state.table === 'master_products') {
          return { data: {}, error: null };
        }
        if (state.table === 'reviews') {
          if (state.from > 0) {
            return { data: [], error: null, count: 2 };
          }
          const sparsePoints: unknown[] = new Array(1);
          const sparseFlags: unknown[] = new Array(1);
          return {
            data: [
              {
                id: 'rev-no-flags',
                reviewer_type: 'user',
                helpfulness_weight: 1,
                created_at: '2026-11-01T12:00:00Z',
                review_points: sparsePoints,
                review_flags: sparseFlags,
              },
              {
                id: 'rev-valid-sparse-pt',
                reviewer_type: 'user',
                helpfulness_weight: 1,
                created_at: '2026-11-01T12:00:00Z',
                review_points: [
                  undefined,
                  {
                    id: 'pt-real',
                    kind: 'pro',
                    criterion_key: null,
                    body: 'Man hinh sang dep',
                    method: 'ai',
                    created_at: '2026-11-01T12:00:00Z',
                  },
                ],
                review_flags: { include_in_rating: true, verdict: 'authentic' },
              },
            ],
            error: null,
            count: 2,
          };
        }
        return { data: [], error: null, count: 0 };
      });

      const cleanRes = await getMasterProductPoints(
        MASTER_ID,
        'smartphones',
        null,
        { client: denseRowsWithNestedSparseClient }
      );
      assert.deepEqual(
        cleanRes.rows.map((r) => r.id),
        ['clean-ai-row']
      );
      assert.equal(cleanRes.rows[0]?.has_expert, false);
      assert.equal(cleanRes.rows[0]?.has_own_words, false);
      assert.equal(cleanRes.rows[0]?.criterion_key, null);
      assert.equal(cleanRes.reviewCount, 1);
    }
  );
}

async function testCachedWrapperSanitizesSlugs(): Promise<void> {
  const prevFetch = globalThis.fetch;
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
  resetRateClientForTests();

  const seenUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const reqUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    seenUrls.push(reqUrl);
    if (reqUrl.includes('/rest/v1/master_products?')) {
      return new Response(JSON.stringify({ item_id: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const body = reqUrl.includes('/rest/v1/reviews?')
      ? [makeValidReviewRow('cached-rev-1')]
      : [makeValidPointRow('cached-pt-1')];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Content-Range': `0-${body.length - 1}/${body.length}`,
      },
    });
  }) as typeof fetch;

  try {
    const cached = await getCachedMasterProductPoints(
      MASTER_ID,
      '__proto__',
      'constructor',
      'not-a-uuid'
    );
    assert.deepEqual(
      cached.rows.map((r) => r.id),
      ['cached-pt-1']
    );
    assert.equal(cached.reviewCount, 1);
    assert.ok(seenUrls.length >= 2);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
    resetRateClientForTests();
  }
}

async function main(): Promise<void> {
  await testInvalidIdsAndPrototypeTokens();
  await testNullProtoParityAndMalformedRows();
  await testMissingSchemaAndErrorHandling();
  await testJsonDynamicPrototypeKeys();
  await testPrototypePollutionGuards();
  await testCachedWrapperSanitizesSlugs();
  console.warn('All server product-points guard tests passed (#2812)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
