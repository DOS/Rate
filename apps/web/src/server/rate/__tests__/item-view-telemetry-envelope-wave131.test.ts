import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  BoundedItemViewDeduplicator,
  ITEM_VIEW_DEDUP_WINDOW_MS,
  ItemCategoryVerificationCache,
  ItemViewWriteCoalescer,
  createPostgresAtomicQuotaStore,
  handleItemViewTelemetryPost,
  parsePostgrestEnvelopeStatus,
  resetItemViewTelemetryStateForTests,
  validateTelemetryPostgrestEnvelope,
  type ItemViewAdminClient,
  type ItemViewRateSchemaClient,
} from '../item-view-telemetry';

const ENDPOINT_URL = 'https://rate.vn/api/v1/rate/telemetry/item-view';
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PHONE_ITEM_ID = '11111111-2222-4333-8444-555555555555';
const LAPTOP_ITEM_ID = '22222222-3333-4444-8555-666666666666';
const MISSING_ITEM_ID = '99999999-8888-4777-8666-555555555555';
const PHONE_CAT_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const LAPTOP_CAT_ID = 'aaaaaaaa-0000-4000-8000-000000000002';
const TABLET_ITEM_ID = '33333333-4444-4555-8666-777777777777';
const TABLET_CAT_ID = 'aaaaaaaa-0000-4000-8000-000000000003';

const VALID_COUNTER_DATA = {
  totalHits: 1,
  timeToExpire: 60,
  isBlocked: false,
  timeToBlockExpire: 0,
};

function makeRevokedProxy<T extends object = Record<string, unknown>>(): T {
  const { proxy, revoke } = Proxy.revocable({} as T, {});
  revoke();
  return proxy;
}

function makeThrowingGetterEnvelope(
  prop: 'status' | 'error' | 'data',
  base: Record<string, unknown> = { data: null, error: null, status: 200 }
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom reading ${prop}`);
    },
  });
  return obj;
}

function buildBeaconRequest(options?: {
  body?: unknown;
  ip?: string;
}): Request {
  return new Request(ENDPOINT_URL, {
    method: 'POST',
    headers: {
      Origin: 'https://rate.vn',
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      'User-Agent': BROWSER_UA,
      'X-Forwarded-For': options?.ip ?? '203.0.113.10',
    },
    body: JSON.stringify(
      options?.body ?? { itemId: PHONE_ITEM_ID, categorySlug: 'smartphones' }
    ),
  });
}

interface ProgrammableDb {
  adminClient: ItemViewAdminClient;
  rateSchema: ItemViewRateSchemaClient;
  rpcCalls: Array<{
    p_item_id: string;
    p_category_slug: string;
    p_delta: number;
  }>;
  getItemReads: () => number;
  getCategoryReads: () => number;
  getRateLimitCalls: () => number;
  getReleaseDedupCalls: () => number;
  setItemsResponder: (fn: (itemId: string) => unknown) => void;
  setCategoriesResponder: (fn: () => unknown) => void;
  setRecordRpcResponder: (fn: () => unknown) => void;
  setRateLimitRpcResponder: (
    fn: (args: {
      p_key: string;
      p_ttl_ms: number;
      p_limit: number;
      p_block_duration_ms?: number;
    }) => unknown
  ) => void;
}

function createProgrammableDb(options?: {
  now?: () => number;
}): ProgrammableDb {
  const clock = options?.now ?? (() => Date.now());
  const defaultItems: Record<string, Record<string, unknown>> = {
    [PHONE_ITEM_ID]: {
      id: PHONE_ITEM_ID,
      category_id: PHONE_CAT_ID,
      status: 'published',
    },
    [LAPTOP_ITEM_ID]: {
      id: LAPTOP_ITEM_ID,
      category_id: LAPTOP_CAT_ID,
      status: 'published',
    },
    [TABLET_ITEM_ID]: {
      id: TABLET_ITEM_ID,
      category_id: TABLET_CAT_ID,
      status: 'published',
    },
  };
  const defaultCategories = [
    { id: PHONE_CAT_ID, slug: 'smartphones' },
    { id: LAPTOP_CAT_ID, slug: 'laptops' },
  ];

  const apiRateLimitRows = new Map<
    string,
    { hits: number; expiresAtMs: number }
  >();
  let itemReads = 0;
  let categoryReads = 0;
  let rateLimitCalls = 0;
  let releaseDedupCalls = 0;
  const rpcCalls: Array<{
    p_item_id: string;
    p_category_slug: string;
    p_delta: number;
  }> = [];

  const defaultRateLimitHandler = (args: {
    p_key: string;
    p_ttl_ms: number;
    p_limit: number;
  }) => {
    const cleanKey = args.p_key.trim();
    const nowMs = clock();
    const existing = apiRateLimitRows.get(cleanKey);
    let hits: number;
    let expiresAtMs: number;
    if (!existing || existing.expiresAtMs <= nowMs) {
      hits = 1;
      expiresAtMs = nowMs + args.p_ttl_ms;
    } else {
      hits = existing.hits + 1;
      expiresAtMs = existing.expiresAtMs;
    }
    const isBlocked = hits > args.p_limit;
    apiRateLimitRows.set(cleanKey, { hits, expiresAtMs });
    const ttlSecs = Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000));
    return {
      data: {
        totalHits: hits,
        timeToExpire: ttlSecs,
        isBlocked,
        timeToBlockExpire: isBlocked ? ttlSecs : 0,
      },
      error: null,
      status: 200,
    };
  };

  let itemsResponder: (itemId: string) => unknown = (itemId) => ({
    data: defaultItems[itemId] ?? null,
    error: null,
    status: 200,
  });
  let categoriesResponder: () => unknown = () => ({
    data: defaultCategories,
    error: null,
    status: 200,
  });
  let recordRpcResponder: () => unknown = () => ({
    data: null,
    error: null,
    status: 204,
  });
  let rateLimitRpcResponder: (args: {
    p_key: string;
    p_ttl_ms: number;
    p_limit: number;
    p_block_duration_ms?: number;
  }) => unknown = defaultRateLimitHandler;

  const rateSchema: ItemViewRateSchemaClient = {
    from: (table: string) => {
      if (table === 'categories') {
        return {
          select: () => {
            categoryReads += 1;
            const promise = Promise.resolve(
              categoriesResponder() as {
                data: unknown;
                error: { message?: string; code?: string } | null;
                status?: number | string | null;
              }
            );
            return Object.assign(promise, {
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: null, error: null }),
                }),
              }),
            });
          },
        };
      }
      if (table === 'items') {
        return {
          select: () => {
            const promise = Promise.resolve({ data: null, error: null });
            return Object.assign(promise, {
              eq: (_col1: string, idVal: string) => ({
                eq: () => ({
                  maybeSingle: async () => {
                    itemReads += 1;
                    return itemsResponder(idVal) as {
                      data: unknown;
                      error: { message?: string; code?: string } | null;
                      status?: number | string | null;
                    };
                  },
                }),
              }),
            });
          },
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
    rpc: async (fn, args) => {
      assert.equal(fn, 'record_item_view');
      rpcCalls.push({ ...args });
      return recordRpcResponder() as {
        data?: unknown;
        error: { message?: string; code?: string } | null;
        status?: number | string | null;
      };
    },
  };

  const adminClient: ItemViewAdminClient = {
    schema: (name) => {
      assert.equal(name, 'rate');
      return rateSchema;
    },
    rpc: async (fn, args) => {
      assert.equal(fn, 'consume_api_rate_limit');
      rateLimitCalls += 1;
      return rateLimitRpcResponder(args) as {
        data: unknown;
        error: { message?: string; code?: string } | null;
        status?: number | string | null;
      };
    },
    from: (table) => {
      assert.equal(table, 'api_rate_limits');
      return {
        update: (values) => ({
          eq: (_col, keyVal) => {
            const apply = async () => {
              releaseDedupCalls += 1;
              const existing = apiRateLimitRows.get(keyVal);
              if (existing) {
                apiRateLimitRows.set(keyVal, {
                  hits: values.hits,
                  expiresAtMs: Date.parse(values.expires_at),
                });
              }
              return { error: null, status: 204 };
            };
            return {
              lte: () => apply(),
              then: (onfulfilled, onrejected) =>
                apply().then(onfulfilled, onrejected),
            };
          },
        }),
      };
    },
  };

  return {
    adminClient,
    rateSchema,
    rpcCalls,
    getItemReads: () => itemReads,
    getCategoryReads: () => categoryReads,
    getRateLimitCalls: () => rateLimitCalls,
    getReleaseDedupCalls: () => releaseDedupCalls,
    setItemsResponder: (fn) => {
      itemsResponder = fn;
    },
    setCategoriesResponder: (fn) => {
      categoriesResponder = fn;
    },
    setRecordRpcResponder: (fn) => {
      recordRpcResponder = fn;
    },
    setRateLimitRpcResponder: (fn) => {
      rateLimitRpcResponder = fn;
    },
  };
}

function makeFreshLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 500,
    maxBuckets: 500,
  });
}

describe('item-view-telemetry PostgREST envelope validation (Wave 131)', () => {
  it('parsePostgrestEnvelopeStatus accepts omitted, valid numeric/string HTTP statuses and rejects -0, null, out-of-range, and malformed inputs', () => {
    assert.deepEqual(parsePostgrestEnvelopeStatus(undefined), {
      ok: true,
      status: null,
    });
    for (const n of [
      0, 100, 199, 200, 201, 204, 299, 300, 400, 404, 429, 500, 503, 599,
    ]) {
      assert.deepEqual(parsePostgrestEnvelopeStatus(n), {
        ok: true,
        status: n,
      });
    }
    for (const [raw, expected] of [
      ['0', 0],
      ['200', 200],
      ['201', 201],
      ['204', 204],
      [' 200 ', 200],
      ['429', 429],
      ['503', 503],
    ] as const) {
      assert.deepEqual(parsePostgrestEnvelopeStatus(raw), {
        ok: true,
        status: expected,
      });
    }

    const badStatuses: unknown[] = [
      -0,
      -1,
      -200,
      99,
      600,
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      '',
      '   ',
      '-0',
      '+200',
      '0200',
      '99',
      '600',
      '200.0',
      'abc',
      '200\n',
      '\uD800',
      true,
      false,
      {},
      [],
      Symbol('200'),
    ];
    for (const bad of badStatuses) {
      assert.deepEqual(
        parsePostgrestEnvelopeStatus(bad),
        { ok: false, status: null },
        `must reject status=${Object.is(bad, -0) ? '-0' : String(bad)}`
      );
    }
  });

  it('validateTelemetryPostgrestEnvelope enforces status, own keys, error-nullness, prototype-safety, and data shapes across all modes', () => {
    // Valid 2xx + omitted status for data modes (excluding 204).
    for (const status of [undefined, 200, 201, 206, 299, '200']) {
      const nullableNull = validateTelemetryPostgrestEnvelope(
        status === undefined
          ? { data: null, error: null }
          : { data: null, error: null, status },
        { expectData: 'nullable-object' }
      );
      assert.equal(nullableNull.ok, true);
      if (nullableNull.ok) {
        assert.equal(nullableNull.data, null);
      }

      const nullableRow = validateTelemetryPostgrestEnvelope(
        status === undefined
          ? { data: { id: PHONE_ITEM_ID }, error: null }
          : { data: { id: PHONE_ITEM_ID }, error: null, status },
        { expectData: 'nullable-object' }
      );
      assert.equal(nullableRow.ok, true);

      const arrRes = validateTelemetryPostgrestEnvelope(
        status === undefined
          ? { data: [], error: null }
          : { data: [], error: null, status },
        { expectData: 'array' }
      );
      assert.equal(arrRes.ok, true);

      const objRes = validateTelemetryPostgrestEnvelope(
        status === undefined
          ? { data: VALID_COUNTER_DATA, error: null }
          : { data: VALID_COUNTER_DATA, error: null, status },
        { expectData: 'object' }
      );
      assert.equal(objRes.ok, true);
    }

    // Null-prototype envelopes and data records are accepted.
    const nullProtoEnvelope = Object.assign(Object.create(null), {
      data: Object.assign(Object.create(null), { id: PHONE_ITEM_ID }),
      error: null,
      status: 200,
    });
    assert.equal(
      validateTelemetryPostgrestEnvelope(nullProtoEnvelope, {
        expectData: 'nullable-object',
      }).ok,
      true
    );

    // Void mode allows omitted status, 200, 201, 204, '204', and own error OR own data.
    for (const validVoid of [
      { error: null },
      { error: null, status: 200 },
      { error: null, status: 201 },
      { error: null, status: 204 },
      { error: null, status: '204' },
      { data: null, error: null, status: 204 },
      { data: null },
    ]) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(validVoid, { expectData: 'void' })
          .ok,
        true
      );
    }

    // HTTP 204 / '204' is rejected on all data-returning modes.
    for (const status of [204, '204']) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: null, error: null, status },
          { expectData: 'nullable-object' }
        ).ok,
        false
      );
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: [], error: null, status },
          { expectData: 'array' }
        ).ok,
        false
      );
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: VALID_COUNTER_DATA, error: null, status },
          { expectData: 'object' }
        ).ok,
        false
      );
    }

    // Error-less bad statuses rejected across all four modes.
    const badStatuses: unknown[] = [
      -0,
      0,
      '0',
      99,
      100,
      199,
      300,
      302,
      400,
      401,
      403,
      404,
      429,
      '429',
      500,
      502,
      503,
      '503',
      504,
      600,
      200.5,
      Number.NaN,
      null,
      'abc',
    ];
    for (const status of badStatuses) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: { id: PHONE_ITEM_ID }, error: null, status },
          { expectData: 'nullable-object' }
        ).ok,
        false
      );
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: [], error: null, status },
          { expectData: 'array' }
        ).ok,
        false
      );
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: VALID_COUNTER_DATA, error: null, status },
          { expectData: 'object' }
        ).ok,
        false
      );
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { error: null, status },
          { expectData: 'void' }
        ).ok,
        false
      );
    }

    // Malformed envelopes, non-plain objects, revoked proxies, throwing getters, empty envelopes.
    class CustomEnvelope {
      data = { id: PHONE_ITEM_ID };
      error = null;
      status = 200;
    }
    const inheritedEnvelope = Object.create({
      data: { id: PHONE_ITEM_ID },
      error: null,
      status: 200,
    });
    const malformedEnvelopes: unknown[] = [
      null,
      undefined,
      'ok',
      42,
      true,
      [],
      new Date(),
      new Map(),
      new Set(),
      new Error('err'),
      new CustomEnvelope(),
      inheritedEnvelope,
      {},
      { status: 200 },
      makeRevokedProxy(),
      makeThrowingGetterEnvelope('status'),
      makeThrowingGetterEnvelope('error'),
      makeThrowingGetterEnvelope('data'),
    ];
    for (const badEnv of malformedEnvelopes) {
      for (const expectData of [
        'nullable-object',
        'array',
        'object',
        'void',
      ] as const) {
        assert.equal(
          validateTelemetryPostgrestEnvelope(badEnv, { expectData }).ok,
          false
        );
      }
    }

    // Missing own `data` property rejected on all data-returning modes.
    for (const expectData of ['nullable-object', 'array', 'object'] as const) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { error: null, status: 200 },
          { expectData }
        ).ok,
        false
      );
    }

    // Non-nullish error (including falsy non-nullish values and revoked proxy error) fails closed.
    for (const badError of [
      { message: 'upstream error' },
      'boom',
      '',
      0,
      false,
      makeRevokedProxy(),
    ]) {
      for (const expectData of [
        'nullable-object',
        'array',
        'object',
        'void',
      ] as const) {
        const data =
          expectData === 'array'
            ? []
            : expectData === 'object'
              ? VALID_COUNTER_DATA
              : null;
        assert.equal(
          validateTelemetryPostgrestEnvelope(
            { data, error: badError, status: 200 },
            { expectData }
          ).ok,
          false
        );
      }
    }

    // Wrong data shapes per mode.
    for (const badNullable of [
      undefined,
      'str',
      123,
      [],
      new Date(),
      makeRevokedProxy(),
    ]) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: badNullable, error: null, status: 200 },
          { expectData: 'nullable-object' }
        ).ok,
        false
      );
    }
    for (const badArray of [
      null,
      undefined,
      {},
      'str',
      123,
      makeRevokedProxy(),
    ]) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: badArray, error: null, status: 200 },
          { expectData: 'array' }
        ).ok,
        false
      );
    }
    for (const badObj of [
      null,
      undefined,
      [],
      'str',
      123,
      new Date(),
      makeRevokedProxy(),
    ]) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: badObj, error: null, status: 200 },
          { expectData: 'object' }
        ).ok,
        false
      );
    }

    // Object.prototype pollution cannot spoof own `data` or `error` on `{}`.
    const proto = Object.prototype as Record<string, unknown>;
    const prevData = Object.getOwnPropertyDescriptor(proto, 'data');
    const prevError = Object.getOwnPropertyDescriptor(proto, 'error');
    try {
      Object.defineProperty(proto, 'data', {
        value: { id: PHONE_ITEM_ID },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(proto, 'error', {
        value: null,
        configurable: true,
        writable: true,
      });
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          {},
          { expectData: 'nullable-object' }
        ).ok,
        false
      );
      assert.equal(
        validateTelemetryPostgrestEnvelope({}, { expectData: 'void' }).ok,
        false
      );
    } finally {
      if (prevData) {
        Object.defineProperty(proto, 'data', prevData);
      } else {
        delete proto.data;
      }
      if (prevError) {
        Object.defineProperty(proto, 'error', prevError);
      } else {
        delete proto.error;
      }
    }
  });

  it('items .maybeSingle() outages/malformed envelopes return 503, release dedup claim, and never poison negative not_found cache', async () => {
    resetItemViewTelemetryStateForTests();
    const badEnvelopes: Array<{ label: string; response: unknown }> = [
      {
        label: 'error-less 503',
        response: { data: null, error: null, status: 503 },
      },
      {
        label: 'error-less 500',
        response: { data: null, error: null, status: 500 },
      },
      {
        label: 'error-less 429',
        response: { data: null, error: null, status: 429 },
      },
      {
        label: 'error-less 204',
        response: { data: null, error: null, status: 204 },
      },
      {
        label: 'error-less 0',
        response: { data: null, error: null, status: 0 },
      },
      {
        label: 'error-less 403',
        response: { data: null, error: null, status: 403 },
      },
      {
        label: 'error-less -0',
        response: { data: null, error: null, status: -0 },
      },
      {
        label: 'status null',
        response: { data: null, error: null, status: null },
      },
      {
        label: 'status string 503',
        response: { data: null, error: null, status: '503' },
      },
      {
        label: 'status string 204',
        response: { data: null, error: null, status: '204' },
      },
      { label: 'null response', response: null },
      { label: 'undefined response', response: undefined },
      { label: 'primitive response', response: 'bad' },
      { label: 'array response', response: [] },
      { label: 'empty envelope', response: {} },
      { label: 'missing data key', response: { error: null, status: 200 } },
      {
        label: 'undefined data',
        response: { data: undefined, error: null, status: 200 },
      },
      { label: 'array data', response: { data: [], error: null, status: 200 } },
      { label: 'revoked proxy envelope', response: makeRevokedProxy() },
      {
        label: 'revoked proxy data',
        response: { data: makeRevokedProxy(), error: null, status: 200 },
      },
      {
        label: 'throwing status getter',
        response: makeThrowingGetterEnvelope('status'),
      },
      {
        label: 'throwing error getter',
        response: makeThrowingGetterEnvelope('error'),
      },
      {
        label: 'throwing data getter',
        response: makeThrowingGetterEnvelope('data'),
      },
    ];

    for (let i = 0; i < badEnvelopes.length; i += 1) {
      const { label, response } = badEnvelopes[i]!;
      const db = createProgrammableDb();
      const verificationCache = new ItemCategoryVerificationCache();
      const deduplicator = new BoundedItemViewDeduplicator({
        windowMs: ITEM_VIEW_DEDUP_WINDOW_MS,
      });
      const limiter = makeFreshLimiter();
      const ip = `198.51.101.${(i % 200) + 1}`;

      db.setItemsResponder(() => response);

      const failRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip }),
        {
          getAdminClient: () => db.adminClient,
          verificationCache,
          deduplicator,
          rateLimiter: limiter,
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(
        failRes.status,
        503,
        `items failure must return 503 for ${label}`
      );
      const failBody = (await failRes.json()) as { ok: boolean; code: string };
      assert.equal(failBody.ok, false);
      assert.equal(failBody.code, 'TELEMETRY_UNAVAILABLE');
      assert.equal(db.rpcCalls.length, 0, `no writes on ${label}`);
      assert.equal(
        deduplicator.size,
        0,
        `dedup claim must be released on ${label}`
      );

      // Restore healthy items response and replay with the SAME IP and SAME cache + deduplicator.
      db.setItemsResponder(() => ({
        data: {
          id: PHONE_ITEM_ID,
          category_id: PHONE_CAT_ID,
          status: 'published',
        },
        error: null,
        status: 200,
      }));

      const recoveredRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip }),
        {
          getAdminClient: () => db.adminClient,
          verificationCache,
          deduplicator,
          rateLimiter: limiter,
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(
        recoveredRes.status,
        202,
        `healthy replay must succeed (not cached 404 or duplicate) after ${label}`
      );
      assert.deepEqual(await recoveredRes.json(), {
        ok: true,
        data: { accepted: true },
      });
      assert.equal(db.rpcCalls.length, 1);
    }

    // Legitimate 200 with data === null still writes negative cache and returns 404.
    const healthyDb = createProgrammableDb();
    const cache = new ItemCategoryVerificationCache();
    const notFound1 = await handleItemViewTelemetryPost(
      buildBeaconRequest({
        ip: '198.51.102.1',
        body: { itemId: MISSING_ITEM_ID, categorySlug: 'smartphones' },
      }),
      {
        getAdminClient: () => healthyDb.adminClient,
        verificationCache: cache,
        deduplicator: new BoundedItemViewDeduplicator(),
        rateLimiter: makeFreshLimiter(),
        deploymentLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(notFound1.status, 404);
    assert.equal(healthyDb.getItemReads(), 1);

    const notFound2 = await handleItemViewTelemetryPost(
      buildBeaconRequest({
        ip: '198.51.102.2',
        body: { itemId: MISSING_ITEM_ID, categorySlug: 'smartphones' },
      }),
      {
        getAdminClient: () => healthyDb.adminClient,
        verificationCache: cache,
        deduplicator: new BoundedItemViewDeduplicator(),
        rateLimiter: makeFreshLimiter(),
        deploymentLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(notFound2.status, 404);
    assert.equal(healthyDb.getItemReads(), 1);
  });

  it('categories .select() outages with empty array or malformed envelopes return 503 and never poison categories cache', async () => {
    resetItemViewTelemetryStateForTests();
    const badCategoryResponses: Array<{ label: string; response: unknown }> = [
      {
        label: 'error-less 503 empty array',
        response: { data: [], error: null, status: 503 },
      },
      {
        label: 'error-less 500 empty array',
        response: { data: [], error: null, status: 500 },
      },
      {
        label: 'error-less 429 empty array',
        response: { data: [], error: null, status: 429 },
      },
      {
        label: 'error-less 204 empty array',
        response: { data: [], error: null, status: 204 },
      },
      {
        label: 'error-less 0 empty array',
        response: { data: [], error: null, status: 0 },
      },
      {
        label: 'error-less 403 empty array',
        response: { data: [], error: null, status: 403 },
      },
      {
        label: 'error-less -0 empty array',
        response: { data: [], error: null, status: -0 },
      },
      {
        label: 'status null empty array',
        response: { data: [], error: null, status: null },
      },
      {
        label: 'status string 503',
        response: { data: [], error: null, status: '503' },
      },
      {
        label: 'status string 204',
        response: { data: [], error: null, status: '204' },
      },
      { label: 'null response', response: null },
      { label: 'empty envelope', response: {} },
      { label: 'missing data', response: { error: null, status: 200 } },
      {
        label: 'non-array data',
        response: { data: {}, error: null, status: 200 },
      },
      { label: 'revoked proxy envelope', response: makeRevokedProxy() },
      {
        label: 'throwing status getter',
        response: makeThrowingGetterEnvelope('status', {
          data: [],
          error: null,
          status: 200,
        }),
      },
    ];

    for (let i = 0; i < badCategoryResponses.length; i += 1) {
      const { label, response } = badCategoryResponses[i]!;
      const db = createProgrammableDb();
      const verificationCache = new ItemCategoryVerificationCache();
      const deduplicator = new BoundedItemViewDeduplicator();
      const ip = `198.51.103.${(i % 200) + 1}`;

      db.setCategoriesResponder(() => response);

      const failRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip }),
        {
          getAdminClient: () => db.adminClient,
          verificationCache,
          deduplicator,
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(
        failRes.status,
        503,
        `categories failure must return 503 for ${label}`
      );
      assert.equal(
        ((await failRes.json()) as { code: string }).code,
        'TELEMETRY_UNAVAILABLE'
      );
      assert.equal(deduplicator.size, 0);
      assert.equal(db.rpcCalls.length, 0);

      // Restore healthy categories and verify the same cache resolves immediately without 10m poisoning.
      db.setCategoriesResponder(() => ({
        data: [
          { id: PHONE_CAT_ID, slug: 'smartphones' },
          { id: LAPTOP_CAT_ID, slug: 'laptops' },
        ],
        error: null,
        status: 200,
      }));

      const recoveredRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip }),
        {
          getAdminClient: () => db.adminClient,
          verificationCache,
          deduplicator,
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(
        recoveredRes.status,
        202,
        `healthy categories replay must succeed after ${label}`
      );
      assert.deepEqual(await recoveredRes.json(), {
        ok: true,
        data: { accepted: true },
      });
    }

    // Existing healthy categorySlugById and categoriesExpiresAt must NOT be mutated when a later refresh fails.
    let nowMs = 1_760_000_000_000;
    const db = createProgrammableDb({ now: () => nowMs });
    const verificationCache = new ItemCategoryVerificationCache();
    const deduplicator = new BoundedItemViewDeduplicator();

    // Prime categories cache with PHONE_CAT_ID and LAPTOP_CAT_ID.
    const primeRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '198.51.104.1' }),
      {
        now: () => nowMs,
        getAdminClient: () => db.adminClient,
        verificationCache,
        deduplicator,
        rateLimiter: makeFreshLimiter(),
        deploymentLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(primeRes.status, 202);
    assert.equal(db.getCategoryReads(), 1);

    // Trigger refresh via uncached TABLET_CAT_ID while categories endpoint returns error-less 503 with data: [].
    db.setCategoriesResponder(() => ({
      data: [],
      error: null,
      status: 503,
    }));
    const failedRefreshRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({
        ip: '198.51.104.2',
        body: { itemId: TABLET_ITEM_ID, categorySlug: 'tablets' },
      }),
      {
        now: () => nowMs,
        getAdminClient: () => db.adminClient,
        verificationCache,
        deduplicator,
        rateLimiter: makeFreshLimiter(),
        deploymentLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(failedRefreshRes.status, 503);
    assert.equal(db.getCategoryReads(), 2);

    // Previously cached LAPTOP_CAT_ID must still be intact and unexpired (no additional category read needed!).
    nowMs += 1_000;
    const cachedLaptopRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({
        ip: '198.51.104.3',
        body: { itemId: LAPTOP_ITEM_ID, categorySlug: 'laptops' },
      }),
      {
        now: () => nowMs,
        getAdminClient: () => db.adminClient,
        verificationCache,
        deduplicator,
        rateLimiter: makeFreshLimiter(),
        deploymentLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(cachedLaptopRes.status, 202);
    assert.equal(db.getCategoryReads(), 2);
  });

  it('record_item_view void RPC fails closed on null/undefined/empty/malformed/non-2xx envelopes and accepts 200, 201, 204, and omitted status', async () => {
    resetItemViewTelemetryStateForTests();
    const badVoidResponses: Array<{ label: string; response: unknown }> = [
      { label: 'null', response: null },
      { label: 'undefined', response: undefined },
      { label: 'primitive string', response: 'ok' },
      { label: 'primitive number', response: 200 },
      { label: 'array', response: [] },
      { label: 'empty object {}', response: {} },
      { label: 'status only without data or error', response: { status: 200 } },
      { label: 'error-less 503', response: { error: null, status: 503 } },
      { label: 'error-less 500', response: { error: null, status: 500 } },
      { label: 'error-less 429', response: { error: null, status: 429 } },
      { label: 'error-less 0', response: { error: null, status: 0 } },
      { label: 'error-less -0', response: { error: null, status: -0 } },
      { label: 'error-less 403', response: { error: null, status: 403 } },
      { label: 'error-less 302', response: { error: null, status: 302 } },
      { label: 'error-less 199', response: { error: null, status: 199 } },
      { label: 'status null', response: { error: null, status: null } },
      { label: 'status string 503', response: { error: null, status: '503' } },
      { label: 'status string 429', response: { error: null, status: '429' } },
      { label: 'status string 0', response: { error: null, status: '0' } },
      {
        label: 'falsy empty-string error',
        response: { error: '', status: 200 },
      },
      { label: 'falsy false error', response: { error: false, status: 200 } },
      { label: 'falsy 0 error', response: { error: 0, status: 200 } },
      { label: 'revoked proxy', response: makeRevokedProxy() },
      {
        label: 'throwing status getter',
        response: makeThrowingGetterEnvelope('status'),
      },
      {
        label: 'throwing error getter',
        response: makeThrowingGetterEnvelope('error'),
      },
      {
        label: 'throwing data getter',
        response: makeThrowingGetterEnvelope('data'),
      },
    ];

    for (let i = 0; i < badVoidResponses.length; i += 1) {
      const { label, response } = badVoidResponses[i]!;
      const db = createProgrammableDb();
      const deduplicator = new BoundedItemViewDeduplicator();
      const verificationCache = new ItemCategoryVerificationCache();
      const ip = `198.51.105.${(i % 200) + 1}`;

      db.setRecordRpcResponder(() => response);

      const failRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip }),
        {
          getAdminClient: () => db.adminClient,
          deduplicator,
          verificationCache,
          coalescer: new ItemViewWriteCoalescer(),
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(
        failRes.status,
        503,
        `record_item_view must return 503 for ${label}`
      );
      assert.equal(
        ((await failRes.json()) as { code: string }).code,
        'TELEMETRY_UNAVAILABLE'
      );
      assert.equal(
        deduplicator.size,
        0,
        `local dedup claim must be released for ${label}`
      );
      assert.equal(
        db.getReleaseDedupCalls(),
        1,
        `shared dedup claim must be released for ${label}`
      );

      // Restore healthy 204 response and verify replay succeeds on both same and fresh instances.
      db.setRecordRpcResponder(() => ({ error: null, status: 204 }));
      const retryRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip }),
        {
          getAdminClient: () => db.adminClient,
          deduplicator: new BoundedItemViewDeduplicator(),
          verificationCache,
          coalescer: new ItemViewWriteCoalescer(),
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(retryRes.status, 202, `retry after ${label} must succeed`);
      assert.deepEqual(await retryRes.json(), {
        ok: true,
        data: { accepted: true },
      });
    }

    // Valid void responses: 204, 201, 200, '204', and omitted status all return 202 accepted: true.
    const goodVoidResponses: Array<{ label: string; response: unknown }> = [
      { label: 'status 204', response: { error: null, status: 204 } },
      {
        label: 'data null + status 204',
        response: { data: null, error: null, status: 204 },
      },
      { label: 'status 201', response: { error: null, status: 201 } },
      { label: 'status 200', response: { error: null, status: 200 } },
      { label: 'status string 204', response: { error: null, status: '204' } },
      { label: 'omitted status', response: { error: null } },
      { label: 'data null only', response: { data: null } },
    ];

    for (let i = 0; i < goodVoidResponses.length; i += 1) {
      const { label, response } = goodVoidResponses[i]!;
      const db = createProgrammableDb();
      db.setRecordRpcResponder(() => response);

      const okRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip: `198.51.106.${i + 1}` }),
        {
          getAdminClient: () => db.adminClient,
          deduplicator: new BoundedItemViewDeduplicator(),
          verificationCache: new ItemCategoryVerificationCache(),
          coalescer: new ItemViewWriteCoalescer(),
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(
        okRes.status,
        202,
        `record_item_view must return 202 for ${label}`
      );
      assert.deepEqual(await okRes.json(), {
        ok: true,
        data: { accepted: true },
      });
    }
  });

  it('consume_api_rate_limit fails closed with 503 QUOTA_STORE_UNAVAILABLE on bad statuses/envelopes even with valid-looking counter data', async () => {
    resetItemViewTelemetryStateForTests();
    const badQuotaResponses: Array<{ label: string; response: unknown }> = [
      {
        label: 'error-less 503 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: 503 },
      },
      {
        label: 'error-less 500 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: 500 },
      },
      {
        label: 'error-less 429 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: 429 },
      },
      {
        label: 'error-less 204 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: 204 },
      },
      {
        label: 'error-less 0 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: 0 },
      },
      {
        label: 'error-less 403 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: 403 },
      },
      {
        label: 'error-less 302 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: 302 },
      },
      {
        label: 'error-less -0 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: -0 },
      },
      {
        label: 'status null with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: null },
      },
      {
        label: 'status string 503 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: '503' },
      },
      {
        label: 'status string 204 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: '204' },
      },
      {
        label: 'status string 0 with valid data',
        response: { data: VALID_COUNTER_DATA, error: null, status: '0' },
      },
      {
        label: 'falsy empty-string error',
        response: { data: VALID_COUNTER_DATA, error: '', status: 200 },
      },
      { label: 'null response', response: null },
      { label: 'empty object {}', response: {} },
      { label: 'missing data key', response: { error: null, status: 200 } },
      {
        label: 'array data',
        response: { data: [VALID_COUNTER_DATA], error: null, status: 200 },
      },
      { label: 'revoked proxy envelope', response: makeRevokedProxy() },
      {
        label: 'revoked proxy data',
        response: { data: makeRevokedProxy(), error: null, status: 200 },
      },
      {
        label: 'throwing status getter',
        response: makeThrowingGetterEnvelope('status', {
          data: VALID_COUNTER_DATA,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'throwing error getter',
        response: makeThrowingGetterEnvelope('error', {
          data: VALID_COUNTER_DATA,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'throwing data getter',
        response: makeThrowingGetterEnvelope('data', {
          data: VALID_COUNTER_DATA,
          error: null,
          status: 200,
        }),
      },
    ];

    for (let i = 0; i < badQuotaResponses.length; i += 1) {
      const { label, response } = badQuotaResponses[i]!;
      const db = createProgrammableDb();
      db.setRateLimitRpcResponder(() => response);

      // Direct unit assertion on createPostgresAtomicQuotaStore.consumeLimit.
      const store = createPostgresAtomicQuotaStore(db.adminClient);
      assert.ok(store);
      const directResult = await store.consumeLimit(
        'rate:iv:client:test',
        60_000,
        20
      );
      assert.equal(
        directResult,
        null,
        `consumeLimit must return null for ${label}`
      );

      // End-to-end assertion through handleItemViewTelemetryPost.
      const res = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip: `198.51.107.${(i % 200) + 1}` }),
        {
          getAdminClient: () => db.adminClient,
          deduplicator: new BoundedItemViewDeduplicator(),
          verificationCache: new ItemCategoryVerificationCache(),
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(res.status, 503, `handler must return 503 for ${label}`);
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'QUOTA_STORE_UNAVAILABLE');
      assert.equal(
        db.getItemReads(),
        0,
        `must short-circuit before items read on ${label}`
      );
      assert.equal(db.rpcCalls.length, 0, `must not write views on ${label}`);
    }

    // Fail-closed during shared dedup acquisition (rate:iv:dedup:*) releases local dedup claim.
    const dedupOutageDb = createProgrammableDb();
    const localDedup = new BoundedItemViewDeduplicator();
    let failDedupKey = true;
    dedupOutageDb.setRateLimitRpcResponder((args) => {
      if (failDedupKey && args.p_key.startsWith('rate:iv:dedup:')) {
        return { data: VALID_COUNTER_DATA, error: null, status: 503 };
      }
      return { data: VALID_COUNTER_DATA, error: null, status: 200 };
    });

    const dedupFailRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '198.51.108.1' }),
      {
        getAdminClient: () => dedupOutageDb.adminClient,
        deduplicator: localDedup,
        verificationCache: new ItemCategoryVerificationCache(),
        rateLimiter: makeFreshLimiter(),
        deploymentLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(dedupFailRes.status, 503);
    assert.equal(
      ((await dedupFailRes.json()) as { code: string }).code,
      'QUOTA_STORE_UNAVAILABLE'
    );
    assert.equal(localDedup.size, 0);

    failDedupKey = false;
    const dedupRecoveredRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '198.51.108.1' }),
      {
        getAdminClient: () => dedupOutageDb.adminClient,
        deduplicator: localDedup,
        verificationCache: new ItemCategoryVerificationCache(),
        rateLimiter: makeFreshLimiter(),
        deploymentLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(dedupRecoveredRes.status, 202);
    assert.deepEqual(await dedupRecoveredRes.json(), {
      ok: true,
      data: { accepted: true },
    });
  });
});
