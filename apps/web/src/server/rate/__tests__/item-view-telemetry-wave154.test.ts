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
  parseAtomicRateLimitPayload,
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
const TABLET_ITEM_ID = '33333333-4444-4555-8666-777777777777';
const PHONE_CAT_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const LAPTOP_CAT_ID = 'aaaaaaaa-0000-4000-8000-000000000002';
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

function withOwnProto(
  base: Record<string, unknown>,
  enumerable = true
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...base };
  Object.defineProperty(copy, '__proto__', {
    value: { polluted: true },
    enumerable,
    configurable: true,
    writable: true,
  });
  return copy;
}

function withWriteOnlyProp(
  base: Record<string, unknown>,
  prop: string
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...base };
  delete copy[prop];
  Object.defineProperty(copy, prop, {
    set() {
      // Write-only accessor intentionally omits getter.
    },
    enumerable: true,
    configurable: true,
  });
  return copy;
}

function withThrowingGetter(
  base: Record<string, unknown>,
  prop: string
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...base };
  delete copy[prop];
  Object.defineProperty(copy, prop, {
    get() {
      throw new Error(`boom reading ${prop}`);
    },
    enumerable: true,
    configurable: true,
  });
  return copy;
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

function makeFreshLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 500,
    maxBuckets: 500,
  });
}

function createProgrammableDb(options?: { now?: () => number }) {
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
    getReleaseDedupCalls: () => releaseDedupCalls,
    setItemsResponder: (fn: (itemId: string) => unknown) => {
      itemsResponder = fn;
    },
    setCategoriesResponder: (fn: () => unknown) => {
      categoriesResponder = fn;
    },
    setRecordRpcResponder: (fn: () => unknown) => {
      recordRpcResponder = fn;
    },
    setRateLimitRpcResponder: (
      fn: (args: {
        p_key: string;
        p_ttl_ms: number;
        p_limit: number;
        p_block_duration_ms?: number;
      }) => unknown
    ) => {
      rateLimitRpcResponder = fn;
    },
  };
}

describe('item-view-telemetry Wave 154 hardening (DOS/Rate#5450)', () => {
  it('rejects HTTP 205 / "205" across all 4 expectData modes while keeping 204 / "204" allowed only for void', async () => {
    resetItemViewTelemetryStateForTests();

    for (const status of [205, '205', ' 205 '] as const) {
      const nullableRes = validateTelemetryPostgrestEnvelope(
        { data: { id: PHONE_ITEM_ID }, error: null, status },
        { expectData: 'nullable-object' }
      );
      assert.equal(nullableRes.ok, false);
      if (!nullableRes.ok) {
        assert.equal(nullableRes.status, 205);
        assert.equal(nullableRes.reason, 'unexpected_205');
      }

      const nullableNullRes = validateTelemetryPostgrestEnvelope(
        { data: null, error: null, status },
        { expectData: 'nullable-object' }
      );
      assert.equal(nullableNullRes.ok, false);

      const arrayRes = validateTelemetryPostgrestEnvelope(
        {
          data: [{ id: PHONE_CAT_ID, slug: 'smartphones' }],
          error: null,
          status,
        },
        { expectData: 'array' }
      );
      assert.equal(arrayRes.ok, false);

      const objectRes = validateTelemetryPostgrestEnvelope(
        { data: VALID_COUNTER_DATA, error: null, status },
        { expectData: 'object' }
      );
      assert.equal(objectRes.ok, false);

      const voidRes = validateTelemetryPostgrestEnvelope(
        { data: null, error: null, status },
        { expectData: 'void' }
      );
      assert.equal(voidRes.ok, false);
      if (!voidRes.ok) {
        assert.equal(voidRes.status, 205);
        assert.equal(voidRes.reason, 'unexpected_205');
      }
    }

    // 204 / '204' remains valid ONLY for void mode.
    for (const status of [204, '204'] as const) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { error: null, status },
          { expectData: 'void' }
        ).ok,
        true
      );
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

    // End-to-end 205 fails closed across all 4 PostgREST call sites.
    for (const status of [205, '205'] as const) {
      // 1. items.maybeSingle()
      const itemsDb = createProgrammableDb();
      const itemsDedup = new BoundedItemViewDeduplicator();
      itemsDb.setItemsResponder(() => ({
        data: { id: PHONE_ITEM_ID, category_id: PHONE_CAT_ID },
        error: null,
        status,
      }));
      const itemsRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip: '198.51.154.1' }),
        {
          getAdminClient: () => itemsDb.adminClient,
          deduplicator: itemsDedup,
          verificationCache: new ItemCategoryVerificationCache(),
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(itemsRes.status, 503);
      assert.equal(itemsDedup.size, 0);

      // 2. categories.select()
      const catsDb = createProgrammableDb();
      const catsDedup = new BoundedItemViewDeduplicator();
      catsDb.setCategoriesResponder(() => ({
        data: [{ id: PHONE_CAT_ID, slug: 'smartphones' }],
        error: null,
        status,
      }));
      const catsRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip: '198.51.154.2' }),
        {
          getAdminClient: () => catsDb.adminClient,
          deduplicator: catsDedup,
          verificationCache: new ItemCategoryVerificationCache(),
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(catsRes.status, 503);
      assert.equal(catsDedup.size, 0);

      // 3. record_item_view void RPC
      const rpcDb = createProgrammableDb();
      const rpcDedup = new BoundedItemViewDeduplicator();
      rpcDb.setRecordRpcResponder(() => ({
        data: null,
        error: null,
        status,
      }));
      const rpcRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip: '198.51.154.3' }),
        {
          getAdminClient: () => rpcDb.adminClient,
          deduplicator: rpcDedup,
          verificationCache: new ItemCategoryVerificationCache(),
          coalescer: new ItemViewWriteCoalescer(),
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(rpcRes.status, 503);
      assert.equal(rpcDedup.size, 0);
      assert.equal(rpcDb.getReleaseDedupCalls(), 1);

      // 4. consume_api_rate_limit RPC
      const rlDb = createProgrammableDb();
      rlDb.setRateLimitRpcResponder(() => ({
        data: VALID_COUNTER_DATA,
        error: null,
        status,
      }));
      const rlRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip: '198.51.154.4' }),
        {
          getAdminClient: () => rlDb.adminClient,
          deduplicator: new BoundedItemViewDeduplicator(),
          verificationCache: new ItemCategoryVerificationCache(),
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(rlRes.status, 503);
      assert.equal(
        ((await rlRes.json()) as { code: string }).code,
        'QUOTA_STORE_UNAVAILABLE'
      );
    }
  });

  it('rejects own __proto__ properties on envelopes, data records, array elements, and null-prototype objects', () => {
    const jsonProtoEnvelope = JSON.parse(
      '{"__proto__":{"polluted":true},"data":null,"error":null,"status":200}'
    ) as Record<string, unknown>;
    const nonEnumProtoEnvelope = withOwnProto(
      { data: null, error: null, status: 200 },
      false
    );
    const nullProtoWithOwnProto = Object.assign(Object.create(null), {
      data: null,
      error: null,
      status: 200,
    }) as Record<string, unknown>;
    Object.defineProperty(nullProtoWithOwnProto, '__proto__', {
      value: { evil: true },
      enumerable: true,
      configurable: true,
    });

    for (const badEnv of [
      jsonProtoEnvelope,
      nonEnumProtoEnvelope,
      nullProtoWithOwnProto,
    ]) {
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

    // Data payload with own __proto__ rejected in nullable-object, object, void, and array rows.
    const protoRow = withOwnProto({ id: PHONE_ITEM_ID, slug: 'smartphones' });
    const nonEnumProtoRow = withOwnProto(
      { id: PHONE_ITEM_ID, slug: 'smartphones' },
      false
    );
    const protoArray: Array<Record<string, unknown>> = [
      { id: PHONE_CAT_ID, slug: 'smartphones' },
    ];
    Object.defineProperty(protoArray, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    for (const row of [protoRow, nonEnumProtoRow]) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: row, error: null, status: 200 },
          { expectData: 'nullable-object' }
        ).ok,
        false
      );
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: row, error: null, status: 200 },
          { expectData: 'object' }
        ).ok,
        false
      );
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: [row], error: null, status: 200 },
          { expectData: 'array' }
        ).ok,
        false
      );
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: row, error: null, status: 200 },
          { expectData: 'void' }
        ).ok,
        false
      );
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: [row], error: null, status: 200 },
          { expectData: 'void' }
        ).ok,
        false
      );
    }

    assert.equal(
      validateTelemetryPostgrestEnvelope(
        { data: protoArray, error: null, status: 200 },
        { expectData: 'array' }
      ).ok,
      false
    );
    assert.equal(
      validateTelemetryPostgrestEnvelope(
        { data: protoArray, error: null, status: 200 },
        { expectData: 'void' }
      ).ok,
      false
    );
  });

  it('rejects write-only accessors on envelope properties, row properties, array indices, and resists descriptor prototype pollution', () => {
    // Write-only accessors on status, error, and data fail closed across all 4 modes.
    for (const prop of ['status', 'error', 'data'] as const) {
      for (const expectData of [
        'nullable-object',
        'array',
        'object',
        'void',
      ] as const) {
        const base =
          expectData === 'array'
            ? { data: [], error: null, status: 200 }
            : expectData === 'object'
              ? { data: VALID_COUNTER_DATA, error: null, status: 200 }
              : { data: null, error: null, status: 200 };
        const env = withWriteOnlyProp(base, prop);
        assert.equal(
          validateTelemetryPostgrestEnvelope(env, { expectData }).ok,
          false,
          `must reject write-only ${prop} for expectData=${expectData}`
        );
      }
    }

    // Write-only accessor on a data row property fails closed.
    const writeOnlyRow = withWriteOnlyProp(
      { id: PHONE_CAT_ID, slug: 'smartphones' },
      'slug'
    );
    assert.equal(
      validateTelemetryPostgrestEnvelope(
        { data: writeOnlyRow, error: null, status: 200 },
        { expectData: 'nullable-object' }
      ).ok,
      false
    );
    assert.equal(
      validateTelemetryPostgrestEnvelope(
        { data: writeOnlyRow, error: null, status: 200 },
        { expectData: 'object' }
      ).ok,
      false
    );
    assert.equal(
      validateTelemetryPostgrestEnvelope(
        { data: [writeOnlyRow], error: null, status: 200 },
        { expectData: 'array' }
      ).ok,
      false
    );
    assert.equal(
      validateTelemetryPostgrestEnvelope(
        { data: writeOnlyRow, error: null, status: 200 },
        { expectData: 'void' }
      ).ok,
      false
    );

    // Write-only accessor on an array element index fails closed.
    const writeOnlyIndexArray: unknown[] = [
      { id: PHONE_CAT_ID, slug: 'smartphones' },
    ];
    Object.defineProperty(writeOnlyIndexArray, 1, {
      set() {
        // Write-only index accessor.
      },
      enumerable: true,
      configurable: true,
    });
    assert.equal(
      validateTelemetryPostgrestEnvelope(
        { data: writeOnlyIndexArray, error: null, status: 200 },
        { expectData: 'array' }
      ).ok,
      false
    );

    // Polluting Object.prototype.value or Object.prototype.get cannot bypass write-only checks.
    const writeOnlyStatus = withWriteOnlyProp(
      { data: null, error: null, status: 200 },
      'status'
    );
    const writeOnlyTotalHits = withWriteOnlyProp(
      VALID_COUNTER_DATA,
      'totalHits'
    );
    const proto = Object.prototype as Record<string, unknown>;
    const prevValue = Object.getOwnPropertyDescriptor(proto, 'value');
    const prevGet = Object.getOwnPropertyDescriptor(proto, 'get');
    try {
      Object.defineProperty(proto, 'value', {
        value: 'spoofed',
        configurable: true,
        writable: true,
      });
      Object.defineProperty(proto, 'get', {
        value: () => 'spoofed',
        configurable: true,
        writable: true,
      });
      assert.equal(
        validateTelemetryPostgrestEnvelope(writeOnlyStatus, {
          expectData: 'nullable-object',
        }).ok,
        false
      );
      assert.equal(parseAtomicRateLimitPayload(writeOnlyTotalHits, 20), null);
    } finally {
      if (prevValue) {
        Object.defineProperty(proto, 'value', prevValue);
      } else {
        delete proto.value;
      }
      if (prevGet) {
        Object.defineProperty(proto, 'get', prevGet);
      } else {
        delete proto.get;
      }
    }
  });

  it('enforces dense plain-record array elements in expectData: array and preserves healthy categories cache on corrupted refresh', async () => {
    resetItemViewTelemetryStateForTests();

    const sparseCategories: unknown[] = [];
    sparseCategories[0] = { id: PHONE_CAT_ID, slug: 'smartphones' };
    sparseCategories[2] = { id: LAPTOP_CAT_ID, slug: 'laptops' };

    const throwingIndexArray: unknown[] = [
      { id: PHONE_CAT_ID, slug: 'smartphones' },
    ];
    Object.defineProperty(throwingIndexArray, 1, {
      get() {
        throw new Error('boom reading index 1');
      },
      enumerable: true,
      configurable: true,
    });

    class CustomRow {
      id = PHONE_CAT_ID;
      slug = 'smartphones';
    }

    const badArrays: Array<{ label: string; data: unknown }> = [
      { label: 'sparse array with hole', data: sparseCategories },
      { label: 'empty sparse array of length 2', data: new Array(2) },
      {
        label: 'null element',
        data: [{ id: PHONE_CAT_ID, slug: 'smartphones' }, null],
      },
      {
        label: 'undefined element',
        data: [{ id: PHONE_CAT_ID, slug: 'smartphones' }, undefined],
      },
      {
        label: 'primitive string element',
        data: [{ id: PHONE_CAT_ID, slug: 'smartphones' }, 'smartphones'],
      },
      {
        label: 'number element',
        data: [42],
      },
      {
        label: 'nested array element',
        data: [[]],
      },
      {
        label: 'Date element',
        data: [new Date()],
      },
      {
        label: 'class instance element',
        data: [new CustomRow()],
      },
      {
        label: 'revoked proxy element',
        data: [makeRevokedProxy()],
      },
      {
        label: 'row with own __proto__',
        data: [
          { id: PHONE_CAT_ID, slug: 'smartphones' },
          withOwnProto({ id: LAPTOP_CAT_ID, slug: 'laptops' }),
        ],
      },
      {
        label: 'row with throwing getter on slug',
        data: [
          { id: PHONE_CAT_ID, slug: 'smartphones' },
          withThrowingGetter({ id: LAPTOP_CAT_ID, slug: 'laptops' }, 'slug'),
        ],
      },
      {
        label: 'row with throwing getter on unused prop',
        data: [
          withThrowingGetter(
            { id: PHONE_CAT_ID, slug: 'smartphones', extra: 1 },
            'extra'
          ),
        ],
      },
      {
        label: 'row with write-only accessor on id',
        data: [
          withWriteOnlyProp({ id: PHONE_CAT_ID, slug: 'smartphones' }, 'id'),
        ],
      },
      {
        label: 'array with throwing index getter',
        data: throwingIndexArray,
      },
    ];

    for (const { label, data } of badArrays) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data, error: null, status: 200 },
          { expectData: 'array' }
        ).ok,
        false,
        `expectData: array must reject ${label}`
      );
    }

    // Even if Array.prototype[1] is polluted, sparse array fails closed without reading prototype.
    const arrProto = Array.prototype as unknown as Record<string, unknown>;
    const prevIdx1 = Object.getOwnPropertyDescriptor(arrProto, '1');
    try {
      Object.defineProperty(arrProto, '1', {
        value: { id: TABLET_CAT_ID, slug: 'tablets' },
        configurable: true,
        writable: true,
      });
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: sparseCategories, error: null, status: 200 },
          { expectData: 'array' }
        ).ok,
        false
      );
    } finally {
      if (prevIdx1) {
        Object.defineProperty(arrProto, '1', prevIdx1);
      } else {
        delete arrProto['1'];
      }
    }

    // End-to-end: corrupted categories refresh returns 503 and preserves previously cached healthy map.
    let nowMs = 1_770_000_000_000;
    const db = createProgrammableDb({ now: () => nowMs });
    const verificationCache = new ItemCategoryVerificationCache();

    // Prime healthy categories cache (PHONE_CAT_ID and LAPTOP_CAT_ID).
    const primeRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '198.51.154.10' }),
      {
        now: () => nowMs,
        getAdminClient: () => db.adminClient,
        verificationCache,
        deduplicator: new BoundedItemViewDeduplicator(),
        rateLimiter: makeFreshLimiter(),
        deploymentLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(primeRes.status, 202);
    assert.equal(db.getCategoryReads(), 1);

    // Corrupted refresh on uncached TABLET_CAT_ID (sparse / throwing row / __proto__ row) must fail closed.
    for (let i = 0; i < badArrays.length; i += 1) {
      const { label, data } = badArrays[i]!;
      db.setCategoriesResponder(() => ({
        data,
        error: null,
        status: 200,
      }));
      const dedup = new BoundedItemViewDeduplicator();
      const failRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({
          ip: `198.51.155.${i + 1}`,
          body: { itemId: TABLET_ITEM_ID, categorySlug: 'tablets' },
        }),
        {
          now: () => nowMs,
          getAdminClient: () => db.adminClient,
          verificationCache,
          deduplicator: dedup,
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(
        failRes.status,
        503,
        `refreshCategories must fail closed on ${label}`
      );
      assert.equal(dedup.size, 0);
    }

    // Existing healthy LAPTOP_CAT_ID entry in categories cache must still be intact (no category re-read).
    const readsBeforeCachedCheck = db.getCategoryReads();
    nowMs += 1_000;
    const cachedLaptopRes = await handleItemViewTelemetryPost(
      buildBeaconRequest({
        ip: '198.51.154.99',
        body: { itemId: LAPTOP_ITEM_ID, categorySlug: 'laptops' },
      }),
      {
        now: () => nowMs,
        getAdminClient: () => db.adminClient,
        verificationCache,
        deduplicator: new BoundedItemViewDeduplicator(),
        rateLimiter: makeFreshLimiter(),
        deploymentLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(cachedLaptopRes.status, 202);
    assert.equal(db.getCategoryReads(), readsBeforeCachedCheck);
  });

  it('validates non-null/non-undefined data in expectData: void as safe plain record or dense plain-record array', async () => {
    resetItemViewTelemetryStateForTests();

    // Valid void envelopes: omitted, null, undefined, plain record, null-proto record, dense array of plain records.
    const validVoidEnvelopes: unknown[] = [
      { error: null, status: 204 },
      { data: null, error: null, status: 204 },
      { data: undefined, error: null, status: 204 },
      { data: { recorded: true }, error: null, status: 200 },
      {
        data: Object.assign(Object.create(null), { recorded: true }),
        error: null,
        status: 200,
      },
      { data: [], error: null, status: 200 },
      { data: [{ recorded: true }], error: null, status: 200 },
    ];
    for (const env of validVoidEnvelopes) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(env, { expectData: 'void' }).ok,
        true
      );
    }

    // Invalid non-null/non-undefined data payloads for void mode.
    const sparseArr: unknown[] = [];
    sparseArr[0] = { ok: true };
    sparseArr[2] = { ok: true };
    const invalidVoidData: unknown[] = [
      '<html>502 Bad Gateway</html>',
      '',
      0,
      123,
      true,
      false,
      Symbol('bad'),
      new Date(),
      new Map(),
      new Set(),
      makeRevokedProxy(),
      withOwnProto({ ok: true }),
      withWriteOnlyProp({ ok: true }, 'ok'),
      withThrowingGetter({ ok: true }, 'ok'),
      sparseArr,
      [null],
      ['not-an-object'],
      [withOwnProto({ ok: true })],
      [withThrowingGetter({ ok: true }, 'ok')],
      [withWriteOnlyProp({ ok: true }, 'ok')],
    ];
    for (const badData of invalidVoidData) {
      assert.equal(
        validateTelemetryPostgrestEnvelope(
          { data: badData, error: null, status: 200 },
          { expectData: 'void' }
        ).ok,
        false
      );
    }

    // End-to-end record_item_view returning non-record string data fails closed with 503 and releases dedup.
    const db = createProgrammableDb();
    const dedup = new BoundedItemViewDeduplicator();
    db.setRecordRpcResponder(() => ({
      data: '<html>unexpected proxy body</html>',
      error: null,
      status: 200,
    }));
    const res = await handleItemViewTelemetryPost(
      buildBeaconRequest({ ip: '198.51.154.20' }),
      {
        getAdminClient: () => db.adminClient,
        deduplicator: dedup,
        verificationCache: new ItemCategoryVerificationCache(),
        coalescer: new ItemViewWriteCoalescer(),
        rateLimiter: makeFreshLimiter(),
        deploymentLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(res.status, 503);
    assert.equal(dedup.size, 0);
    assert.equal(db.getReleaseDedupCalls(), 1);
  });

  it('requires itemRow.id to be a strict own string matching itemId in ItemCategoryVerificationCache.verify or fails closed with db_error', async () => {
    resetItemViewTelemetryStateForTests();

    // Uppercase / whitespace-padded matching id succeeds.
    const matchingDb = createProgrammableDb();
    matchingDb.setItemsResponder(() => ({
      data: {
        id: `  ${PHONE_ITEM_ID.toUpperCase()}  `,
        category_id: PHONE_CAT_ID,
      },
      error: null,
      status: 200,
    }));
    const matchingCache = new ItemCategoryVerificationCache();
    const matchResult = await matchingCache.verify(
      matchingDb.rateSchema,
      PHONE_ITEM_ID,
      'smartphones'
    );
    assert.deepEqual(matchResult, {
      kind: 'ok',
      categorySlug: 'smartphones',
    });

    // Invalid or mismatched itemRow.id cases must fail closed with { kind: 'db_error' } (503, no cache poisoning).
    const badItemRows: Array<{ label: string; row: Record<string, unknown> }> =
      [
        {
          label: 'mismatched UUID',
          row: { id: LAPTOP_ITEM_ID, category_id: PHONE_CAT_ID },
        },
        {
          label: 'missing id property',
          row: { category_id: PHONE_CAT_ID },
        },
        {
          label: 'null id',
          row: { id: null, category_id: PHONE_CAT_ID },
        },
        {
          label: 'numeric id',
          row: { id: 12345, category_id: PHONE_CAT_ID },
        },
        {
          label: 'empty string id',
          row: { id: '', category_id: PHONE_CAT_ID },
        },
        {
          label: 'control char in id',
          row: { id: `${PHONE_ITEM_ID}\n`, category_id: PHONE_CAT_ID },
        },
        {
          label: 'lone surrogate in id',
          row: { id: `${PHONE_ITEM_ID}\uD800`, category_id: PHONE_CAT_ID },
        },
        {
          label: 'write-only accessor id',
          row: withWriteOnlyProp(
            { id: PHONE_ITEM_ID, category_id: PHONE_CAT_ID },
            'id'
          ),
        },
        {
          label: 'throwing getter id',
          row: withThrowingGetter(
            { id: PHONE_ITEM_ID, category_id: PHONE_CAT_ID },
            'id'
          ),
        },
        {
          label: 'own __proto__ on item row',
          row: withOwnProto({ id: PHONE_ITEM_ID, category_id: PHONE_CAT_ID }),
        },
      ];

    for (let i = 0; i < badItemRows.length; i += 1) {
      const { label, row } = badItemRows[i]!;
      const db = createProgrammableDb();
      const cache = new ItemCategoryVerificationCache();
      const dedup = new BoundedItemViewDeduplicator({
        windowMs: ITEM_VIEW_DEDUP_WINDOW_MS,
      });
      const ip = `198.51.156.${i + 1}`;

      db.setItemsResponder(() => ({
        data: row,
        error: null,
        status: 200,
      }));

      // Direct verification check.
      const verifyResult = await cache.verify(
        db.rateSchema,
        PHONE_ITEM_ID,
        'smartphones'
      );
      assert.deepEqual(
        verifyResult,
        { kind: 'db_error' },
        `verify must return db_error for ${label}`
      );

      // End-to-end handler returns 503 and releases dedup claim.
      const failRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip }),
        {
          getAdminClient: () => db.adminClient,
          verificationCache: cache,
          deduplicator: dedup,
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(failRes.status, 503, `handler must return 503 for ${label}`);
      assert.equal(dedup.size, 0);
      assert.equal(db.rpcCalls.length, 0);

      // Restoring healthy row succeeds immediately (no poisoned positive/negative cache).
      db.setItemsResponder(() => ({
        data: { id: PHONE_ITEM_ID, category_id: PHONE_CAT_ID },
        error: null,
        status: 200,
      }));
      const retryRes = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip }),
        {
          getAdminClient: () => db.adminClient,
          verificationCache: cache,
          deduplicator: dedup,
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(
        retryRes.status,
        202,
        `healthy replay must succeed after ${label}`
      );
    }

    // Inherited Object.prototype.id cannot satisfy itemRow.id check.
    const proto = Object.prototype as Record<string, unknown>;
    const prevId = Object.getOwnPropertyDescriptor(proto, 'id');
    try {
      Object.defineProperty(proto, 'id', {
        value: PHONE_ITEM_ID,
        configurable: true,
        writable: true,
      });
      const db = createProgrammableDb();
      db.setItemsResponder(() => ({
        data: { category_id: PHONE_CAT_ID },
        error: null,
        status: 200,
      }));
      const cache = new ItemCategoryVerificationCache();
      assert.deepEqual(
        await cache.verify(db.rateSchema, PHONE_ITEM_ID, 'smartphones'),
        { kind: 'db_error' }
      );
    } finally {
      if (prevId) {
        Object.defineProperty(proto, 'id', prevId);
      } else {
        delete proto.id;
      }
    }
  });

  it('rejects -0, own __proto__, and write-only accessors in parseAtomicRateLimitPayload and consume_api_rate_limit', async () => {
    resetItemViewTelemetryStateForTests();

    // Sanity check valid payloads (numbers, digit strings, null-prototype record).
    assert.deepEqual(parseAtomicRateLimitPayload(VALID_COUNTER_DATA, 20), {
      totalHits: 1,
      timeToExpireSec: 60,
      isBlocked: false,
      timeToBlockExpireSec: 0,
    });
    assert.deepEqual(
      parseAtomicRateLimitPayload(
        Object.assign(Object.create(null), {
          totalHits: '21',
          timeToExpire: '0',
          timeToBlockExpire: '0',
          isBlocked: false,
        }),
        20
      ),
      {
        totalHits: 21,
        timeToExpireSec: 1,
        isBlocked: true,
        timeToBlockExpireSec: 1,
      }
    );

    const badPayloads: Array<{ label: string; payload: unknown }> = [
      {
        label: 'totalHits = -0',
        payload: { ...VALID_COUNTER_DATA, totalHits: -0 },
      },
      {
        label: 'timeToExpire = -0',
        payload: { ...VALID_COUNTER_DATA, timeToExpire: -0 },
      },
      {
        label: 'timeToBlockExpire = -0',
        payload: { ...VALID_COUNTER_DATA, timeToBlockExpire: -0 },
      },
      {
        label: 'timeToExpire = "-0"',
        payload: { ...VALID_COUNTER_DATA, timeToExpire: '-0' },
      },
      {
        label: 'timeToBlockExpire = "-0"',
        payload: { ...VALID_COUNTER_DATA, timeToBlockExpire: '-0' },
      },
      {
        label: 'own enumerable __proto__',
        payload: withOwnProto(VALID_COUNTER_DATA, true),
      },
      {
        label: 'own non-enumerable __proto__',
        payload: withOwnProto(VALID_COUNTER_DATA, false),
      },
      {
        label: 'JSON.parse __proto__',
        payload: JSON.parse(
          '{"__proto__":{"polluted":true},"totalHits":1,"timeToExpire":60,"isBlocked":false,"timeToBlockExpire":0}'
        ),
      },
      {
        label: 'write-only totalHits',
        payload: withWriteOnlyProp(VALID_COUNTER_DATA, 'totalHits'),
      },
      {
        label: 'write-only timeToExpire',
        payload: withWriteOnlyProp(VALID_COUNTER_DATA, 'timeToExpire'),
      },
      {
        label: 'write-only timeToBlockExpire',
        payload: withWriteOnlyProp(VALID_COUNTER_DATA, 'timeToBlockExpire'),
      },
      {
        label: 'write-only isBlocked',
        payload: withWriteOnlyProp(VALID_COUNTER_DATA, 'isBlocked'),
      },
      {
        label: 'throwing getter totalHits',
        payload: withThrowingGetter(VALID_COUNTER_DATA, 'totalHits'),
      },
      {
        label: 'throwing getter timeToExpire',
        payload: withThrowingGetter(VALID_COUNTER_DATA, 'timeToExpire'),
      },
      {
        label: 'throwing getter timeToBlockExpire',
        payload: withThrowingGetter(VALID_COUNTER_DATA, 'timeToBlockExpire'),
      },
      {
        label: 'throwing getter isBlocked',
        payload: withThrowingGetter(VALID_COUNTER_DATA, 'isBlocked'),
      },
    ];

    for (let i = 0; i < badPayloads.length; i += 1) {
      const { label, payload } = badPayloads[i]!;
      assert.equal(
        parseAtomicRateLimitPayload(payload, 20),
        null,
        `parseAtomicRateLimitPayload must reject ${label}`
      );

      // End-to-end through createPostgresAtomicQuotaStore and handleItemViewTelemetryPost.
      const db = createProgrammableDb();
      db.setRateLimitRpcResponder(() => ({
        data: payload,
        error: null,
        status: 200,
      }));
      const store = createPostgresAtomicQuotaStore(db.adminClient);
      assert.ok(store);
      assert.equal(
        await store.consumeLimit('rate:iv:client:wave154', 60_000, 20),
        null,
        `consumeLimit must return null for ${label}`
      );

      const res = await handleItemViewTelemetryPost(
        buildBeaconRequest({ ip: `198.51.157.${i + 1}` }),
        {
          getAdminClient: () => db.adminClient,
          deduplicator: new BoundedItemViewDeduplicator(),
          verificationCache: new ItemCategoryVerificationCache(),
          rateLimiter: makeFreshLimiter(),
          deploymentLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(res.status, 503, `handler must return 503 for ${label}`);
      assert.equal(
        ((await res.json()) as { code: string }).code,
        'QUOTA_STORE_UNAVAILABLE'
      );
    }
  });
});
