import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  OriginBackfillExecutionError,
  createSupabaseOriginBackfillRepository,
  runOriginBackfill,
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

function withThrowingGetter(
  target: Record<string, unknown>,
  prop: 'error' | 'status' | 'data',
  secretMessage = 'secret-owner@example.vn 490154203237518 raw getter exploded'
): Record<string, unknown> {
  Object.defineProperty(target, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(secretMessage);
    },
  });
  return target;
}

function makeHostileProxy(): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        throw new Error('secret-proxy-trap-error@example.vn 0912345678');
      },
      getOwnPropertyDescriptor() {
        throw new Error('secret-proxy-desc-error@example.vn 0912345678');
      },
    }
  );
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable([], {});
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
  readonly payload?: unknown;
  readonly callIndex: number;
}

function makeFlexibleRateClient(handler: (ctx: MockQueryContext) => unknown): SupabaseClient {
  let callIndex = 0;
  const rateClient = {
    from(table: string) {
      return {
        upsert(payload: unknown) {
          return {
            select(selectCols?: string) {
              callIndex += 1;
              return Promise.resolve(
                handler({ table, op: 'upsert', selectCols, payload, callIndex })
              );
            },
          };
        },
        insert(payload: unknown) {
          return {
            select(selectCols?: string) {
              callIndex += 1;
              return Promise.resolve(
                handler({ table, op: 'insert', selectCols, payload, callIndex })
              );
            },
          };
        },
        select(selectCols?: string) {
          const state: {
            inCol?: string;
            inVals?: string[];
            isNullCol?: string;
            gtId?: string;
            hasEqOrNot?: boolean;
          } = {};
          const builder = {
            eq() {
              state.hasEqOrNot = true;
              return builder;
            },
            not() {
              state.hasEqOrNot = true;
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
              // Terminal `.in()` calls in backfill-origin-records.ts are `items` and `master_products`.
              if (table === 'items' || table === 'master_products') {
                callIndex += 1;
                return Promise.resolve(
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
            limit() {
              callIndex += 1;
              return Promise.resolve(
                handler({
                  table,
                  op: 'select-page',
                  selectCols,
                  inCol: state.inCol,
                  inVals: state.inVals,
                  isNullCol: state.isNullCol,
                  gtId: state.gtId,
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

const FAILING_HTTP_STATUSES = [
  0, -0, -1, 100, 199, 204, 300, 304, 400, 401, 403, 404, 409, 429, 500, 502, 503, 504,
] as const;

const INVALID_HTTP_STATUSES: ReadonlyArray<readonly [unknown, RegExp]> = [
  [Number.NaN, /invalid HTTP status \(NaN\)/],
  [Number.POSITIVE_INFINITY, /invalid HTTP status \(Infinity\)/],
  [Number.NEGATIVE_INFINITY, /invalid HTTP status \(-Infinity\)/],
  [200.5, /invalid HTTP status \(200\.5\)/],
  [null, /invalid HTTP status \(null\)/],
  ['200', /invalid HTTP status \(string\)/],
  ['503', /invalid HTTP status \(string\)/],
  [true, /invalid HTTP status \(boolean\)/],
  [{}, /invalid HTTP status \(object\)/],
  [Symbol('status'), /invalid HTTP status \(symbol\)/],
];

const MALFORMED_NON_OBJECT_RESPONSES: ReadonlyArray<unknown> = [
  null,
  undefined,
  'ok',
  200,
  true,
  [],
  [{ id: MASTER_1 }],
];

const NON_ARRAY_DATA_VALUES: ReadonlyArray<readonly [unknown, RegExp]> = [
  [null, /non-array data \(null\)/],
  [undefined, /non-array data \(undefined\)/],
  [{}, /non-array data \(object\)/],
  ['[]', /non-array data \(string\)/],
  [123, /non-array data \(number\)/],
  [true, /non-array data \(boolean\)/],
];

test('resolveValidItemIds fails closed across bad status, invalid status, malformed response, throwing getters, and non-array data without stripping item_id', async () => {
  let upsertCalled = false;
  const runWithItemsResponse = async (itemsResponse: unknown) => {
    upsertCalled = false;
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products' && ctx.op === 'select-in') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_identifiers' && ctx.op === 'select-page') {
          return { data: [], error: null, status: 200 };
        }
        if (ctx.table === 'items' && ctx.op === 'select-in') {
          return itemsResponse;
        }
        if (ctx.table === 'product_identifiers' && ctx.op === 'upsert') {
          upsertCalled = true;
          return { data: [{ id: 'id-1' }], error: null, status: 201 };
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );
    return repo.upsertIdentifiers([makeIdentifierRow()]);
  };

  for (const status of FAILING_HTTP_STATUSES) {
    const expectedStatus = Object.is(status, -0) ? 0 : status;
    await assert.rejects(
      () => runWithItemsResponse({ data: [], error: null, status }),
      new RegExp(`rate\\.items: PostgREST returned HTTP status ${expectedStatus}\\b`)
    );
    assert.equal(upsertCalled, false);
  }

  for (const [badStatus, pattern] of INVALID_HTTP_STATUSES) {
    await assert.rejects(
      () => runWithItemsResponse({ data: [], error: null, status: badStatus }),
      pattern
    );
    assert.equal(upsertCalled, false);
  }

  for (const badResponse of MALFORMED_NON_OBJECT_RESPONSES) {
    await assert.rejects(() => runWithItemsResponse(badResponse), /malformed response/);
    assert.equal(upsertCalled, false);
  }

  for (const [badData, pattern] of NON_ARRAY_DATA_VALUES) {
    await assert.rejects(
      () => runWithItemsResponse({ data: badData, error: null, status: 200 }),
      pattern
    );
    assert.equal(upsertCalled, false);
  }

  for (const prop of ['error', 'status', 'data'] as const) {
    const throwingObj = withThrowingGetter({ data: [], error: null, status: 200 }, prop);
    await assert.rejects(
      () => runWithItemsResponse(throwingObj),
      err => {
        assert.ok(err instanceof Error);
        assert.match(
          err.message,
          new RegExp(`rate\\.items: PostgREST response ${prop} getter threw`)
        );
        assert.ok(!err.message.includes('secret-owner@example.vn'));
        assert.ok(!err.message.includes('490154203237518'));
        assert.ok(!err.message.includes('raw getter exploded'));
        return true;
      }
    );
    assert.equal(upsertCalled, false);
  }

  await assert.rejects(
    () => runWithItemsResponse(makeHostileProxy()),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /rate\.items: PostgREST response error getter threw/);
      assert.ok(!err.message.includes('secret-proxy-'));
      assert.ok(!err.message.includes('0912345678'));
      return true;
    }
  );
  assert.equal(upsertCalled, false);

  await assert.rejects(
    () => runWithItemsResponse({ data: makeRevokedProxy(), error: null, status: 200 }),
    /rate\.items: PostgREST response data validation threw/
  );
  assert.equal(upsertCalled, false);
});

test('resolveValidMasterProductIds fails closed instead of silently dropping rows as orphaned', async () => {
  const cases: Array<unknown> = [
    { data: null, error: null, status: 503 },
    { data: [], error: null, status: 429 },
    { data: [], error: null, status: 204 },
    { data: [], error: null, status: 0 },
    { data: [], error: null, status: Number.NaN },
    { data: null, error: null, status: 200 },
    { data: { id: MASTER_1 }, error: null, status: 200 },
    null,
    withThrowingGetter({ data: [], error: null }, 'status'),
  ];

  for (const badResponse of cases) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products' && ctx.op === 'select-in') {
          return badResponse;
        }
        throw new Error(
          `Should not proceed past master_products validation: ${ctx.table} ${ctx.op}`
        );
      })
    );

    await assert.rejects(
      () => repo.upsertIdentifiers([makeIdentifierRow()]),
      /rate\.master_products: PostgREST/
    );
    await assert.rejects(
      () => repo.upsertCertifications([makeCertRow()]),
      /rate\.master_products: PostgREST/
    );
    await assert.rejects(
      () => repo.upsertOriginProfiles([makeOriginProfileRow()]),
      /rate\.master_products: PostgREST/
    );
  }
});

test('resolveExistingGtinOwners fails closed (including mid-pagination) and never bypasses GTIN conflict detection', async () => {
  const badResponses: Array<unknown> = [
    { data: null, error: null, status: 503 },
    { data: [], error: null, status: 429 },
    { data: [], error: null, status: 204 },
    { data: [], error: null, status: 0 },
    { data: [], error: null, status: 200.5 },
    { data: null, error: null, status: 200 },
    { data: {}, error: null, status: 200 },
    withThrowingGetter({ data: [], error: null }, 'data'),
    undefined,
  ];

  for (const badResponse of badResponses) {
    let upsertCalled = false;
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products' && ctx.op === 'select-in') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_identifiers' && ctx.op === 'select-page') {
          return badResponse;
        }
        if (ctx.table === 'product_identifiers' && ctx.op === 'upsert') {
          upsertCalled = true;
          return { data: [{ id: 'id-1' }], error: null, status: 201 };
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );

    await assert.rejects(
      () => repo.upsertIdentifiers([makeIdentifierRow({ item_id: null })]),
      /Failed to pre-check existing GTINs in rate\.product_identifiers: PostgREST/
    );
    assert.equal(upsertCalled, false);
  }

  // Mid-pagination failure on page 2 (after 500-row page 1) must reject and skip upsert.
  let pageCount = 0;
  let upsertCalledMidPage = false;
  const midPageRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'master_products' && ctx.op === 'select-in') {
        return { data: [{ id: MASTER_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'product_identifiers' && ctx.op === 'select-page') {
        pageCount += 1;
        if (pageCount === 1) {
          const fullPage = Array.from({ length: 500 }, (_, idx) => ({
            id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
            master_product_id: MASTER_1,
            identifier_type: 'ean13',
            normalized_value: '8934588012112',
          }));
          return { data: fullPage, error: null, status: 200 };
        }
        return { data: null, error: null, status: 429 };
      }
      if (ctx.table === 'product_identifiers' && ctx.op === 'upsert') {
        upsertCalledMidPage = true;
        return { data: [{ id: 'id-1' }], error: null, status: 201 };
      }
      throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
    })
  );

  await assert.rejects(
    () => midPageRepo.upsertIdentifiers([makeIdentifierRow({ item_id: null })]),
    /Failed to pre-check existing GTINs in rate\.product_identifiers: PostgREST returned HTTP status 429/
  );
  assert.equal(pageCount, 2);
  assert.equal(upsertCalledMidPage, false);
});

test('fetchListingRecords and fetchCrawledProductsForMasters fail closed at every query stage', async () => {
  const badResponses: Array<unknown> = [
    { data: null, error: null, status: 503 },
    { data: [], error: null, status: 429 },
    { data: [], error: null, status: 204 },
    { data: [], error: null, status: 0 },
    { data: null, error: null, status: 200 },
    { data: 'invalid', error: null, status: 200 },
    withThrowingGetter({ data: [], error: null }, 'status'),
    null,
  ];

  // Stage 1: primary rate.products scan
  for (const badResponse of badResponses) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'products' && ctx.op === 'select-page') {
          return badResponse;
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => repo.fetchListingRecords!({ limit: 5 }),
      /Failed to read rate\.products for origin backfill: PostgREST/
    );
  }

  // Stage 2: rate.master_products .in() hydration for fetched products
  for (const badResponse of badResponses) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'products' && ctx.op === 'select-page' && !ctx.inVals) {
          return {
            data: [
              {
                id: PROD_1,
                cluster_id: MASTER_1,
                item_id: null,
                title: 'Sample',
                description: null,
                attributes: [],
                url: null,
              },
            ],
            error: null,
            status: 200,
          };
        }
        if (ctx.table === 'master_products' && ctx.op === 'select-in') {
          return badResponse;
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => repo.fetchListingRecords!({ limit: 5 }),
      /Failed to read rate\.master_products for origin backfill: PostgREST/
    );
  }

  // Stage 3: fetchCrawledProductsForMasters sibling hydration
  for (const badResponse of badResponses) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'products' && ctx.op === 'select-page' && !ctx.inVals) {
          return {
            data: [
              {
                id: PROD_1,
                cluster_id: MASTER_1,
                item_id: null,
                title: 'Sample',
                description: null,
                attributes: [],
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
                name: 'Master 1',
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
          return badResponse;
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => repo.fetchListingRecords!({ limit: 5 }),
      /Failed to read sibling rate\.products for origin backfill: PostgREST/
    );
  }

  // Stage 4: rate.master_products top-up keyset scan
  for (const badResponse of badResponses) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'products' && ctx.op === 'select-page') {
          return { data: [], error: null, status: 200 };
        }
        if (ctx.table === 'master_products' && ctx.op === 'select-page') {
          return badResponse;
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => repo.fetchListingRecords!({ limit: 5 }),
      /Failed to page rate\.master_products for origin backfill: PostgREST/
    );
  }

  // Stage 5: fetchCrawledProductsForMasters during top-up master sibling hydration
  const topUpSiblingRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'products' && ctx.op === 'select-page' && !ctx.inVals) {
        return { data: [], error: null, status: 200 };
      }
      if (ctx.table === 'master_products' && ctx.op === 'select-page') {
        return {
          data: [
            {
              id: MASTER_2,
              item_id: null,
              name: 'Master 2',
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
        return { data: null, error: null, status: 204 };
      }
      throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
    })
  );
  await assert.rejects(
    () => topUpSiblingRepo.fetchListingRecords!({ limit: 5 }),
    /Failed to read sibling rate\.products for origin backfill: PostgREST returned HTTP status 204/
  );

  // Mid-scan page 2 failure on primary rate.products scan must throw instead of truncating.
  let productScanCall = 0;
  const midScanRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'products' && ctx.op === 'select-page') {
        productScanCall += 1;
        if (productScanCall === 1) {
          const fullPage = Array.from({ length: 500 }, (_, idx) => ({
            id: `44444444-4444-4444-8444-${String(idx + 1).padStart(12, '0')}`,
            cluster_id: MASTER_1,
            item_id: null,
            title: `P-${idx}`,
            description: null,
            attributes: [],
            url: null,
          }));
          return { data: fullPage, error: null, status: 200 };
        }
        return { data: null, error: null, status: 503 };
      }
      throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
    })
  );
  await assert.rejects(
    () => midScanRepo.fetchListingRecords!({ limit: 600 }),
    /Failed to read rate\.products for origin backfill: PostgREST returned HTTP status 503/
  );
  assert.equal(productScanCall, 2);
});

test('upsertIdentifiers fails closed on bad status, invalid status, non-array data, and throwing getters instead of miscounting inserted=0', async () => {
  const badResponses: Array<unknown> = [
    { data: null, error: null, status: 204 },
    { data: null, error: null, status: 429 },
    { data: [], error: null, status: 503 },
    { data: [], error: null, status: 0 },
    { data: [], error: null, status: '201' },
    { data: null, error: null, status: 201 },
    { data: { id: 'single-row' }, error: null, status: 201 },
    withThrowingGetter({ data: [{ id: 'x' }], error: null }, 'data'),
    null,
  ];

  for (const badResponse of badResponses) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products' && ctx.op === 'select-in') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_identifiers' && ctx.op === 'select-page') {
          return { data: [], error: null, status: 200 };
        }
        if (ctx.table === 'items' && ctx.op === 'select-in') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_identifiers' && ctx.op === 'upsert') {
          return badResponse;
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );

    await assert.rejects(
      () => repo.upsertIdentifiers([makeIdentifierRow()]),
      /Failed to upsert rate\.product_identifiers chunk \(1 row\(s\)\): PostgREST/
    );
  }
});

test('upsertCertifications fails closed on master pre-check, item pre-check, bulk insert, and 23505 fallback while preserving real 23505 race recovery', async () => {
  // 1. Master-anchored pre-check bad status / non-array data
  for (const badResponse of [
    { data: null, error: null, status: 503 },
    { data: [], error: null, status: 204 },
    { data: null, error: null, status: 200 },
  ]) {
    let insertCalled = false;
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products' && ctx.op === 'select-in') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items' && ctx.op === 'select-in') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'select-page') {
          return badResponse;
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'insert') {
          insertCalled = true;
          return { data: [{ id: 'c-1' }], error: null, status: 201 };
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => repo.upsertCertifications([makeCertRow()]),
      /Failed to pre-check rate\.product_certifications: PostgREST/
    );
    assert.equal(insertCalled, false);
  }

  // 2. Item-anchored pre-check bad status / non-array data
  for (const badResponse of [
    { data: null, error: null, status: 429 },
    { data: [], error: null, status: 0 },
    { data: {}, error: null, status: 200 },
  ]) {
    let insertCalled = false;
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'items' && ctx.op === 'select-in') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        if (
          ctx.table === 'product_certifications' &&
          ctx.op === 'select-page' &&
          ctx.isNullCol === 'master_product_id'
        ) {
          return badResponse;
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'insert') {
          insertCalled = true;
          return { data: [{ id: 'c-1' }], error: null, status: 201 };
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => repo.upsertCertifications([makeCertRow({ master_product_id: null })]),
      /Failed to pre-check item-anchored rate\.product_certifications: PostgREST/
    );
    assert.equal(insertCalled, false);
  }

  // 3. Bulk insert error-less 409 / 204 / 503 / non-array data must NOT fall back to 23505 row loop
  for (const badResponse of [
    { data: null, error: null, status: 409 },
    { data: null, error: null, status: 204 },
    { data: [], error: null, status: 503 },
    { data: null, error: null, status: 201 },
    withThrowingGetter({ data: [{ id: 'c-1' }], error: null }, 'status'),
  ]) {
    let insertCalls = 0;
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products' && ctx.op === 'select-in') {
          return { data: [{ id: MASTER_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'items' && ctx.op === 'select-in') {
          return { data: [{ id: ITEM_1 }], error: null, status: 200 };
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'select-page') {
          return { data: [], error: null, status: 200 };
        }
        if (ctx.table === 'product_certifications' && ctx.op === 'insert') {
          insertCalls += 1;
          return badResponse;
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () =>
        repo.upsertCertifications([
          makeCertRow({ cert_number: '5432/2021/ĐKSP' }),
          makeCertRow({ cert_type: 'vn_cbmp', cert_number: '189456/22/CBMP-QLD' }),
        ]),
      /Failed to insert rate\.product_certifications chunk \(2 row\(s\)\): PostgREST/
    );
    assert.equal(insertCalls, 1);
  }

  // 4. Real 23505 error with status 409 + data: null triggers fallback; bad status in fallback fails closed.
  let fallbackStep = 0;
  const fallbackFailRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'master_products' && ctx.op === 'select-in') {
        return { data: [{ id: MASTER_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'items' && ctx.op === 'select-in') {
        return { data: [{ id: ITEM_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'product_certifications' && ctx.op === 'select-page') {
        return { data: [], error: null, status: 200 };
      }
      if (ctx.table === 'product_certifications' && ctx.op === 'insert') {
        fallbackStep += 1;
        if (fallbackStep === 1) {
          return {
            data: null,
            error: { code: '23505', message: 'duplicate key value violates unique constraint' },
            status: 409,
          };
        }
        if (fallbackStep === 2) {
          return {
            data: null,
            error: { code: '23505', message: 'duplicate key' },
            status: 409,
          };
        }
        return { data: null, error: null, status: 204 };
      }
      throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
    })
  );
  await assert.rejects(
    () =>
      fallbackFailRepo.upsertCertifications([
        makeCertRow({ cert_number: '5432/2021/ĐKSP' }),
        makeCertRow({ cert_type: 'vn_cbmp', cert_number: '189456/22/CBMP-QLD' }),
      ]),
    /Failed to insert rate\.product_certifications row during 23505 fallback: PostgREST returned HTTP status 204/
  );
  assert.equal(fallbackStep, 3);
});

test('upsertOriginProfiles fails closed on bad status / non-array data while preserving PGRST205 and 42P01 diagnostics', async () => {
  for (const badResponse of [
    { data: null, error: null, status: 404 },
    { data: null, error: null, status: 204 },
    { data: [], error: null, status: 429 },
    { data: [], error: null, status: 503 },
    { data: [], error: null, status: 0 },
    { data: null, error: null, status: 201 },
    { data: {}, error: null, status: 200 },
    withThrowingGetter({ data: [{ master_product_id: MASTER_1 }], error: null }, 'error'),
  ]) {
    const repo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(ctx => {
        if (ctx.table === 'master_products' && ctx.op === 'select-in') {
          return { data: [{ id: MASTER_1, entity_type: 'product' }], error: null, status: 200 };
        }
        if (ctx.table === 'product_origin_profiles' && ctx.op === 'upsert') {
          return badResponse;
        }
        throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
      })
    );
    await assert.rejects(
      () => repo.upsertOriginProfiles([makeOriginProfileRow()]),
      /Failed to upsert rate\.product_origin_profiles chunk \(1 row\(s\)\): PostgREST/
    );
  }

  // Real PGRST205 with status 404 and data: null preserves the migration diagnostic.
  const pgrst205Repo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'master_products' && ctx.op === 'select-in') {
        return { data: [{ id: MASTER_1, entity_type: 'product' }], error: null, status: 200 };
      }
      return {
        data: null,
        error: {
          code: 'PGRST205',
          message: "Could not find the table 'rate.product_origin_profiles' in the schema cache",
        },
        status: 404,
      };
    })
  );
  await assert.rejects(
    () => pgrst205Repo.upsertOriginProfiles([makeOriginProfileRow()]),
    /Table rate\.product_origin_profiles is unavailable \(PGRST205\): deploy migration DOS\/DOS\.Me#3059/
  );
});

test('redacts PII in huge numeric statuses / throwing error getters, ignores Object.prototype pollution, and integrates cleanly with real Supabase client', async () => {
  // 1. Huge 15-digit status (IMEI-shaped) is redacted even on direct repo calls.
  const imeiStatusRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(() => ({ data: [], error: null, status: 490154203237518 }))
  );
  await assert.rejects(
    () => imeiStatusRepo.fetchListingRecords!({ limit: 5 }),
    err => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes('490154203237518'));
      assert.match(err.message, /PostgREST returned HTTP status <redacted-digits>/);
      return true;
    }
  );

  // 2. Throwing `.message` getter on `error` object fails closed without leaking raw exception.
  const throwingErrorObj = {};
  Object.defineProperty(throwingErrorObj, 'message', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('leaked-email@example.vn 0912345678');
    },
  });
  const throwingErrMsgRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(() => ({ data: null, error: throwingErrorObj, status: 500 }))
  );
  await assert.rejects(
    () => throwingErrMsgRepo.fetchListingRecords!({ limit: 5 }),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /unknown Supabase error/);
      assert.ok(!err.message.includes('leaked-email@example.vn'));
      assert.ok(!err.message.includes('0912345678'));
      return true;
    }
  );

  // 3. Polluted Object.prototype.status / data / error must be ignored when own props are absent.
  const prevStatusDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'status');
  const prevDataDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'data');
  const prevErrorDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'error');
  try {
    Object.defineProperty(Object.prototype, 'status', {
      value: 503,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'data', {
      value: [],
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'error', {
      value: { message: 'polluted error' },
      configurable: true,
      writable: true,
    });

    // Omitted status & error with valid own data succeeds.
    const okRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(() => ({ data: [] }))
    );
    const okRes = await okRepo.fetchListingRecords!({ limit: 5 });
    assert.deepEqual(okRes.records, []);

    // Omitted own data MUST still fail closed despite Object.prototype.data = [].
    const missingDataRepo = createSupabaseOriginBackfillRepository(
      makeFlexibleRateClient(() => ({ error: null, status: 200 }))
    );
    await assert.rejects(
      () => missingDataRepo.fetchListingRecords!({ limit: 5 }),
      /PostgREST returned non-array data \(undefined\)/
    );
  } finally {
    for (const [key, prev] of [
      ['status', prevStatusDesc],
      ['data', prevDataDesc],
      ['error', prevErrorDesc],
    ] as const) {
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
  }

  // 4. Real @supabase/supabase-js client: 200/201/206 succeed, 204/429/non-array JSON fail closed.
  let fetchMode: 'ok' | '204' | '429' | 'non-array-json' = 'ok';
  let callStep = 0;
  const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: async () => {
        callStep += 1;
        if (fetchMode === '204') {
          return new Response(null, { status: 204 });
        }
        if (fetchMode === '429') {
          return new Response('', { status: 429 });
        }
        if (fetchMode === 'non-array-json') {
          return new Response(JSON.stringify({ unexpected: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (callStep === 1) {
          return new Response(JSON.stringify([{ id: MASTER_1, entity_type: 'product' }]), {
            status: 206,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([{ master_product_id: MASTER_1 }]), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  });

  const realRepo = createSupabaseOriginBackfillRepository(realClient);
  const realOk = await realRepo.upsertOriginProfiles([makeOriginProfileRow()]);
  assert.deepEqual(realOk, {
    attempted: 1,
    inserted: 1,
    skippedDuplicates: 0,
    skippedOrphaned: 0,
  });

  fetchMode = '204';
  await assert.rejects(
    () => realRepo.upsertOriginProfiles([makeOriginProfileRow()]),
    /PostgREST returned HTTP status 204/
  );

  fetchMode = '429';
  await assert.rejects(
    () => realRepo.fetchListingRecords!({ limit: 5 }),
    /Failed to read rate\.products for origin backfill:/
  );

  fetchMode = 'non-array-json';
  await assert.rejects(
    () => realRepo.fetchListingRecords!({ limit: 5 }),
    /PostgREST returned non-array data \(object\)/
  );

  // 5. End-to-end runOriginBackfill surfaces partial_failure cleanly with Zero-PII audit passed.
  const applyFailRepo = createSupabaseOriginBackfillRepository(
    makeFlexibleRateClient(ctx => {
      if (ctx.table === 'master_products' && ctx.op === 'select-in') {
        return { data: [{ id: MASTER_1 }], error: null, status: 200 };
      }
      if (ctx.table === 'product_identifiers' && ctx.op === 'select-page') {
        return { data: [], error: null, status: 200 };
      }
      if (ctx.table === 'product_identifiers' && ctx.op === 'upsert') {
        return { data: null, error: null, status: 204 };
      }
      throw new Error(`Unexpected query: ${ctx.table} ${ctx.op}`);
    })
  );
  await assert.rejects(
    () =>
      runOriginBackfill(
        [
          {
            id: PROD_2,
            master_product_id: MASTER_1,
            ean: '8934588012112',
          },
        ],
        { apply: true, repository: applyFailRepo }
      ),
    err => {
      assert.ok(err instanceof OriginBackfillExecutionError);
      assert.equal(err.partialReport.status, 'partial_failure');
      assert.equal(err.partialReport.failure?.table, 'product_identifiers');
      assert.match(err.partialReport.failure?.message ?? '', /PostgREST returned HTTP status 204/);
      assert.equal(err.partialReport.zero_pii_audit.passed, true);
      return true;
    }
  );
});
