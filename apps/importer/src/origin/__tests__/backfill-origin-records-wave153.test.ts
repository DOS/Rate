import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  DEFAULT_ORIGIN_BACKFILL_MAX_KEYSET_PAGES,
  createDefaultSupabaseRepository,
  createSupabaseOriginBackfillRepository,
  type ProductCertificationBackfillRow,
  type ProductIdentifierBackfillRow,
  type ProductOriginProfileBackfillRow,
} from '../backfill-origin-records.js';
import { DB_EXTRACTED_PROVENANCE } from '../product-origin-extractor.js';

const MASTER_1 = '11111111-1111-4111-8111-111111111111';
const MASTER_2 = '22222222-2222-4222-8222-222222222222';
const ITEM_1 = '33333333-3333-4333-8333-333333333333';
const PROD_1 = '44444444-4444-4444-8444-444444444444';
const PROD_2 = '55555555-5555-4555-8555-555555555555';

function makeUuid(prefix: string, seq: number): string {
  return `${prefix}-0000-4000-8000-${String(seq).padStart(12, '0')}`;
}

function makeIdentifierRow(
  overrides: Partial<ProductIdentifierBackfillRow> = {}
): ProductIdentifierBackfillRow {
  return {
    master_product_id: MASTER_1,
    item_id: ITEM_1,
    identifier_type: 'ean13',
    identifier_value: '8934588012112',
    normalized_value: '8934588012112',
    market_code: null,
    gs1_prefix_country: 'VN',
    country_of_origin: 'VN',
    provenance: DB_EXTRACTED_PROVENANCE,
    source_url: null,
    verified_at: null,
    ...overrides,
  };
}

function makeCertRow(
  overrides: Partial<ProductCertificationBackfillRow> = {}
): ProductCertificationBackfillRow {
  return {
    master_product_id: MASTER_1,
    item_id: ITEM_1,
    cert_type: 'vn_attp_dksp',
    cert_number: '5432/2021/ĐKSP',
    issuing_authority: 'VFA (MOH Vietnam)',
    verification_status: 'format_valid',
    provenance: DB_EXTRACTED_PROVENANCE,
    ...overrides,
  };
}

function makeOriginProfileRow(
  overrides: Partial<ProductOriginProfileBackfillRow> = {}
): ProductOriginProfileBackfillRow {
  return {
    master_product_id: MASTER_1,
    country_of_origin: 'JP',
    origin_status: 'resolved',
    conflicting_countries: null,
    provenance: DB_EXTRACTED_PROVENANCE,
    source_url: 'https://rate.vn/products/sample',
    source_listing_count: 1,
    verified_at: null,
    ...overrides,
  };
}

function withWriteOnlyAccessor(
  target: Record<string, unknown>,
  prop: string
): Record<string, unknown> {
  Object.defineProperty(target, prop, {
    enumerable: true,
    configurable: true,
    set() {
      // write-only
    },
  });
  return target;
}

function withThrowingGetter(
  target: Record<string, unknown>,
  prop: string,
  secret = 'secret-leak@example.vn 0912345678'
): Record<string, unknown> {
  Object.defineProperty(target, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(secret);
    },
  });
  return target;
}

function makeRevokedProxy(target: object = {}): unknown {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

interface MockQueryContext {
  readonly table: string;
  readonly op: 'select-in' | 'select-page' | 'upsert' | 'insert';
  readonly selectCols?: string;
  readonly inCol?: string;
  readonly inVals?: readonly string[];
  readonly isNullCol?: string;
  readonly gtId?: string;
  readonly limit?: number;
  readonly payload?: unknown;
  readonly callIndex: number;
}

function makeFlexibleRateClient(
  handler: (ctx: MockQueryContext) => unknown,
  options: { readonly rawReturn?: boolean } = {}
): SupabaseClient {
  let callIndex = 0;
  const wrap = (val: unknown) => (options.rawReturn ? val : Promise.resolve(val));
  const rateClient = {
    from(table: string) {
      return {
        upsert(payload: unknown) {
          return {
            select(selectCols?: string) {
              callIndex += 1;
              return wrap(handler({ table, op: 'upsert', selectCols, payload, callIndex }));
            },
          };
        },
        insert(payload: unknown) {
          return {
            select(selectCols?: string) {
              callIndex += 1;
              return wrap(handler({ table, op: 'insert', selectCols, payload, callIndex }));
            },
          };
        },
        select(selectCols?: string) {
          const state: {
            inCol?: string;
            inVals?: string[];
            isNullCol?: string;
            gtId?: string;
          } = {};
          const builder = {
            eq() {
              return builder;
            },
            not() {
              return builder;
            },
            is(col: string, val: unknown) {
              if (val === null) state.isNullCol = col;
              return builder;
            },
            gt(_col: string, val: string) {
              state.gtId = val;
              return builder;
            },
            in(col: string, vals: string[]) {
              state.inCol = col;
              state.inVals = vals;
              if (table === 'items' || table === 'master_products') {
                callIndex += 1;
                return wrap(
                  handler({
                    table,
                    op: 'select-in',
                    selectCols,
                    inCol: col,
                    inVals: vals,
                    callIndex,
                  })
                );
              }
              return builder;
            },
            order() {
              return builder;
            },
            limit(n: number) {
              callIndex += 1;
              return wrap(
                handler({
                  table,
                  op: 'select-page',
                  selectCols,
                  inCol: state.inCol,
                  inVals: state.inVals,
                  isNullCol: state.isNullCol,
                  gtId: state.gtId,
                  limit: n,
                  callIndex,
                })
              );
            },
          };
          return builder;
        },
      };
    },
  };
  return {
    schema: () => rateClient,
  } as unknown as SupabaseClient;
}

test('rejects HTTP 205, 204, 201-on-read, -0, out-of-range, non-integer, and write-only statuses across reads and POST writes', async () => {
  const disallowedReadStatuses: readonly unknown[] = [
    205,
    204,
    201,
    202,
    203,
    207,
    208,
    226,
    -0,
    -1,
    0,
    99,
    199,
    300,
    600,
    999,
    200.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '200',
    null,
  ];

  for (const status of disallowedReadStatuses) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(() => ({ data: [], error: null, status }))
    );
    await assert.rejects(
      () => repo.fetchListingRecords!({ limit: 5 }),
      /Failed to read rate\.products for origin backfill: PostgREST returned/
    );
  }

  // Write-only status accessor fails closed on reads and writes.
  const writeOnlyStatusEnv = withWriteOnlyAccessor({ data: [], error: null }, 'status');
  const writeOnlyRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(() => writeOnlyStatusEnv)
  );
  await assert.rejects(
    () => writeOnlyRepo.fetchListingRecords!({ limit: 5 }),
    /PostgREST response status is a write-only accessor/
  );

  // POST insert / upsert enforces allowNoContent: false and rejects 204, 205, 202, -0, 600.
  for (const badWriteStatus of [204, 205, 202, -0, 600, 201.5, '201'] as const) {
    const idRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_identifiers' && ctx.op === 'select-page') {
          return { data: [], error: null, status: 200 };
        }
        if (ctx.table === 'product_identifiers' && ctx.op === 'upsert') {
          return { data: [{ id: 'id-1' }], error: null, status: badWriteStatus };
        }
        throw new Error(`Unexpected: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => idRepo.upsertIdentifiers([makeIdentifierRow()]),
      /Failed to upsert rate\.product_identifiers chunk/
    );

    const certRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'select-page') {
          return { data: [], error: null, status: 200 };
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'insert') {
          return { data: [{ id: 'c-1' }], error: null, status: badWriteStatus };
        }
        throw new Error(`Unexpected: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => certRepo.upsertCertifications([makeCertRow()]),
      /Failed to insert rate\.product_certifications chunk/
    );

    const profileRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1, entity_type: 'product' }], error: null, status: 200 };
        }
        if (ctx.table === 'product_origin_profiles' && ctx.op === 'upsert') {
          return { data: [{ master_product_id: MASTER_1 }], error: null, status: badWriteStatus };
        }
        throw new Error(`Unexpected: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => profileRepo.upsertOriginProfiles([makeOriginProfileRow()]),
      /Failed to upsert rate\.product_origin_profiles chunk/
    );
  }
});

test('validates envelope plainness, own __proto__, write-only accessors, non-plain/sparse/throwing data arrays and rows', async () => {
  class CustomEnvelope {
    data: unknown[] = [];
    error = null;
    status = 200;
  }
  class SubArray extends Array<unknown> {}
  class CustomRow {
    id = MASTER_1;
  }

  const protoEnvelope = JSON.parse(
    '{"__proto__":{"polluted":true},"data":[],"error":null,"status":200}'
  );
  const ownKeysThrowProxy = new Proxy(
    { data: [], error: null, status: 200 },
    {
      ownKeys() {
        throw new Error('secret-ownkeys@example.vn 0912345678');
      },
    }
  );
  const protoHidingProxy = new Proxy(
    { data: [], error: null, status: 200 },
    {
      ownKeys() {
        return ['data', 'error', 'status'];
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '__proto__') {
          return { configurable: true, enumerable: true, value: {} };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    }
  );

  const subArr = new SubArray();
  subArr.push({ id: MASTER_1 });

  const protoArr: unknown[] = [{ id: MASTER_1 }];
  Object.defineProperty(protoArr, '__proto__', {
    value: {},
    enumerable: true,
    configurable: true,
  });

  const sparseArr = new Array<unknown>(2);
  sparseArr[0] = { id: MASTER_1 };

  const writeOnlyIdxArr: unknown[] = [];
  Object.defineProperty(writeOnlyIdxArr, 0, {
    enumerable: true,
    configurable: true,
    set() {
      // write-only
    },
  });
  writeOnlyIdxArr.length = 1;

  const throwingIdxArr: unknown[] = [];
  Object.defineProperty(throwingIdxArr, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('secret-row-idx@example.vn 0912345678');
    },
  });
  throwingIdxArr.length = 1;

  const protoRow = JSON.parse(`{"__proto__":{},"id":"${MASTER_1}"}`);

  const badEnvelopes: ReadonlyArray<readonly [string, unknown, RegExp]> = [
    ['custom class envelope', new CustomEnvelope(), /non-plain object/],
    ['Date envelope', new Date(), /non-plain object/],
    ['Map envelope', new Map(), /non-plain object/],
    ['Object.create(proto)', Object.create({ data: [], error: null }), /non-plain object/],
    ['own __proto__ JSON envelope', protoEnvelope, /invalid envelope/],
    ['ownKeys throwing proxy', ownKeysThrowProxy, /invalid envelope/],
    ['proxy hiding __proto__ from ownKeys', protoHidingProxy, /forbidden __proto__ key/],
    [
      'write-only error accessor',
      withWriteOnlyAccessor({ data: [], status: 200 }, 'error'),
      /write-only accessor/,
    ],
    [
      'write-only data accessor',
      withWriteOnlyAccessor({ error: null, status: 200 }, 'data'),
      /write-only accessor/,
    ],
    ['subclassed Array data', { data: subArr, error: null, status: 200 }, /not a plain array/],
    ['Array with own __proto__', { data: protoArr, error: null, status: 200 }, /not a plain array/],
    ['sparse Array data', { data: sparseArr, error: null, status: 200 }, /array is sparse/],
    [
      'write-only index row',
      { data: writeOnlyIdxArr, error: null, status: 200 },
      /write-only row accessor/,
    ],
    ['throwing index row', { data: throwingIdxArr, error: null, status: 200 }, /row getter threw/],
    ['null row element', { data: [null], error: null, status: 200 }, /non-plain row/],
    ['primitive row element', { data: ['bad'], error: null, status: 200 }, /non-plain row/],
    ['array row element', { data: [[]], error: null, status: 200 }, /non-plain row/],
    [
      'class instance row element',
      { data: [new CustomRow()], error: null, status: 200 },
      /non-plain row/,
    ],
    ['own __proto__ row element', { data: [protoRow], error: null, status: 200 }, /non-plain row/],
    [
      'revoked Proxy row element',
      { data: [makeRevokedProxy()], error: null, status: 200 },
      /non-plain row/,
    ],
  ];

  for (const [label, envelope, pattern] of badEnvelopes) {
    const repo = createSupabaseOriginBackfillRepository(makeFlexibleRateClient(() => envelope));
    await assert.rejects(
      () => repo.fetchListingRecords!({ limit: 5 }),
      err => {
        assert.ok(err instanceof Error, `Expected Error for ${label}`);
        assert.match(err.message, pattern, `Mismatch for ${label}: ${err.message}`);
        assert.ok(!err.message.includes('secret-'), `Leaked secret for ${label}`);
        return true;
      }
    );
  }

  // Row with throwing or write-only column getter fails closed without leaking raw exception.
  const throwingIdRow = withThrowingGetter({}, 'id');
  const writeOnlyIdRow = withWriteOnlyAccessor({}, 'id');
  for (const badRow of [throwingIdRow, writeOnlyIdRow]) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(() => ({ data: [badRow], error: null, status: 200 }))
    );
    await assert.rejects(
      () => repo.fetchListingRecords!({ limit: 5 }),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /row "id" (getter threw|is a write-only accessor)/);
        assert.ok(!err.message.includes('secret-leak@example.vn'));
        return true;
      }
    );
  }
});

test('awaitQueryResult supports getter-defined thenables and isolates hostile then traps and revoked Proxies', async () => {
  // 1. Getter-defined thenable works cleanly.
  const getterThenableClient = makeFlexibleRateClient(
    () => {
      const thenable = {};
      Object.defineProperty(thenable, 'then', {
        enumerable: true,
        configurable: true,
        get() {
          return (resolve: (v: unknown) => void) => {
            resolve({ data: [], error: null, status: 200 });
          };
        },
      });
      return thenable;
    },
    { rawReturn: true }
  );
  const getterRepo = createSupabaseOriginBackfillRepository(getterThenableClient);
  const getterRes = await getterRepo.fetchListingRecords!({ limit: 5 });
  assert.deepEqual(getterRes.records, []);

  // 2. Synchronous plain envelope return works cleanly.
  const syncRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(() => ({ data: [], error: null, status: 200 }), { rawReturn: true })
  );
  const syncRes = await syncRepo.fetchListingRecords!({ limit: 5 });
  assert.deepEqual(syncRes.records, []);

  // 3. Throwing `then` getter on query result is isolated as malformed envelope (zero secret leak).
  const throwingThenRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(
      () => withThrowingGetter({ data: [], error: null, status: 200 }, 'then'),
      { rawReturn: true }
    )
  );
  await assert.rejects(
    () => throwingThenRepo.fetchListingRecords!({ limit: 5 }),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /malformed response/);
      assert.ok(!err.message.includes('secret-leak@example.vn'));
      return true;
    }
  );

  // 4. Write-only `then` setter on query result fails closed.
  const writeOnlyThenRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(
      () => withWriteOnlyAccessor({ data: [], error: null, status: 200 }, 'then'),
      { rawReturn: true }
    )
  );
  await assert.rejects(
    () => writeOnlyThenRepo.fetchListingRecords!({ limit: 5 }),
    /malformed response/
  );

  // 5. Resolved envelope carrying an accessor `then` trap is isolated before async return.
  const resolvedTrapRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(
      () => ({
        then(resolve: (v: unknown) => void) {
          resolve(withThrowingGetter({ data: [], error: null, status: 200 }, 'then'));
        },
      }),
      { rawReturn: true }
    )
  );
  await assert.rejects(
    () => resolvedTrapRepo.fetchListingRecords!({ limit: 5 }),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /malformed response/);
      assert.ok(!err.message.includes('secret-leak@example.vn'));
      return true;
    }
  );

  // 6. Direct or thenable-resolved revoked Proxy fails closed cleanly.
  const revokedCases: ReadonlyArray<() => unknown> = [
    () => makeRevokedProxy(),
    () => ({
      then(resolve: (v: unknown) => void) {
        resolve(makeRevokedProxy());
      },
    }),
  ];
  for (const factory of revokedCases) {
    const revokedRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(factory, { rawReturn: true })
    );
    await assert.rejects(
      () => revokedRepo.fetchListingRecords!({ limit: 5 }),
      /malformed response/
    );
  }
});

test('error-envelope outage and invalid statuses (outer and nested error.status) block silent 23505 skips and PGRST205 misclassification', async () => {
  const outageAndBadStatuses: readonly unknown[] = [
    0,
    -0,
    -1,
    100,
    200,
    201,
    204,
    205,
    302,
    401,
    403,
    408,
    429,
    500,
    502,
    503,
    504,
    600,
    Number.NaN,
    409.5,
    '409',
    '503',
    null,
    true,
  ];

  // A. Outer status masking 23505 on bulk insert MUST NOT fall back to row-by-row insert.
  for (const badStatus of outageAndBadStatuses) {
    let insertCalls = 0;
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'select-page') {
          return { data: [], error: null, status: 200 };
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'insert') {
          insertCalls += 1;
          return {
            data: null,
            error: { code: '23505', message: 'duplicate key value violates unique constraint' },
            status: badStatus,
          };
        }
        throw new Error(`Unexpected: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () =>
        repo.upsertCertifications([
          makeCertRow({ cert_number: '5432/2021/ĐKSP' }),
          makeCertRow({ cert_type: 'vn_cbmp', cert_number: '189456/22/CBMP-QLD' }),
        ]),
      /Failed to insert rate\.product_certifications chunk/
    );
    assert.equal(
      insertCalls,
      1,
      `Should not enter 23505 fallback for outer status ${String(badStatus)}`
    );
  }

  // B. Nested error.status masking 23505 even when outer status is 409 MUST NOT silently skip during fallback.
  for (const badNestedStatus of outageAndBadStatuses) {
    let step = 0;
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'select-page') {
          return { data: [], error: null, status: 200 };
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'insert') {
          step += 1;
          if (step === 1) {
            // Legitimate bulk 23505 enters row-by-row fallback
            return {
              data: null,
              error: { code: '23505', message: 'duplicate key value violates unique constraint' },
              status: 409,
            };
          }
          // Row-by-row fallback hits nested error.status outage/invalid status with outer 409
          return {
            data: null,
            error: {
              code: '23505',
              message: 'duplicate key',
              status: badNestedStatus,
            },
            status: 409,
          };
        }
        throw new Error(`Unexpected: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => repo.upsertCertifications([makeCertRow()]),
      /Failed to insert rate\.product_certifications row during 23505 fallback/
    );
    assert.equal(step, 2);
  }

  // C. Error subclass with prototype `get status() { return 503; }` and throwing/write-only `error.status` also block 23505.
  class ProtoOutageError extends Error {
    code = '23505';
    get status(): number {
      return 503;
    }
  }
  const weirdErrors: readonly unknown[] = [
    new ProtoOutageError('duplicate key'),
    withThrowingGetter({ code: '23505', message: 'duplicate key' }, 'status'),
    withWriteOnlyAccessor({ code: '23505', message: 'duplicate key' }, 'status'),
    '23505 duplicate key value violates unique constraint',
  ];
  for (const errObj of weirdErrors) {
    let calls = 0;
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'select-page') {
          return { data: [], error: null, status: 200 };
        }
        calls += 1;
        return { data: null, error: errObj, status: 409 };
      })
    );
    await assert.rejects(
      () => repo.upsertCertifications([makeCertRow()]),
      /Failed to insert rate\.product_certifications chunk/
    );
    assert.equal(calls, 1);
  }

  // D. Contradictory non-null data on 23505 error envelope blocks fallback.
  const contradictoryDataRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'master_products') {
        return { data: [{ id: MASTER_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'items') {
        return { data: [{ id: ITEM_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'product_certifications' && ctx.op === 'select-page') {
        return { data: [], error: null, status: 200 };
      }
      return {
        data: [{ id: 'unexpected' }],
        error: { code: '23505', message: 'duplicate key' },
        status: 409,
      };
    })
  );
  await assert.rejects(
    () => contradictoryDataRepo.upsertCertifications([makeCertRow()]),
    /contradictory error envelope data/
  );

  // E. Outage/contradictory/invalid outer or nested error.status blocks PGRST205 / 42P01 misclassification in upsertOriginProfiles.
  for (const badStatus of outageAndBadStatuses) {
    for (const mode of ['outer', 'nested'] as const) {
      const repo = createSupabaseOriginBackfillRepository(
        makeFlexibleRateClient(ctx => {
          if (ctx.table === 'master_products') {
            return { data: [{ id: MASTER_1, entity_type: 'product' }], error: null, status: 200 };
          }
          if (mode === 'outer') {
            return {
              data: null,
              error: {
                code: 'PGRST205',
                message:
                  "Could not find the table 'rate.product_origin_profiles' in the schema cache",
              },
              status: badStatus,
            };
          }
          return {
            data: null,
            error: {
              code: 'PGRST205',
              message:
                "Could not find the table 'rate.product_origin_profiles' in the schema cache",
              status: badStatus,
            },
            status: 404,
          };
        })
      );
      await assert.rejects(
        () => repo.upsertOriginProfiles([makeOriginProfileRow()]),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Failed to upsert rate\.product_origin_profiles chunk/);
          assert.ok(
            !err.message.includes('DOS/DOS.Me#3059'),
            `Must not misclassify ${mode} status=${String(badStatus)} as missing table`
          );
          return true;
        }
      );
    }
  }
});

test('bounds all 6 keyset pagination loops with MAX_PAGES, rejects page.length > pageSize, and enforces strict monotonic UUID cursors', async () => {
  assert.equal(DEFAULT_ORIGIN_BACKFILL_MAX_KEYSET_PAGES, 500);

  // Helper to build a full 500-row ascending page for any prefix + page number.
  const makeFullPage = <T extends Record<string, unknown>>(
    prefix: string,
    pageNum: number,
    extra: (seq: number) => T
  ) =>
    Array.from({ length: 500 }, (_, i) => {
      const seq = pageNum * 1000 + i + 1;
      return { id: makeUuid(prefix, seq), ...extra(seq) };
    });

  // 1. resolveExistingGtinOwners (Loop 1): MAX_PAGES, page.length > 500, backwards cursor.
  {
    let pageNum = 0;
    const maxPagesRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_identifiers' && ctx.op === 'select-page') {
          pageNum += 1;
          return {
            data: makeFullPage('10000000', pageNum, () => ({
              master_product_id: MASTER_1,
              identifier_type: 'ean13',
              normalized_value: '8934588012112',
            })),
            error: null,
            status: 200,
          };
        }
        throw new Error(`Unexpected: ${ctx.table} ${ctx.op}`);
      }),
      { maxKeysetPages: 2 }
    );
    await assert.rejects(
      () => maxPagesRepo.upsertIdentifiers([makeIdentifierRow({ item_id: null })]),
      /rate\.product_identifiers GTIN pre-check exceeded MAX_PAGES \(2\)/
    );
    assert.equal(pageNum, 2);

    const oversizedRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        return {
          data: Array.from({ length: 501 }, (_, i) => ({
            id: makeUuid('10000000', i + 1),
            master_product_id: MASTER_1,
            identifier_type: 'ean13',
            normalized_value: '8934588012112',
          })),
          error: null,
          status: 200,
        };
      })
    );
    await assert.rejects(
      () => oversizedRepo.upsertIdentifiers([makeIdentifierRow({ item_id: null })]),
      /PostgREST returned more rows \(501\) than allowed \(500\)/
    );

    let gtinStep = 0;
    const backwardsRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        gtinStep += 1;
        return {
          data:
            gtinStep === 1
              ? makeFullPage('10000000', 2, () => ({
                  master_product_id: MASTER_1,
                  identifier_type: 'ean13',
                  normalized_value: '8934588012112',
                }))
              : [
                  {
                    id: makeUuid('10000000', 1),
                    master_product_id: MASTER_1,
                    identifier_type: 'ean13',
                    normalized_value: '8934588012112',
                  },
                ],
          error: null,
          status: 200,
        };
      })
    );
    await assert.rejects(
      () => backwardsRepo.upsertIdentifiers([makeIdentifierRow({ item_id: null })]),
      /cursor did not advance monotonically/
    );
  }

  // 2. fetchCrawledProductsForMasters (Loop 2): MAX_PAGES, oversized page, backwards/missing tail UUID.
  {
    let sibPage = 0;
    const makeSiblingRepo = (siblingHandler: (pageIdx: number) => unknown, maxKeysetPages = 2) =>
      createSupabaseOriginBackfillRepository(
        makeFlexibleRateClient(ctx => {
          if (ctx.table === 'products' && ctx.op === 'select-page' && !ctx.inVals) {
            return {
              data: [
                {
                  id: PROD_1,
                  cluster_id: MASTER_1,
                  item_id: null,
                  title: 'P1',
                  description: null,
                  attributes: null,
                  url: null,
                },
              ],
              error: null,
              status: 200,
            };
          }
          if (ctx.table === 'master_products' && ctx.op === 'select-in') {
            return {
              data: [
                {
                  id: MASTER_1,
                  item_id: null,
                  name: 'M1',
                  description: null,
                  specifications: null,
                  entity_type: 'product',
                },
              ],
              error: null,
              status: 200,
            };
          }
          if (ctx.table === 'products' && ctx.op === 'select-page' && ctx.inVals) {
            sibPage += 1;
            return siblingHandler(sibPage);
          }
          throw new Error(`Unexpected: ${ctx.table} ${ctx.op}`);
        }),
        { maxKeysetPages }
      );

    sibPage = 0;
    await assert.rejects(
      () =>
        makeSiblingRepo(p => ({
          data: makeFullPage('40000000', p, () => ({
            cluster_id: MASTER_1,
            item_id: null,
            title: 'S',
            description: null,
            attributes: null,
            url: null,
          })),
          error: null,
          status: 200,
        })).fetchListingRecords!({ limit: 5 }),
      /Sibling rate\.products exceeded MAX_PAGES \(2\)/
    );
    assert.equal(sibPage, 2);

    sibPage = 0;
    await assert.rejects(
      () =>
        makeSiblingRepo(() => ({
          data: Array.from({ length: 501 }, (_, i) => ({
            id: makeUuid('40000000', i + 1),
            cluster_id: MASTER_1,
            item_id: null,
            title: 'S',
            description: null,
            attributes: null,
            url: null,
          })),
          error: null,
          status: 200,
        })).fetchListingRecords!({ limit: 5 }),
      /more rows \(501\) than allowed \(500\)/
    );

    sibPage = 0;
    await assert.rejects(
      () =>
        makeSiblingRepo(p => ({
          data:
            p === 1
              ? makeFullPage('40000000', 2, () => ({
                  cluster_id: MASTER_1,
                  item_id: null,
                  title: 'S',
                  description: null,
                  attributes: null,
                  url: null,
                }))
              : [
                  {
                    id: 'not-a-uuid',
                    cluster_id: MASTER_1,
                    item_id: null,
                    title: 'S',
                    description: null,
                    attributes: null,
                    url: null,
                  },
                ],
          error: null,
          status: 200,
        })).fetchListingRecords!({ limit: 5 }),
      /invalid or missing UUID cursor/
    );
  }

  // 3. fetchListingRecords primary rate.products scan (Loop 3): MAX_PAGES, page.length > pageSize, backwards/<= afterProductId.
  {
    let page = 0;
    const maxPagesRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(() => {
        page += 1;
        return {
          data: makeFullPage('44440000', page, () => ({
            cluster_id: MASTER_1,
            item_id: null,
            title: 'P',
            description: null,
            attributes: null,
            url: null,
          })),
          error: null,
          status: 200,
        };
      }),
      { maxKeysetPages: 2 }
    );
    await assert.rejects(
      () => maxPagesRepo.fetchListingRecords!({ limit: 1500 }),
      /rate\.products keyset pagination exceeded MAX_PAGES \(2\)/
    );
    assert.equal(page, 2);

    const oversizedRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(() => ({
        data: [
          { id: makeUuid('44440000', 1), cluster_id: MASTER_1 },
          { id: makeUuid('44440000', 2), cluster_id: MASTER_1 },
          { id: makeUuid('44440000', 3), cluster_id: MASTER_1 },
        ],
        error: null,
        status: 200,
      }))
    );
    await assert.rejects(
      () => oversizedRepo.fetchListingRecords!({ limit: 2 }),
      /more rows \(3\) than allowed \(2\)/
    );

    const nonAdvancingAfterRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(() => ({
        data: [{ id: PROD_1, cluster_id: MASTER_1 }],
        error: null,
        status: 200,
      }))
    );
    await assert.rejects(
      () => nonAdvancingAfterRepo.fetchListingRecords!({ limit: 5, afterProductId: PROD_2 }),
      /cursor did not advance monotonically/
    );
  }

  // 4. fetchListingRecords top-up rate.master_products scan (Loop 4): MAX_PAGES, oversized, backwards/<= afterMasterId.
  {
    let topUpPage = 0;
    const maxPagesRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'products') {
          return { data: [], error: null, status: 200 };
        }
        topUpPage += 1;
        // Return 500 already-emitted or valid masters across 2 pages while limit=1500
        return {
          data: makeFullPage('22220000', topUpPage, () => ({
            item_id: null,
            name: 'M',
            description: null,
            specifications: null,
            entity_type: 'product',
          })),
          error: null,
          status: 200,
        };
      }),
      { maxKeysetPages: 2 }
    );
    await assert.rejects(
      () => maxPagesRepo.fetchListingRecords!({ limit: 1500 }),
      /rate\.master_products keyset pagination exceeded MAX_PAGES \(2\)/
    );
    assert.equal(topUpPage, 2);

    const oversizedTopUpRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'products') return { data: [], error: null, status: 200 };
        return {
          data: Array.from({ length: 501 }, (_, i) => ({
            id: makeUuid('22220000', i + 1),
            item_id: null,
            name: 'M',
            description: null,
            specifications: null,
            entity_type: 'product',
          })),
          error: null,
          status: 200,
        };
      })
    );
    await assert.rejects(
      () => oversizedTopUpRepo.fetchListingRecords!({ limit: 1000 }),
      /more rows \(501\) than allowed \(500\)/
    );

    const backwardsTopUpRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'products') return { data: [], error: null, status: 200 };
        return {
          data: [
            { id: MASTER_1, item_id: null, name: 'M1', description: null, specifications: null },
          ],
          error: null,
          status: 200,
        };
      })
    );
    await assert.rejects(
      () => backwardsTopUpRepo.fetchListingRecords!({ limit: 5, afterMasterId: MASTER_2 }),
      /cursor did not advance monotonically/
    );
  }

  // 5. upsertCertifications master-anchored pre-check (Loop 5): MAX_PAGES, oversized, backwards cursor.
  {
    let certPage = 0;
    const maxPagesRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        certPage += 1;
        return {
          data: makeFullPage('50000000', certPage, seq => ({
            master_product_id: MASTER_1,
            item_id: ITEM_1,
            cert_type: 'vn_attp_dksp',
            cert_number: `CERT-${seq}`,
          })),
          error: null,
          status: 200,
        };
      }),
      { maxKeysetPages: 2 }
    );
    await assert.rejects(
      () => maxPagesRepo.upsertCertifications([makeCertRow()]),
      /rate\.product_certifications pre-check exceeded MAX_PAGES \(2\)/
    );
    assert.equal(certPage, 2);

    const oversizedRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        return {
          data: Array.from({ length: 501 }, (_, i) => ({
            id: makeUuid('50000000', i + 1),
            master_product_id: MASTER_1,
            item_id: ITEM_1,
            cert_type: 'vn_attp_dksp',
            cert_number: `CERT-${i}`,
          })),
          error: null,
          status: 200,
        };
      })
    );
    await assert.rejects(
      () => oversizedRepo.upsertCertifications([makeCertRow()]),
      /more rows \(501\) than allowed \(500\)/
    );

    let step = 0;
    const backwardsRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        step += 1;
        return {
          data:
            step === 1
              ? makeFullPage('50000000', 2, seq => ({
                  master_product_id: MASTER_1,
                  item_id: ITEM_1,
                  cert_type: 'vn_attp_dksp',
                  cert_number: `CERT-${seq}`,
                }))
              : [
                  {
                    id: makeUuid('50000000', 1),
                    master_product_id: MASTER_1,
                    item_id: ITEM_1,
                    cert_type: 'vn_attp_dksp',
                    cert_number: 'CERT-BACK',
                  },
                ],
          error: null,
          status: 200,
        };
      })
    );
    await assert.rejects(
      () => backwardsRepo.upsertCertifications([makeCertRow()]),
      /cursor did not advance monotonically/
    );
  }

  // 6. upsertCertifications item-anchored pre-check (Loop 6): MAX_PAGES, oversized, backwards cursor.
  {
    let itemCertPage = 0;
    const maxPagesRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        itemCertPage += 1;
        return {
          data: makeFullPage('60000000', itemCertPage, seq => ({
            master_product_id: null,
            item_id: ITEM_1,
            cert_type: 'vn_attp_dksp',
            cert_number: `ICERT-${seq}`,
          })),
          error: null,
          status: 200,
        };
      }),
      { maxKeysetPages: 2 }
    );
    await assert.rejects(
      () => maxPagesRepo.upsertCertifications([makeCertRow({ master_product_id: null })]),
      /item-anchored rate\.product_certifications pre-check exceeded MAX_PAGES \(2\)/
    );
    assert.equal(itemCertPage, 2);

    const oversizedRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        return {
          data: Array.from({ length: 501 }, (_, i) => ({
            id: makeUuid('60000000', i + 1),
            master_product_id: null,
            item_id: ITEM_1,
            cert_type: 'vn_attp_dksp',
            cert_number: `ICERT-${i}`,
          })),
          error: null,
          status: 200,
        };
      })
    );
    await assert.rejects(
      () => oversizedRepo.upsertCertifications([makeCertRow({ master_product_id: null })]),
      /more rows \(501\) than allowed \(500\)/
    );

    let step = 0;
    const backwardsRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        step += 1;
        return {
          data:
            step === 1
              ? makeFullPage('60000000', 2, seq => ({
                  master_product_id: null,
                  item_id: ITEM_1,
                  cert_type: 'vn_attp_dksp',
                  cert_number: `ICERT-${seq}`,
                }))
              : [
                  {
                    id: makeUuid('60000000', 1),
                    master_product_id: null,
                    item_id: ITEM_1,
                    cert_type: 'vn_attp_dksp',
                    cert_number: 'ICERT-BACK',
                  },
                ],
          error: null,
          status: 200,
        };
      })
    );
    await assert.rejects(
      () => backwardsRepo.upsertCertifications([makeCertRow({ master_product_id: null })]),
      /cursor did not advance monotonically/
    );
  }
});

test('validates returned write rows (id / master_product_id plain records, uniqueness, and length <= attempted)', async () => {
  // 1. upsertIdentifiers: length > sanitizedRows.length, missing/invalid/duplicate/throwing id.
  const badIdentifierReturns: ReadonlyArray<readonly [unknown, RegExp]> = [
    [[{ id: 'id-1' }, { id: 'id-2' }], /more rows \(2\) than allowed \(1\)/],
    [[{}], /invalid id/],
    [[{ id: '' }], /invalid id/],
    [[{ id: '   ' }], /invalid id/],
    [[{ id: 123 }], /invalid id/],
    [[{ id: 'bad\u0000id' }], /invalid id/],
    [[withThrowingGetter({}, 'id')], /row "id" getter threw/],
    [[withWriteOnlyAccessor({}, 'id')], /row "id" is a write-only accessor/],
  ];
  for (const [data, pattern] of badIdentifierReturns) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_identifiers' && ctx.op === 'select-page') {
          return { data: [], error: null, status: 200 };
        }
        return { data, error: null, status: 201 };
      })
    );
    await assert.rejects(() => repo.upsertIdentifiers([makeIdentifierRow()]), pattern);
  }

  // Duplicate returned IDs across a 2-row identifier upsert fail closed.
  const dupIdRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'master_products') {
        return { data: [{ id: MASTER_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'items') {
        return { data: [{ id: ITEM_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'product_identifiers' && ctx.op === 'select-page') {
        return { data: [], error: null, status: 200 };
      }
      return { data: [{ id: 'dup-id' }, { id: 'dup-id' }], error: null, status: 201 };
    })
  );
  await assert.rejects(
    () =>
      dupIdRepo.upsertIdentifiers([
        makeIdentifierRow({
          identifier_type: 'market_code',
          identifier_value: 'VN/A',
          normalized_value: 'VN/A',
        }),
        makeIdentifierRow({
          identifier_type: 'brand_mpn',
          identifier_value: 'MPN-1',
          normalized_value: 'MPN-1',
        }),
      ]),
    /duplicate id/
  );

  // 2. upsertCertifications: bulk > missingRows.length, invalid id, and 23505 fallback > 1 row.
  const badCertBulkRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'master_products') {
        return { data: [{ id: MASTER_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'items') {
        return { data: [{ id: ITEM_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'product_certifications' && ctx.op === 'select-page') {
        return { data: [], error: null, status: 200 };
      }
      return { data: [{ id: 'c-1' }, { id: 'c-2' }], error: null, status: 201 };
    })
  );
  await assert.rejects(
    () => badCertBulkRepo.upsertCertifications([makeCertRow()]),
    /more rows \(2\) than allowed \(1\)/
  );

  let certStep = 0;
  const badCertFallbackRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'master_products') {
        return { data: [{ id: MASTER_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'items') {
        return { data: [{ id: ITEM_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'product_certifications' && ctx.op === 'select-page') {
        return { data: [], error: null, status: 200 };
      }
      certStep += 1;
      if (certStep === 1) {
        return {
          data: null,
          error: { code: '23505', message: 'duplicate key value violates unique constraint' },
          status: 409,
        };
      }
      return { data: [{ id: 'c-1' }, { id: 'c-2' }], error: null, status: 201 };
    })
  );
  await assert.rejects(
    () => badCertFallbackRepo.upsertCertifications([makeCertRow()]),
    /more rows \(2\) than allowed \(1\)/
  );

  // 3. upsertOriginProfiles: length > sanitizedRows.length, invalid UUID, unexpected master_product_id, duplicate master_product_id.
  const badProfileReturns: ReadonlyArray<readonly [unknown, RegExp]> = [
    [
      [{ master_product_id: MASTER_1 }, { master_product_id: MASTER_2 }],
      /more rows \(2\) than allowed \(1\)/,
    ],
    [[{ master_product_id: 'not-a-uuid' }], /invalid master_product_id/],
    [[{ master_product_id: MASTER_2 }], /unexpected master_product_id/],
    [[{}], /invalid master_product_id/],
    [[withThrowingGetter({}, 'master_product_id')], /row "master_product_id" getter threw/],
  ];
  for (const [data, pattern] of badProfileReturns) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products') {
          return { data: [{ id: MASTER_1, entity_type: 'product' }], error: null, status: 200 };
        }
        return { data, error: null, status: 201 };
      })
    );
    await assert.rejects(() => repo.upsertOriginProfiles([makeOriginProfileRow()]), pattern);
  }

  const dupProfileRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'master_products') {
        return {
          data: [
            { id: MASTER_1, entity_type: 'product' },
            { id: MASTER_2, entity_type: 'product' },
          ],
          error: null,
          status: 200,
        };
      }
      return {
        data: [{ master_product_id: MASTER_1 }, { master_product_id: MASTER_1 }],
        error: null,
        status: 201,
      };
    })
  );
  await assert.rejects(
    () =>
      dupProfileRepo.upsertOriginProfiles([
        makeOriginProfileRow({ master_product_id: MASTER_1 }),
        makeOriginProfileRow({ master_product_id: MASTER_2 }),
      ]),
    /duplicate master_product_id/
  );
});

test('createDefaultSupabaseRepository validates env vars strictly (control chars, whitespace, lone surrogates) and isolates created client envelopes', async () => {
  const VALID_URL = 'https://example.supabase.co';
  const VALID_SECRET = 'sb_secret_test_token_value';

  // 1. Happy path with DI env + createClientImpl.
  let capturedArgs: readonly [string, string, unknown] | null = null;
  const repo = await createDefaultSupabaseRepository({
    apply: true,
    env: {
      SUPABASE_URL: VALID_URL,
      SUPABASE_SECRET_KEY: VALID_SECRET,
    },
    createClientImpl(url, key, opts) {
      capturedArgs = [url, key, opts];
      return makeFlexibleRateClient(() => ({ data: [], error: null, status: 200 }));
    },
  });
  assert.deepEqual(capturedArgs, [VALID_URL, VALID_SECRET, { auth: { persistSession: false } }]);
  const emptyRes = await repo.fetchListingRecords!({ limit: 5 });
  assert.deepEqual(emptyRes.records, []);

  // 2. Rejects control chars, leading/trailing/internal/Unicode whitespace, and lone surrogates in URL and secret/service_role keys.
  const badValues: readonly string[] = [
    ' https://example.supabase.co',
    'https://example.supabase.co ',
    'https://example.supabase.co\n',
    'https://example.supabase.co\r',
    'https://example.supabase.co\t',
    'https://example.supabase.co\u0000',
    'https://example.supabase.co\u00A0',
    'https://example.supabase.co\uD800',
    'https://example.supabase.co\uDC00',
    '   ',
  ];
  for (const badUrl of badValues) {
    await assert.rejects(
      () =>
        createDefaultSupabaseRepository({
          apply: true,
          env: {
            SUPABASE_URL: badUrl,
            NEXT_PUBLIC_SUPABASE_URL: VALID_URL, // Must NOT silently fall back past malformed SUPABASE_URL!
            SUPABASE_SECRET_KEY: VALID_SECRET,
          },
          createClientImpl() {
            throw new Error('should not be called');
          },
        }),
      /Invalid SUPABASE_URL/
    );
  }

  const badKeys: readonly string[] = [
    ` ${VALID_SECRET}`,
    `${VALID_SECRET} `,
    'sb secret token',
    `${VALID_SECRET}\n`,
    `${VALID_SECRET}\r`,
    `${VALID_SECRET}\t`,
    `${VALID_SECRET}\u0000`,
    `${VALID_SECRET}\u00A0`,
    `${VALID_SECRET}\uD800`,
    `${VALID_SECRET}\uDC00`,
    '   ',
  ];
  for (const badKey of badKeys) {
    await assert.rejects(
      () =>
        createDefaultSupabaseRepository({
          apply: true,
          env: {
            SUPABASE_URL: VALID_URL,
            SUPABASE_SECRET_KEY: badKey,
            SUPABASE_SERVICE_ROLE_KEY: VALID_SECRET, // Must NOT silently fall back!
          },
          createClientImpl() {
            throw new Error('should not be called');
          },
        }),
      /Invalid SUPABASE_SECRET_KEY/
    );

    await assert.rejects(
      () =>
        createDefaultSupabaseRepository({
          apply: true,
          env: {
            SUPABASE_URL: VALID_URL,
            SUPABASE_SERVICE_ROLE_KEY: badKey,
          },
          createClientImpl() {
            throw new Error('should not be called');
          },
        }),
      /Invalid SUPABASE_SERVICE_ROLE_KEY/
    );
  }

  // 3. apply=true refuses anon-only env; apply=false allows anon key.
  await assert.rejects(
    () =>
      createDefaultSupabaseRepository({
        apply: true,
        env: {
          SUPABASE_URL: VALID_URL,
          SUPABASE_ANON_KEY: 'anon_valid_key',
        },
        createClientImpl() {
          throw new Error('should not be called');
        },
      }),
    /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
  );

  const readOnlyRepo = await createDefaultSupabaseRepository({
    apply: false,
    env: {
      SUPABASE_URL: VALID_URL,
      SUPABASE_ANON_KEY: 'anon_valid_key',
    },
    createClientImpl: () => makeFlexibleRateClient(() => ({ data: [], error: null, status: 200 })),
  });
  assert.ok(readOnlyRepo.fetchListingRecords);

  // 4. Rejects hostile options/env/createClientImpl and validates created client envelope without raw getter throws.
  await assert.rejects(
    () => createDefaultSupabaseRepository(null as unknown as { apply: boolean }),
    /options must be a plain object/
  );
  await assert.rejects(
    () =>
      createDefaultSupabaseRepository({
        apply: true,
        env: withThrowingGetter({}, 'SUPABASE_URL') as unknown as Record<string, string>,
      }),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Invalid SUPABASE_URL: environment property getter threw/);
      assert.ok(!err.message.includes('secret-leak@example.vn'));
      return true;
    }
  );
  await assert.rejects(
    () =>
      createDefaultSupabaseRepository({
        apply: true,
        env: withWriteOnlyAccessor({}, 'SUPABASE_SECRET_KEY') as unknown as Record<string, string>,
      }),
    /Invalid SUPABASE_SECRET_KEY: environment property is a write-only accessor/
  );

  // Created client envelope failures (no raw getter throws, no secret key leaks).
  const badCreatedClients: ReadonlyArray<readonly [string, () => unknown, RegExp]> = [
    ['null client', () => null, /requires a valid SupabaseClient/],
    ['array client', () => [], /requires a valid SupabaseClient/],
    ['revoked Proxy client', () => makeRevokedProxy(), /inaccessible SupabaseClient/],
    ['missing schema method', () => ({ from() {} }), /missing \.schema\(\) method/],
    [
      'throwing schema getter',
      () => withThrowingGetter({}, 'schema'),
      /schema property getter threw/,
    ],
    [
      'write-only schema setter',
      () => withWriteOnlyAccessor({}, 'schema'),
      /schema property getter threw/,
    ],
    [
      'schema("rate") returns null',
      () => ({ schema: () => null }),
      /requires a valid SupabaseClient/,
    ],
    [
      'schema("rate") returns throwing from getter',
      () => ({ schema: () => withThrowingGetter({}, 'from') }),
      /from property getter threw/,
    ],
    [
      'schema("rate") returns write-only from setter',
      () => ({ schema: () => withWriteOnlyAccessor({}, 'from') }),
      /from property getter threw/,
    ],
    [
      'schema("rate") returns missing from',
      () => ({ schema: () => ({}) }),
      /must expose a \.from\(\) method/,
    ],
    [
      'createClientImpl throws with secret key',
      () => {
        throw new Error(`boom with ${VALID_SECRET}`);
      },
      /Failed to create Supabase client: boom with <redacted>/,
    ],
  ];

  for (const [label, factory, pattern] of badCreatedClients) {
    await assert.rejects(
      () =>
        createDefaultSupabaseRepository({
          apply: true,
          env: {
            SUPABASE_URL: VALID_URL,
            SUPABASE_SECRET_KEY: VALID_SECRET,
          },
          createClientImpl: factory,
        }),
      err => {
        assert.ok(err instanceof Error, `Expected Error for ${label}`);
        assert.match(err.message, pattern, `Mismatch for ${label}: ${err.message}`);
        assert.ok(
          !err.message.includes('secret-leak@example.vn'),
          `Leaked getter secret for ${label}`
        );
        assert.ok(!err.message.includes(VALID_SECRET), `Leaked SUPABASE_SECRET_KEY for ${label}`);
        return true;
      }
    );
  }

  // Secret keys containing 8+ digits or straddling the 300-char truncation boundary
  // must be stripped from raw errors BEFORE digit redaction / truncation.
  const digitHeavySecret = 'sb_secret_123456789012_alpha_tail';
  for (const mode of ['createClient', 'schema'] as const) {
    for (const rawMsg of [
      `factory failed with key ${digitHeavySecret} end`,
      `${'x'.repeat(290)}${digitHeavySecret}after`,
    ]) {
      await assert.rejects(
        () =>
          createDefaultSupabaseRepository({
            apply: true,
            env: {
              SUPABASE_URL: VALID_URL,
              SUPABASE_SECRET_KEY: digitHeavySecret,
            },
            createClientImpl() {
              if (mode === 'createClient') {
                throw new Error(rawMsg);
              }
              return {
                schema() {
                  throw new Error(rawMsg);
                },
              };
            },
          }),
        err => {
          assert.ok(err instanceof Error);
          assert.ok(!err.message.includes('sb_secret_'));
          assert.ok(!err.message.includes('123456789012'));
          assert.ok(!err.message.includes('alpha_tail'));
          assert.match(err.message, /<redacted>/);
          return true;
        }
      );
    }
  }

  // Direct createSupabaseOriginBackfillRepository also rejects throwing schema/from getters safely.
  assert.throws(
    () =>
      createSupabaseOriginBackfillRepository(
        withThrowingGetter({}, 'schema') as unknown as SupabaseClient
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /schema property getter threw/);
      assert.ok(!err.message.includes('secret-leak@example.vn'));
      return true;
    }
  );
  assert.throws(
    () =>
      createSupabaseOriginBackfillRepository(
        withThrowingGetter({}, 'from') as unknown as SupabaseClient
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /from property getter threw/);
      assert.ok(!err.message.includes('secret-leak@example.vn'));
      return true;
    }
  );
});
