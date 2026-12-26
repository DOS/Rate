import assert from 'node:assert/strict';
import test from 'node:test';
import { AiReviewAnalyzer } from '../ai-review-analyzer.js';
import {
  ArenaSpecSyncer,
  parseGsmArenaHtmlToSpecs,
  syncArenaSpecsToItem,
} from '../arena-spec-syncer.js';
import { loadAndScore, runReviewRiskBackfill } from '../jobs/backfill-review-risk.js';
import { loadAndScoreMerchant } from '../merchant-review-risk.js';
import type { RateSupabaseClient } from '../types.js';

const SECRET_TOKEN = 'SECRET_GETTER_TOKEN_WAVE130';

function withThrowingGetter<T extends object>(target: T, key: string, message = SECRET_TOKEN): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(message);
    },
  });
  return target;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function withPollutedStatus<T>(statusValue: unknown, fn: () => Promise<T>): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(proto, 'status');
  const prevDesc = Object.getOwnPropertyDescriptor(proto, 'status');
  Object.defineProperty(proto, 'status', {
    value: statusValue,
    configurable: true,
    writable: true,
  });
  return fn().finally(() => {
    if (hadOwn && prevDesc) {
      Object.defineProperty(proto, 'status', prevDesc);
    } else {
      delete proto.status;
    }
  });
}

const INVALID_HTTP_STATUS_CASES: ReadonlyArray<{
  label: string;
  status: unknown;
  pattern: RegExp;
}> = [
  { label: '0', status: 0, pattern: /PostgREST returned HTTP status 0/ },
  { label: '-0', status: -0, pattern: /PostgREST returned HTTP status 0/ },
  { label: '199', status: 199, pattern: /PostgREST returned HTTP status 199/ },
  { label: '204', status: 204, pattern: /PostgREST returned HTTP status 204/ },
  { label: '300', status: 300, pattern: /PostgREST returned HTTP status 300/ },
  { label: '400', status: 400, pattern: /PostgREST returned HTTP status 400/ },
  { label: '429', status: 429, pattern: /PostgREST returned HTTP status 429/ },
  { label: '500', status: 500, pattern: /PostgREST returned HTTP status 500/ },
  { label: '503', status: 503, pattern: /PostgREST returned HTTP status 503/ },
  { label: '200.5', status: 200.5, pattern: /PostgREST returned invalid HTTP status \(200\.5\)/ },
  { label: 'NaN', status: Number.NaN, pattern: /PostgREST returned invalid HTTP status \(NaN\)/ },
  {
    label: 'Infinity',
    status: Number.POSITIVE_INFINITY,
    pattern: /PostgREST returned invalid HTTP status \(Infinity\)/,
  },
  {
    label: "'503'",
    status: '503',
    pattern: /PostgREST returned invalid HTTP status \(string\)/,
  },
  {
    label: "'200'",
    status: '200',
    pattern: /PostgREST returned invalid HTTP status \(string\)/,
  },
  { label: 'null', status: null, pattern: /PostgREST returned invalid HTTP status \(null\)/ },
  { label: 'object', status: {}, pattern: /PostgREST returned invalid HTTP status \(object\)/ },
];

const MALFORMED_ENVELOPE_CASES: ReadonlyArray<{ label: string; value: () => unknown }> = [
  { label: 'null', value: () => null },
  { label: 'undefined', value: () => undefined },
  { label: 'string', value: () => 'oops' },
  { label: 'number', value: () => 503 },
  { label: 'boolean', value: () => false },
  { label: 'array', value: () => [] },
  { label: 'revoked Proxy object', value: () => makeRevokedProxy({}) },
];

const NON_ARRAY_DATA_CASES: ReadonlyArray<{
  label: string;
  value: () => unknown;
  pattern: RegExp;
}> = [
  { label: 'null', value: () => null, pattern: /PostgREST returned non-array data \(null\)/ },
  {
    label: 'undefined',
    value: () => undefined,
    pattern: /PostgREST returned non-array data \(undefined\)/,
  },
  {
    label: 'plain object',
    value: () => ({ id: 'x' }),
    pattern: /PostgREST returned non-array data \(object\)/,
  },
  { label: 'string', value: () => 'oops', pattern: /PostgREST returned non-array data \(string\)/ },
  { label: 'number', value: () => 123, pattern: /PostgREST returned non-array data \(number\)/ },
  {
    label: 'revoked array Proxy',
    value: () => makeRevokedProxy<unknown[]>([]),
    pattern: /PostgREST returned non-array data \(object\)/,
  },
];

function makeMerchantRiskClient(
  handler: (call: {
    table: string;
    selectCols: string;
    single: boolean;
    gtCursor: string | null;
    callIndex: number;
  }) => unknown
): RateSupabaseClient {
  let callIndex = 0;
  return {
    from(table: string) {
      let selectCols = '';
      let gtCursor: string | null = null;
      const builder = {
        select(cols: string) {
          selectCols = cols;
          return builder;
        },
        eq() {
          return builder;
        },
        in() {
          return builder;
        },
        gt(_col: string, val: string) {
          gtCursor = val;
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          callIndex += 1;
          return handler({ table, selectCols, single: false, gtCursor, callIndex });
        },
        maybeSingle() {
          callIndex += 1;
          return handler({ table, selectCols, single: true, gtCursor, callIndex });
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
}

function makeBackfillClient(
  handler: (call: { table: string; gtCursor: string | null; callIndex: number }) => unknown
): RateSupabaseClient {
  let callIndex = 0;
  return {
    from(table: string) {
      let gtCursor: string | null = null;
      const builder = {
        select() {
          return builder;
        },
        in() {
          return builder;
        },
        gt(_col: string, val: string) {
          gtCursor = val;
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          callIndex += 1;
          return handler({ table, gtCursor, callIndex });
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
}

function makeArenaAuditClient(
  handler: (call: { table: string; from: number; to: number; callIndex: number }) => unknown
): Parameters<ArenaSpecSyncer['auditCatalogAgainstArenaRegistry']>[0] {
  let callIndex = 0;
  return {
    from(table: string) {
      return {
        select() {
          return {
            order() {
              return {
                range(from: number, to: number) {
                  callIndex += 1;
                  return handler({ table, from, to, callIndex }) as never;
                },
              };
            },
          };
        },
      };
    },
  };
}

function makeArenaItemSyncClient(
  handler: (call: {
    table: string;
    op: 'select' | 'update';
    single: boolean;
    callIndex: number;
  }) => unknown
): RateSupabaseClient {
  let callIndex = 0;
  return {
    from(table: string) {
      let op: 'select' | 'update' = 'select';
      const builder = {
        select() {
          if (op === 'update') {
            callIndex += 1;
            return handler({ table, op: 'update', single: false, callIndex });
          }
          return builder;
        },
        update() {
          op = 'update';
          return builder;
        },
        eq() {
          return builder;
        },
        neq() {
          return builder;
        },
        is() {
          return builder;
        },
        maybeSingle() {
          callIndex += 1;
          return handler({ table, op: 'select', single: true, callIndex });
        },
        then(resolve: (v: unknown) => unknown) {
          callIndex += 1;
          resolve(handler({ table, op, single: false, callIndex }));
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
}

const VALID_ARENA_SPEC = parseGsmArenaHtmlToSpecs(
  `<h1 data-spec="modelname">Xiaomi 18 Pro Max</h1>
   <td data-spec="nettech">GSM / HSPA / LTE / 5G</td>
   <td data-spec="chipset">Snapdragon 8 Elite Gen 6</td>
   <td data-spec="internalmemory">256GB 12GB RAM, 512GB 16GB RAM</td>
   <td data-spec="batdescription1">Si/C 7500 mAh</td>`
);

test('merchant-review-risk: loadAndScoreMerchant fails closed on invalid status, malformed envelope, and throwing getters in maybeSingle lookup', async () => {
  const analyzer = new AiReviewAnalyzer();

  for (const { label, status, pattern } of INVALID_HTTP_STATUS_CASES) {
    const db = makeMerchantRiskClient(() => ({
      data: { id: 'seller-1', platform: 'shopee', is_official: false, follower_count: 10 },
      error: null,
      status,
    }));
    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      pattern,
      `expected maybeSingle rejection for status ${label}`
    );
  }

  for (const { label, value } of MALFORMED_ENVELOPE_CASES) {
    const db = makeMerchantRiskClient(() => value());
    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      /merchants: PostgREST returned a malformed response envelope/,
      `expected maybeSingle rejection for malformed envelope ${label}`
    );
  }

  for (const missingDataEnvelope of [{}, { error: null }, { data: undefined, error: null }]) {
    const db = makeMerchantRiskClient(() => missingDataEnvelope);
    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      /merchants: PostgREST returned a malformed response envelope/
    );
  }

  for (const key of ['error', 'status', 'data'] as const) {
    const db = makeMerchantRiskClient(() => {
      const base: Record<string, unknown> = { data: null, error: null, status: 200 };
      return withThrowingGetter(base, key);
    });
    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, new RegExp(`merchants: PostgREST response ${key} getter threw`));
        assert.equal(err.message.includes(SECRET_TOKEN), false);
        return true;
      }
    );
  }

  // Valid 2xx { data: null, error: null } still returns null, even with polluted Object.prototype.status.
  await withPollutedStatus(503, async () => {
    for (const validMiss of [
      { data: null, error: null },
      { data: null, error: null, status: 200 },
      { data: null, error: null, status: 206 },
    ]) {
      const db = makeMerchantRiskClient(() => validMiss);
      assert.equal(await loadAndScoreMerchant(db, analyzer, 'seller-1'), null);
    }
  });
});

test('merchant-review-risk: paged fetchAllByIds fails closed on status errors, non-array data, malformed envelopes, and throwing getters on page 1 and mid-scan', async () => {
  const analyzer = new AiReviewAnalyzer();
  const validMerchant = {
    id: 'seller-1',
    platform: 'shopee',
    is_official: false,
    follower_count: 50,
  };
  const validProduct = {
    id: 'prod-1',
    merchant_id: 'seller-1',
    cluster_id: 'clus-1',
    price_current: 5_000_000,
  };

  for (const { label, status, pattern } of INVALID_HTTP_STATUS_CASES) {
    const db = makeMerchantRiskClient(call => {
      if (call.single) return { data: validMerchant, error: null, status: 200 };
      return { data: [], error: null, status };
    });
    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      pattern,
      `expected paged rejection for status ${label}`
    );
  }

  for (const { label, value, pattern } of NON_ARRAY_DATA_CASES) {
    const db = makeMerchantRiskClient(call => {
      if (call.single) return { data: validMerchant, error: null, status: 200 };
      if (call.gtCursor === null) return { data: [validProduct], error: null, status: 200 };
      return { data: value(), error: null, status: 200 };
    });
    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      pattern,
      `expected mid-scan rejection for non-array data ${label}`
    );
  }

  for (const { label, value } of MALFORMED_ENVELOPE_CASES) {
    const db = makeMerchantRiskClient(call => {
      if (call.single) return { data: validMerchant, error: null, status: 200 };
      return value();
    });
    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      /products: PostgREST returned a malformed response envelope/,
      `expected paged rejection for malformed envelope ${label}`
    );
  }

  for (const key of ['error', 'status', 'data'] as const) {
    const db = makeMerchantRiskClient(call => {
      if (call.single) return { data: validMerchant, error: null, status: 200 };
      if (call.table === 'products' && call.gtCursor === null) {
        return { data: [validProduct], error: null, status: 200 };
      }
      const base: Record<string, unknown> = { data: [], error: null, status: 200 };
      return withThrowingGetter(base, key);
    });
    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, new RegExp(`products: PostgREST response ${key} getter threw`));
        assert.equal(err.message.includes(SECRET_TOKEN), false);
        return true;
      }
    );
  }

  // Tail-cursor guard and MAX_CATALOG_ARRAY_ITEMS bound remain enforced on valid 2xx pages.
  const missingTailIdDb = makeMerchantRiskClient(call => {
    if (call.single) return { data: validMerchant, error: null, status: 200 };
    return { data: [{ merchant_id: 'seller-1' }], error: null, status: 200 };
  });
  await assert.rejects(
    () => loadAndScoreMerchant(missingTailIdDb, analyzer, 'seller-1'),
    /products: missing key "id" on page tail row/
  );

  const oversizedPageDb = makeMerchantRiskClient(call => {
    if (call.single) return { data: validMerchant, error: null, status: 200 };
    return { data: new Array<never>(2_000_001), error: null, status: 200 };
  });
  await assert.rejects(
    () => loadAndScoreMerchant(oversizedPageDb, analyzer, 'seller-1'),
    /Catalog array exceeds maximum length 2000000/
  );

  // Valid 2xx multi-page scan with empty EOF page still succeeds under polluted Object.prototype.status.
  await withPollutedStatus(500, async () => {
    const validDb = makeMerchantRiskClient(call => {
      if (call.single) return { data: validMerchant, error: null, status: 200 };
      if (call.table === 'products') {
        if (call.gtCursor !== null) return { data: [], error: null, status: 200 };
        return { data: [validProduct], error: null, status: 200 };
      }
      if (call.table === 'reviews') {
        if (call.gtCursor !== null) return { data: [], error: null };
        return {
          data: [
            {
              id: 'rev-1',
              product_id: 'prod-1',
              rating_star: 5,
              comment: 'Solid product',
              review_flags: {
                verdict: 'authentic',
                flag_category: 'authentic',
                include_in_rating: true,
              },
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (call.table === 'master_products') {
        if (call.gtCursor !== null) return { data: [], error: null, status: 200 };
        return { data: [{ id: 'clus-1', min_price: 20_000_000 }], error: null, status: 200 };
      }
      return { data: [], error: null, status: 200 };
    });
    const score = await loadAndScoreMerchant(validDb, analyzer, 'seller-1');
    assert.ok(score);
    assert.equal(score.merchantId, 'seller-1');
    assert.equal(score.risk.total_reviews, 1);
  });
});

test('backfill-review-risk: loadAndScore fails closed on invalid status, non-array data, malformed envelopes, and throwing getters', async () => {
  const validMerchant = {
    id: 'm-1',
    platform: 'shopee',
    is_official: false,
    follower_count: 0,
    review_risk_score: 0,
  };

  for (const { label, status, pattern } of INVALID_HTTP_STATUS_CASES) {
    const db = makeBackfillClient(() => ({ data: [], error: null, status }));
    await assert.rejects(
      () => loadAndScore(db),
      pattern,
      `expected backfill rejection for status ${label}`
    );
  }

  for (const { label, value, pattern } of NON_ARRAY_DATA_CASES) {
    const db = makeBackfillClient(call => {
      if (call.table === 'merchants' && call.gtCursor === null) {
        return { data: [validMerchant], error: null, status: 200 };
      }
      return { data: value(), error: null, status: 200 };
    });
    await assert.rejects(
      () => loadAndScore(db),
      pattern,
      `expected backfill mid-scan rejection for non-array data ${label}`
    );
  }

  for (const { label, value } of MALFORMED_ENVELOPE_CASES) {
    const db = makeBackfillClient(() => value());
    await assert.rejects(
      () => loadAndScore(db),
      /merchants: PostgREST returned a malformed response envelope/,
      `expected backfill rejection for malformed envelope ${label}`
    );
  }

  for (const [key, pattern] of [
    ['error', /merchants: unknown error \(PostgREST response error getter threw\)/],
    ['status', /merchants: PostgREST response status getter threw/],
    ['data', /merchants: PostgREST response data getter threw/],
  ] as const) {
    const db = makeBackfillClient(() => {
      const base: Record<string, unknown> = { data: [], error: null, status: 200 };
      return withThrowingGetter(base, key);
    });
    await assert.rejects(
      () => loadAndScore(db),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, pattern);
        assert.equal(err.message.includes(SECRET_TOKEN), false);
        return true;
      }
    );
  }

  // Valid 2xx pages with empty EOF succeed even when Object.prototype.status is polluted.
  await withPollutedStatus(503, async () => {
    const db = makeBackfillClient(() => ({ data: [], error: null }));
    const res = await runReviewRiskBackfill(db, {});
    assert.deepEqual(res, { apply: false, scored: 0, changed: 0, written: 0 });
  });
});

test('arena-spec-syncer: auditCatalogAgainstArenaRegistry fails closed on invalid status, non-array data, malformed envelopes, and throwing getters', async () => {
  const syncer = new ArenaSpecSyncer();
  const validMaster = {
    id: 'm-1',
    name: 'Xiaomi 18 Pro Max',
    slug: 'xiaomi-18-pro-max-512gb',
    model_key: 'xiaomi:18-pro-max:512gb',
    specifications: {},
  };

  for (const { label, status, pattern } of INVALID_HTTP_STATUS_CASES) {
    const db = makeArenaAuditClient(() => ({ data: [], error: null, status }));
    await assert.rejects(
      () => syncer.auditCatalogAgainstArenaRegistry(db),
      pattern,
      `expected audit rejection for status ${label}`
    );
  }

  for (const { label, value, pattern } of NON_ARRAY_DATA_CASES) {
    const db = makeArenaAuditClient(call => {
      if (call.table === 'master_products' && call.from === 0) {
        return { data: [validMaster], error: null, status: 200 };
      }
      if (call.table === 'master_products') {
        return { data: [], error: null, status: 200 };
      }
      return { data: value(), error: null, status: 200 };
    });
    await assert.rejects(
      () => syncer.auditCatalogAgainstArenaRegistry(db),
      pattern,
      `expected items audit rejection for non-array data ${label}`
    );
  }

  for (const { label, value } of MALFORMED_ENVELOPE_CASES) {
    const db = makeArenaAuditClient(() => value());
    await assert.rejects(
      () => syncer.auditCatalogAgainstArenaRegistry(db),
      /Arena catalog audit: failed to read master_products: PostgREST returned a malformed response envelope/,
      `expected audit rejection for malformed envelope ${label}`
    );
  }

  for (const key of ['error', 'status', 'data'] as const) {
    const db = makeArenaAuditClient(() => {
      const base: Record<string, unknown> = { data: [], error: null, status: 200 };
      return withThrowingGetter(base, key);
    });
    await assert.rejects(
      () => syncer.auditCatalogAgainstArenaRegistry(db),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(
          err.message,
          new RegExp(`failed to read master_products: PostgREST response ${key} getter threw`)
        );
        assert.equal(err.message.includes(SECRET_TOKEN), false);
        return true;
      }
    );
  }

  // Valid 2xx empty pages succeed even when Object.prototype.status is polluted.
  await withPollutedStatus(500, async () => {
    const db = makeArenaAuditClient(() => ({ data: [], error: null, status: 200 }));
    const report = await syncer.auditCatalogAgainstArenaRegistry(db);
    assert.equal(report.presentInDatabase, 0);
    assert.deepEqual(report.incompleteSpecMasters, []);
    assert.deepEqual(report.incompleteSpecItems, []);
  });
});

test('arena-spec-syncer: syncArenaSpecsToItem fails closed in item lookup, updateIfUnchanged, and variant lookup', async () => {
  const validItem = {
    id: 'item-x18',
    specifications: {},
    key_specs: {},
    updated_at: '2026-10-01T00:00:00.000Z',
  };
  const validVariant = {
    id: 'v-256',
    variant_key: '256gb',
    status: 'published',
    storage_gb: null,
    ram_gb: null,
    key_specs: {},
    updated_at: '2026-10-01T00:00:00.000Z',
  };

  // 1. Item .maybeSingle() lookup: invalid statuses, malformed envelopes, throwing getters.
  for (const { label, status, pattern } of INVALID_HTTP_STATUS_CASES) {
    const db = makeArenaItemSyncClient(() => ({ data: null, error: null, status }));
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
      pattern,
      `expected item lookup rejection for status ${label}`
    );
  }

  for (const { label, value } of MALFORMED_ENVELOPE_CASES) {
    const db = makeArenaItemSyncClient(() => value());
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
      /Failed to look up Item xiaomi:18-pro-max: PostgREST returned a malformed response envelope/,
      `expected item lookup rejection for malformed envelope ${label}`
    );
  }

  for (const missingData of [{}, { error: null }, { data: undefined, error: null }]) {
    const db = makeArenaItemSyncClient(() => missingData);
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
      /Failed to look up Item xiaomi:18-pro-max: PostgREST returned a malformed response envelope/
    );
  }

  for (const key of ['error', 'status', 'data'] as const) {
    const db = makeArenaItemSyncClient(() => {
      const base: Record<string, unknown> = { data: null, error: null, status: 200 };
      return withThrowingGetter(base, key);
    });
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(
          err.message,
          new RegExp(
            `Failed to look up Item xiaomi:18-pro-max: PostgREST response ${key} getter threw`
          )
        );
        assert.equal(err.message.includes(SECRET_TOKEN), false);
        return true;
      }
    );
  }

  // Valid 2xx { data: null, error: null } still produces item_missing.
  await withPollutedStatus(503, async () => {
    const missDb = makeArenaItemSyncClient(() => ({ data: null, error: null, status: 200 }));
    const res = await syncArenaSpecsToItem(missDb, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' });
    assert.equal(res.status, 'item_missing');
  });

  // 2. updateIfUnchanged: rejects non-2xx/invalid statuses, non-array data, malformed envelopes, throwing getters.
  for (const { label, status, pattern } of INVALID_HTTP_STATUS_CASES) {
    const db = makeArenaItemSyncClient(call => {
      if (call.table === 'items' && call.op === 'select') {
        return { data: validItem, error: null, status: 200 };
      }
      return { data: [{ id: 'item-x18' }], error: null, status };
    });
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max', apply: true }),
      pattern,
      `expected updateIfUnchanged rejection for status ${label}`
    );
  }

  for (const { label, value, pattern } of NON_ARRAY_DATA_CASES) {
    const db = makeArenaItemSyncClient(call => {
      if (call.table === 'items' && call.op === 'select') {
        return { data: validItem, error: null, status: 200 };
      }
      return { data: value(), error: null, status: 200 };
    });
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max', apply: true }),
      pattern,
      `expected updateIfUnchanged rejection for non-array data ${label}`
    );
  }

  for (const { label, value } of MALFORMED_ENVELOPE_CASES) {
    const db = makeArenaItemSyncClient(call => {
      if (call.table === 'items' && call.op === 'select') {
        return { data: validItem, error: null, status: 200 };
      }
      return value();
    });
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max', apply: true }),
      /Failed to update items item-x18: PostgREST returned a malformed response envelope/,
      `expected updateIfUnchanged rejection for malformed envelope ${label}`
    );
  }

  for (const key of ['error', 'status', 'data'] as const) {
    const db = makeArenaItemSyncClient(call => {
      if (call.table === 'items' && call.op === 'select') {
        return { data: validItem, error: null, status: 200 };
      }
      const base: Record<string, unknown> = {
        data: [{ id: 'item-x18' }],
        error: null,
        status: 200,
      };
      return withThrowingGetter(base, key);
    });
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max', apply: true }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(
          err.message,
          new RegExp(`Failed to update items item-x18: PostgREST response ${key} getter threw`)
        );
        assert.equal(err.message.includes(SECRET_TOKEN), false);
        return true;
      }
    );
  }

  // 3. Variant lookup (master_products): rejects non-2xx/invalid statuses, non-array data, malformed envelopes, throwing getters.
  for (const { label, status, pattern } of INVALID_HTTP_STATUS_CASES) {
    const db = makeArenaItemSyncClient(call => {
      if (call.table === 'items' && call.op === 'select') {
        return { data: validItem, error: null, status: 200 };
      }
      return { data: [validVariant], error: null, status };
    });
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
      pattern,
      `expected variant lookup rejection for status ${label}`
    );
  }

  for (const { label, value, pattern } of NON_ARRAY_DATA_CASES) {
    const db = makeArenaItemSyncClient(call => {
      if (call.table === 'items' && call.op === 'select') {
        return { data: validItem, error: null, status: 200 };
      }
      return { data: value(), error: null, status: 200 };
    });
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
      pattern,
      `expected variant lookup rejection for non-array data ${label}`
    );
  }

  for (const { label, value } of MALFORMED_ENVELOPE_CASES) {
    const db = makeArenaItemSyncClient(call => {
      if (call.table === 'items' && call.op === 'select') {
        return { data: validItem, error: null, status: 200 };
      }
      return value();
    });
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
      /Failed to read the variants of xiaomi:18-pro-max: PostgREST returned a malformed response envelope/,
      `expected variant lookup rejection for malformed envelope ${label}`
    );
  }

  for (const key of ['error', 'status', 'data'] as const) {
    const db = makeArenaItemSyncClient(call => {
      if (call.table === 'items' && call.op === 'select') {
        return { data: validItem, error: null, status: 200 };
      }
      const base: Record<string, unknown> = { data: [validVariant], error: null, status: 200 };
      return withThrowingGetter(base, key);
    });
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(
          err.message,
          new RegExp(
            `Failed to read the variants of xiaomi:18-pro-max: PostgREST response ${key} getter threw`
          )
        );
        assert.equal(err.message.includes(SECRET_TOKEN), false);
        return true;
      }
    );
  }

  // Valid 2xx CAS conflict ({ data: [], error: null, status: 200 }) still counts as conflict, not throw.
  const conflictDb = makeArenaItemSyncClient(call => {
    if (call.table === 'items' && call.op === 'select') {
      return { data: validItem, error: null, status: 200 };
    }
    if (call.op === 'update') {
      return { data: [], error: null, status: 200 };
    }
    return { data: [validVariant], error: null, status: 200 };
  });
  const conflictRes = await syncArenaSpecsToItem(conflictDb, VALID_ARENA_SPEC, {
    key: 'xiaomi:18-pro-max',
    apply: true,
  });
  assert.deepEqual(conflictRes, {
    status: 'synced',
    apply: true,
    itemKey: 'xiaomi:18-pro-max',
    itemUpdated: false,
    variantsUpdated: 0,
    conflicts: 2,
  });
});
