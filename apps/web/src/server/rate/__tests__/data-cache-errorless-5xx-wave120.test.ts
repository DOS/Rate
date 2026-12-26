import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type { RateSchemaClient } from '@/lib/rate-api';

Object.assign(globalThis, { AsyncLocalStorage });

type IsrGuardsModule = typeof import('@/lib/isr-guards');
type RateApiModule = typeof import('@/lib/rate-api');
type ServerRateIndexModule = typeof import('../index');
type CompareSelectionModule = typeof import('../compare-selection');

let isRateDataUnavailableError!: IsrGuardsModule['isRateDataUnavailableError'];
let isSupabaseEnvConfigured!: IsrGuardsModule['isSupabaseEnvConfigured'];
let resetRateClientForTests!: RateApiModule['resetRateClientForTests'];
let setRateClientForTests!: RateApiModule['setRateClientForTests'];
let serverRate!: ServerRateIndexModule;
let compareSelection!: CompareSelectionModule;

before(async () => {
  ({ isRateDataUnavailableError, isSupabaseEnvConfigured } =
    await import('@/lib/isr-guards'));
  ({ resetRateClientForTests, setRateClientForTests } =
    await import('@/lib/rate-api'));
  serverRate = await import('../index');
  compareSelection = await import('../compare-selection');
});

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
});

interface CacheTrace {
  sets: Array<{ cacheKey: string; value: unknown }>;
  store: Map<string, unknown>;
}

async function withStubIncrementalCache(
  fn: (trace: CacheTrace) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previous = globalRecord.__incrementalCache;
  const trace: CacheTrace = {
    sets: [],
    store: new Map<string, unknown>(),
  };

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(cacheKey: string): Promise<unknown> {
      if (!trace.store.has(cacheKey)) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: {
            body: JSON.stringify(trace.store.get(cacheKey)),
          },
        },
      };
    },
    async set(
      cacheKey: string,
      data: { body?: string; data?: { body?: string } }
    ): Promise<void> {
      const rawBody =
        typeof data?.body === 'string'
          ? data.body
          : typeof data?.data?.body === 'string'
            ? data.data.body
            : null;
      if (rawBody !== null) {
        const parsed: unknown = JSON.parse(rawBody);
        trace.sets.push({ cacheKey, value: parsed });
        trace.store.set(cacheKey, parsed);
      }
    },
  };

  try {
    await fn(trace);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = previous;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
}

async function withSupabaseEnvConfigured(
  fn: () => Promise<void>
): Promise<void> {
  if (isSupabaseEnvConfigured()) {
    await fn();
    return;
  }
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
  try {
    await fn();
  } finally {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
  }
}

function makeThrowingGetterEnvelope(
  prop: 'status' | 'error' | 'data' | 'count'
): object {
  const obj: Record<string, unknown> = {
    data: [],
    error: null,
    count: 0,
    status: 200,
  };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${prop}`);
    },
  });
  return obj;
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

interface RecordedQuery {
  readonly table: string;
  readonly selectCols: string;
  readonly eqFilters: ReadonlyMap<string, unknown>;
  readonly isFilters: ReadonlyMap<string, unknown>;
  readonly gtFilters: ReadonlyMap<string, unknown>;
  readonly neqFilters: ReadonlyMap<string, unknown>;
  readonly inFilters: ReadonlyMap<string, readonly unknown[]>;
  readonly regexFilters: ReadonlyMap<string, string>;
  readonly range: readonly [number, number] | null;
  readonly limit: number | null;
}

function makeFlexibleRateClient(
  handler: (q: RecordedQuery) => unknown
): RateSchemaClient {
  return {
    from(table: string) {
      let selectCols = '';
      const eqFilters = new Map<string, unknown>();
      const isFilters = new Map<string, unknown>();
      const gtFilters = new Map<string, unknown>();
      const neqFilters = new Map<string, unknown>();
      const inFilters = new Map<string, readonly unknown[]>();
      const regexFilters = new Map<string, string>();
      let range: readonly [number, number] | null = null;
      let limit: number | null = null;

      const snapshot = (): RecordedQuery => ({
        table,
        selectCols,
        eqFilters,
        isFilters,
        gtFilters,
        neqFilters,
        inFilters,
        regexFilters,
        range,
        limit,
      });

      const builder: Record<string, unknown> = {
        select(cols?: string) {
          selectCols = typeof cols === 'string' ? cols : '';
          return builder;
        },
        eq(col: string, val: unknown) {
          eqFilters.set(col, val);
          return builder;
        },
        is(col: string, val: unknown) {
          isFilters.set(col, val);
          return builder;
        },
        gt(col: string, val: unknown) {
          gtFilters.set(col, val);
          return builder;
        },
        neq(col: string, val: unknown) {
          neqFilters.set(col, val);
          return builder;
        },
        in(col: string, vals: readonly unknown[]) {
          inFilters.set(col, vals);
          return builder;
        },
        regexMatch(col: string, pattern: string) {
          regexFilters.set(col, pattern);
          return builder;
        },
        order() {
          return builder;
        },
        limit(n: number) {
          limit = n;
          return builder;
        },
        range(from: number, to: number) {
          range = [from, to];
          return builder;
        },
        maybeSingle() {
          return Promise.resolve(handler(snapshot()));
        },
        then(
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null
        ) {
          return Promise.resolve()
            .then(() => handler(snapshot()))
            .then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  } as unknown as RateSchemaClient;
}

const MALFORMED_AND_POISONING_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly build: () => unknown;
}> = [
  { label: 'null envelope', build: () => null },
  { label: 'undefined envelope', build: () => undefined },
  {
    label: 'HTML string envelope',
    build: () => '<html>502 Bad Gateway</html>',
  },
  { label: 'array envelope', build: () => [] },
  {
    label: 'prototype-delegated envelope',
    build: () => Object.create({ data: [] }),
  },
  { label: 'empty object envelope', build: () => ({}) },
  {
    label: 'throwing status getter',
    build: () => makeThrowingGetterEnvelope('status'),
  },
  {
    label: 'throwing error getter',
    build: () => makeThrowingGetterEnvelope('error'),
  },
  {
    label: 'throwing data getter',
    build: () => makeThrowingGetterEnvelope('data'),
  },
  {
    label: 'error-less HTTP 500 with null data',
    build: () => ({ data: null, error: null, status: 500 }),
  },
  {
    label: 'error-less HTTP 502 with empty array data',
    build: () => ({ data: [], error: null, status: 502 }),
  },
  {
    label: 'error-less HTTP 503 with null data',
    build: () => ({ data: null, error: null, status: 503 }),
  },
  {
    label: 'error-less HTTP 504 string status',
    build: () => ({ data: [], error: null, status: '504' }),
  },
  {
    label: 'error-less HTTP 429 rate limit',
    build: () => ({ data: [], error: null, status: 429 }),
  },
  {
    label: 'non-array null data on HTTP 200',
    build: () => ({ data: null, error: null, status: 200 }),
  },
  {
    label: 'non-array object data on HTTP 200',
    build: () => ({ data: { rows: [] }, error: null, status: 200 }),
  },
  {
    label: 'non-array string data on HTTP 200',
    build: () => ({ data: '[]', error: null, status: 200 }),
  },
  {
    label: 'revoked Proxy data on HTTP 200',
    build: () => ({ data: makeRevokedProxy(), error: null, status: 200 }),
  },
  {
    label: 'invalid NaN HTTP status',
    build: () => ({ data: [], error: null, status: Number.NaN }),
  },
];

describe('validateRatePostgrestListEnvelope & compare-selection readDbResult (DOS/Rate#4998)', () => {
  it('validates PostgREST list envelopes strictly while accepting legitimate HTTP 200/206 empty arrays', () => {
    const { validateRatePostgrestListEnvelope } = serverRate;

    for (const tc of MALFORMED_AND_POISONING_ENVELOPES) {
      const res = validateRatePostgrestListEnvelope(tc.build());
      assert.equal(
        res.ok,
        false,
        `validateRatePostgrestListEnvelope must reject ${tc.label}`
      );
    }
    assert.equal(
      validateRatePostgrestListEnvelope(makeRevokedProxy()).ok,
      false,
      'validateRatePostgrestListEnvelope must reject revoked Proxy envelope'
    );

    // HTTP 503 carrying a missing-schema error code must still fail as a server outage
    // while preserving the original error payload for diagnostics.
    const masked503 = validateRatePostgrestListEnvelope({
      data: null,
      error: { code: 'PGRST205', message: 'Could not find the table' },
      status: 503,
    });
    assert.equal(masked503.ok, false);
    assert.equal(masked503.isServerStatusFailure, true);
    assert.equal(masked503.status, 503);
    assert.deepEqual(masked503.error, {
      code: 'PGRST205',
      message: 'Could not find the table',
    });

    // postgrest-js network failure envelope (status: 0 + error) preserves the real cause
    // while error-less status: 0 remains rejected.
    const transportErr = { message: 'TypeError: fetch failed' };
    const transportFailure = validateRatePostgrestListEnvelope({
      data: null,
      error: transportErr,
      status: 0,
    });
    assert.equal(transportFailure.ok, false);
    assert.equal(transportFailure.isServerStatusFailure, true);
    assert.equal(transportFailure.status, 0);
    assert.equal(transportFailure.error, transportErr);
    assert.equal(
      validateRatePostgrestListEnvelope({
        data: [],
        error: null,
        status: 0,
      }).ok,
      false
    );

    // Legitimate HTTP 404 PGRST205 preserves error metadata for missing-schema classification.
    const legitimate404 = validateRatePostgrestListEnvelope({
      data: null,
      error: { code: 'PGRST205', message: 'Could not find the table' },
      status: 404,
    });
    assert.equal(legitimate404.ok, false);
    assert.equal(legitimate404.isServerStatusFailure, false);
    assert.equal(legitimate404.status, 404);

    // Legitimate empty arrays (200, 206, omitted status, null-prototype) pass cleanly.
    const ok200 = validateRatePostgrestListEnvelope({
      data: [],
      error: null,
      status: 200,
    });
    assert.equal(ok200.ok, true);
    assert.deepEqual(ok200.data, []);
    assert.equal(ok200.status, 200);

    const ok206 = validateRatePostgrestListEnvelope({
      data: [{ id: '1' }],
      error: null,
      status: 206,
    });
    assert.equal(ok206.ok, true);
    assert.equal(ok206.status, 206);

    const okNullProto = validateRatePostgrestListEnvelope(
      Object.assign(Object.create(null), { data: [], error: null, status: 200 })
    );
    assert.equal(okNullProto.ok, true);
    assert.deepEqual(okNullProto.data, []);

    const okOmittedStatus = validateRatePostgrestListEnvelope({
      data: [],
      error: null,
    });
    assert.equal(okOmittedStatus.ok, true);
    assert.equal(okOmittedStatus.status, null);
  });

  it('readDbResult exposes envelope validity (ok) and HTTP status without silently coercing invalid envelopes', () => {
    const { readDbResult } = compareSelection;

    for (const invalid of [
      null,
      undefined,
      '<html>503</html>',
      42,
      [],
      Object.create({ data: [] }),
      makeRevokedProxy(),
      {},
      makeThrowingGetterEnvelope('data'),
      makeThrowingGetterEnvelope('error'),
      makeThrowingGetterEnvelope('count'),
      makeThrowingGetterEnvelope('status'),
      { data: [], error: null, status: 0 },
      { data: [], error: null, status: 600 },
      { data: [], error: null, status: Number.NaN },
      { data: [], error: null, status: 'not-a-status' },
      { data: [], error: null, status: null },
    ]) {
      const parsed = readDbResult(invalid);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.status, null);
    }

    const ok502 = readDbResult({
      data: null,
      error: null,
      count: null,
      status: 502,
    });
    assert.equal(ok502.ok, true);
    assert.equal(ok502.status, 502);
    assert.equal(ok502.error, null);

    // postgrest-js rejected fetch envelope (status: 0 with real error) stays readable
    // so assertValidCompareDbListResult preserves the underlying transport message.
    const transportErr = { message: 'TypeError: fetch failed' };
    const okTransport0 = readDbResult({
      data: null,
      error: transportErr,
      count: null,
      status: 0,
    });
    assert.equal(okTransport0.ok, true);
    assert.equal(okTransport0.status, 0);
    assert.equal(okTransport0.error, transportErr);

    const ok200 = readDbResult({
      data: [],
      error: null,
      count: 0,
      status: 200,
    });
    assert.equal(ok200.ok, true);
    assert.equal(ok200.status, 200);
    assert.deepEqual(ok200.data, []);
    assert.equal(ok200.count, 0);

    const okStringStatus = readDbResult({
      data: [],
      error: null,
      status: '503',
    });
    assert.equal(okStringStatus.ok, true);
    assert.equal(okStringStatus.status, 503);

    const okNullProto = readDbResult(
      Object.assign(Object.create(null), {
        data: [],
        error: null,
        count: 0,
        status: 200,
      })
    );
    assert.equal(okNullProto.ok, true);
    assert.equal(okNullProto.status, 200);
  });

  it('ignores polluted Object.prototype error/status/data/count properties on valid envelopes', () => {
    const { validateRatePostgrestListEnvelope } = serverRate;
    const { readDbResult } = compareSelection;

    const pollutedKeys = ['error', 'status', 'data', 'count'] as const;
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    }

    try {
      Object.defineProperty(Object.prototype, 'error', {
        value: { message: 'polluted error' },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Object.prototype, 'status', {
        value: 503,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Object.prototype, 'data', {
        value: ['polluted'],
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Object.prototype, 'count', {
        value: 1,
        configurable: true,
        writable: true,
      });

      // Empty {} must NOT inherit polluted Object.prototype.data or error.
      assert.equal(validateRatePostgrestListEnvelope({}).ok, false);
      assert.equal(readDbResult({}).ok, false);

      // Valid envelope omitting status/error must NOT inherit polluted 503 or error.
      const validList = validateRatePostgrestListEnvelope({ data: [] });
      assert.equal(validList.ok, true);
      assert.equal(validList.status, null);

      const validCompare = readDbResult({ data: [] });
      assert.equal(validCompare.ok, true);
      assert.equal(validCompare.status, null);
      assert.equal(validCompare.error, undefined);
      assert.equal(validCompare.count, undefined);
    } finally {
      for (const key of pollutedKeys) {
        const prev = saved.get(key);
        if (prev) {
          Object.defineProperty(Object.prototype, key, prev);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }
  });
});

describe('_getHomeExpertMasterProducts Data Cache outage guards (DOS/Rate#4998)', () => {
  it('throws RateDataUnavailableError without poisoning Data Cache on error-less 5xx, non-array data, malformed envelopes, and throwing getters', async () => {
    const { getCachedHomeExpertMasterProducts } = serverRate;

    for (const tc of MALFORMED_AND_POISONING_ENVELOPES) {
      await withStubIncrementalCache(async (trace) => {
        setRateClientForTests(
          makeFlexibleRateClient((q) => {
            if (q.table === 'categories') {
              return { data: [], error: null, status: 200 };
            }
            assert.equal(q.table, 'master_products');
            return tc.build();
          })
        );

        await assert.rejects(
          () => getCachedHomeExpertMasterProducts(12),
          (err: unknown) => isRateDataUnavailableError(err),
          `getCachedHomeExpertMasterProducts must reject with RateDataUnavailableError on ${tc.label}`
        );
        assert.equal(
          trace.sets.length,
          0,
          `Data Cache must NOT be written on ${tc.label}`
        );
      });
    }
  });

  it('recovers cleanly after a transient error-less 503 and preserves legitimate HTTP 200 empty arrays', async () => {
    const { getCachedHomeExpertMasterProducts } = serverRate;

    await withStubIncrementalCache(async (trace) => {
      let mode: '503' | 'empty_200' = '503';
      setRateClientForTests(
        makeFlexibleRateClient((q) => {
          if (q.table === 'categories') {
            return { data: [], error: null, status: 200 };
          }
          if (mode === '503') {
            return { data: [], error: null, status: 503 };
          }
          return { data: [], error: null, status: 200 };
        })
      );

      await assert.rejects(
        () => getCachedHomeExpertMasterProducts(12),
        (err: unknown) => isRateDataUnavailableError(err)
      );
      assert.equal(trace.sets.length, 0);

      mode = 'empty_200';
      const emptyResult = await getCachedHomeExpertMasterProducts(12);
      assert.deepEqual(emptyResult, []);
      assert.equal(trace.sets.length, 1);
      assert.deepEqual(trace.sets[0]?.value, []);
    });
  });

  it('does not leak unhandledRejection when categorySlugMapRead fails concurrently with a 503 master_products read', async () => {
    const { getCachedHomeExpertMasterProducts } = serverRate;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      await withStubIncrementalCache(async (trace) => {
        setRateClientForTests(
          makeFlexibleRateClient((q) => {
            if (q.table === 'categories') {
              return Promise.reject(new Error('categories network failure'));
            }
            return { data: null, error: null, status: 503 };
          })
        );

        await assert.rejects(
          () => getCachedHomeExpertMasterProducts(12),
          (err: unknown) => isRateDataUnavailableError(err)
        );
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(unhandled.length, 0);
        assert.equal(trace.sets.length, 0);
      });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('_fetchPopulatedCategorySlugs Data Cache outage guards across all 4 queries (DOS/Rate#4998)', () => {
  const SAMPLE_CATEGORIES = [
    { id: 'cat-1', slug: 'smartphones', display_order: 1 },
    { id: 'cat-2', slug: 'tablets', display_order: 2 },
  ];

  const CORE_FAILURE_CASES = [
    {
      label: 'error-less HTTP 502 with empty array',
      build: () => ({ data: [], error: null, status: 502 }),
    },
    {
      label: 'error-less HTTP 503 with null data',
      build: () => ({ data: null, error: null, status: 503 }),
    },
    {
      label: 'HTTP 503 masked as PGRST205',
      build: () => ({
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 503,
      }),
    },
    {
      label: 'non-array null data on HTTP 200',
      build: () => ({ data: null, error: null, status: 200 }),
    },
    {
      label: 'non-array object data on HTTP 200',
      build: () => ({ data: { rows: [] }, error: null, status: 200 }),
    },
    {
      label: 'malformed null envelope',
      build: () => null,
    },
    {
      label: 'revoked Proxy data on HTTP 200',
      build: () => ({ data: makeRevokedProxy(), error: null, status: 200 }),
    },
    {
      label: 'throwing data getter',
      build: () => makeThrowingGetterEnvelope('data'),
    },
    {
      label: 'throwing status getter',
      build: () => makeThrowingGetterEnvelope('status'),
    },
  ] as const;

  it('hardens Query 1 (categories) and preserves force-dynamic fail-open vs strict ISR fail-closed semantics (#4918)', async () => {
    const {
      getCachedPopulatedCategorySlugs,
      getCachedPopulatedCategorySlugsStrict,
    } = serverRate;

    await withSupabaseEnvConfigured(async () => {
      for (const tc of CORE_FAILURE_CASES) {
        await withStubIncrementalCache(async (trace) => {
          setRateClientForTests(
            makeFlexibleRateClient((q) => {
              assert.equal(q.table, 'categories');
              return tc.build();
            })
          );

          await assert.rejects(
            () => getCachedPopulatedCategorySlugsStrict(),
            (err: unknown) => isRateDataUnavailableError(err),
            `strict categories query must reject on ${tc.label}`
          );
          assert.deepEqual(
            await getCachedPopulatedCategorySlugs(),
            [],
            `force-dynamic fail-open variant must return [] on ${tc.label}`
          );
          assert.equal(
            trace.sets.length,
            0,
            `Data Cache must NOT be poisoned on categories ${tc.label}`
          );
        });
      }
    });
  });

  it('hardens Query 2 (per-category LIMIT 1 probes) without poisoning cache or leaking unhandledRejection', async () => {
    const {
      getCachedPopulatedCategorySlugs,
      getCachedPopulatedCategorySlugsStrict,
    } = serverRate;

    await withSupabaseEnvConfigured(async () => {
      for (const tc of CORE_FAILURE_CASES) {
        await withStubIncrementalCache(async (trace) => {
          setRateClientForTests(
            makeFlexibleRateClient((q) => {
              if (q.table === 'categories') {
                return { data: SAMPLE_CATEGORIES, error: null, status: 200 };
              }
              if (q.isFilters.get('category_id') === null) {
                return { data: [], error: null, status: 200 };
              }
              if (q.eqFilters.get('category_id') === 'cat-1') {
                return { data: [{ id: 'm-1' }], error: null, status: 200 };
              }
              return tc.build();
            })
          );

          await assert.rejects(
            () => getCachedPopulatedCategorySlugsStrict(),
            (err: unknown) => isRateDataUnavailableError(err),
            `strict category probe must reject on ${tc.label}`
          );
          assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
          assert.equal(
            trace.sets.length,
            0,
            `Data Cache must NOT be poisoned on category probe ${tc.label}`
          );
        });
      }
    });
  });

  it('hardens Query 3 (firstNullCatRead) without poisoning cache', async () => {
    const {
      getCachedPopulatedCategorySlugs,
      getCachedPopulatedCategorySlugsStrict,
    } = serverRate;

    await withSupabaseEnvConfigured(async () => {
      for (const tc of CORE_FAILURE_CASES) {
        await withStubIncrementalCache(async (trace) => {
          setRateClientForTests(
            makeFlexibleRateClient((q) => {
              if (q.table === 'categories') {
                return { data: SAMPLE_CATEGORIES, error: null, status: 200 };
              }
              if (q.isFilters.get('category_id') === null) {
                return tc.build();
              }
              return { data: [], error: null, status: 200 };
            })
          );

          await assert.rejects(
            () => getCachedPopulatedCategorySlugsStrict(),
            (err: unknown) => isRateDataUnavailableError(err),
            `strict firstNullCatRead must reject on ${tc.label}`
          );
          assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
          assert.equal(
            trace.sets.length,
            0,
            `Data Cache must NOT be poisoned on firstNullCatRead ${tc.label}`
          );
        });
      }
    });
  });

  it('hardens Query 4 (paginated null-category reads, page >= 1) without poisoning cache', async () => {
    const {
      getCachedPopulatedCategorySlugs,
      getCachedPopulatedCategorySlugsStrict,
    } = serverRate;

    const fullNullPage = Array.from({ length: 1000 }, (_, idx) => ({
      id: `null-row-${idx}`,
      slug: `phone-legacy-${idx}`,
      name: `Phone Legacy ${idx}`,
      model: null,
      category_id: null,
      metadata: { category_slug: 'smartphones' },
      specifications: null,
    }));

    await withSupabaseEnvConfigured(async () => {
      for (const tc of CORE_FAILURE_CASES) {
        await withStubIncrementalCache(async (trace) => {
          setRateClientForTests(
            makeFlexibleRateClient((q) => {
              if (q.table === 'categories') {
                return { data: SAMPLE_CATEGORIES, error: null, status: 200 };
              }
              if (q.isFilters.get('category_id') === null) {
                if (q.range?.[0] === 0) {
                  return { data: fullNullPage, error: null, status: 200 };
                }
                return tc.build();
              }
              return { data: [], error: null, status: 200 };
            })
          );

          await assert.rejects(
            () => getCachedPopulatedCategorySlugsStrict(),
            (err: unknown) => isRateDataUnavailableError(err),
            `strict paginated null-category read must reject on ${tc.label}`
          );
          assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
          assert.equal(
            trace.sets.length,
            0,
            `Data Cache must NOT be poisoned on paginated null-category read ${tc.label}`
          );
        });
      }
    });
  });

  it('preserves legitimate HTTP 200 empty arrays, missing-schema fail-open, and recovery after transient 503', async () => {
    const {
      getCachedPopulatedCategorySlugs,
      getCachedPopulatedCategorySlugsStrict,
    } = serverRate;

    await withSupabaseEnvConfigured(async () => {
      // 1. Legitimate HTTP 200 [] on categories resolves cleanly.
      await withStubIncrementalCache(async (trace) => {
        setRateClientForTests(
          makeFlexibleRateClient(() => ({
            data: [],
            error: null,
            status: 200,
          }))
        );
        assert.deepEqual(await getCachedPopulatedCategorySlugsStrict(), []);
        assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
        assert.equal(trace.sets.length, 1);
        assert.deepEqual(trace.sets[0]?.value, []);
      });

      // 2. Legitimate HTTP 200 [] on probes and null-category query resolves cleanly.
      await withStubIncrementalCache(async (trace) => {
        setRateClientForTests(
          makeFlexibleRateClient((q) => {
            if (q.table === 'categories') {
              return { data: SAMPLE_CATEGORIES, error: null, status: 200 };
            }
            return { data: [], error: null, status: 200 };
          })
        );
        assert.deepEqual(await getCachedPopulatedCategorySlugsStrict(), []);
        assert.equal(trace.sets.length, 1);
        assert.deepEqual(trace.sets[0]?.value, []);
      });

      // 3. Legitimate pre-rollout HTTP 404 PGRST205 fails open on both variants without caching.
      await withStubIncrementalCache(async (trace) => {
        setRateClientForTests(
          makeFlexibleRateClient(() => ({
            data: null,
            error: { code: 'PGRST205', message: 'Could not find the table' },
            status: 404,
          }))
        );
        assert.deepEqual(await getCachedPopulatedCategorySlugsStrict(), []);
        assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
        assert.equal(trace.sets.length, 0);
      });

      // 4. Transient error-less 503 followed by healthy HTTP 200 recovers cleanly.
      await withStubIncrementalCache(async (trace) => {
        let healthy = false;
        setRateClientForTests(
          makeFlexibleRateClient((q) => {
            if (!healthy) {
              return { data: [], error: null, status: 503 };
            }
            if (q.table === 'categories') {
              return { data: SAMPLE_CATEGORIES, error: null, status: 200 };
            }
            if (q.eqFilters.get('category_id') === 'cat-1') {
              return { data: [{ id: 'm-1' }], error: null, status: 200 };
            }
            return { data: [], error: null, status: 200 };
          })
        );

        await assert.rejects(
          () => getCachedPopulatedCategorySlugsStrict(),
          (err: unknown) => isRateDataUnavailableError(err)
        );
        assert.equal(trace.sets.length, 0);

        healthy = true;
        assert.deepEqual(await getCachedPopulatedCategorySlugsStrict(), [
          'smartphones',
        ]);
        assert.equal(trace.sets.length, 1);
        assert.deepEqual(trace.sets[0]?.value, ['smartphones']);
      });
    });
  });
});

describe('readUniqueCompareMaster Data Cache outage guards (DOS/Rate#4998)', () => {
  it('throws RateDataUnavailableError across alias and sibling queries on error-less 5xx, non-array data, malformed envelopes, and throwing getters', async () => {
    const { readUniqueCompareMaster } = compareSelection;

    // Query 1: alias lookup
    for (const tc of MALFORMED_AND_POISONING_ENVELOPES) {
      setRateClientForTests(
        makeFlexibleRateClient((q) => {
          assert.equal(q.table, 'master_products');
          assert.ok(q.regexFilters.has('slug'));
          return tc.build();
        })
      );

      await assert.rejects(
        () => readUniqueCompareMaster('peer'),
        (err: unknown) => isRateDataUnavailableError(err),
        `readUniqueCompareMaster alias query must reject on ${tc.label}`
      );
    }

    // Also verify throwing count getter on alias query.
    setRateClientForTests(
      makeFlexibleRateClient(() => makeThrowingGetterEnvelope('count'))
    );
    await assert.rejects(
      () => readUniqueCompareMaster('peer'),
      (err: unknown) => isRateDataUnavailableError(err)
    );

    // Verify status: 0 transport error and 500 statement timeout preserve error messages.
    setRateClientForTests(
      makeFlexibleRateClient(() => ({
        data: null,
        error: { message: 'TypeError: fetch failed' },
        count: null,
        status: 0,
      }))
    );
    await assert.rejects(
      () => readUniqueCompareMaster('peer'),
      (err: unknown) =>
        isRateDataUnavailableError(err) &&
        err.message.includes('TypeError: fetch failed')
    );

    setRateClientForTests(
      makeFlexibleRateClient(() => ({
        data: null,
        error: {
          code: '57014',
          message: 'canceling statement due to statement timeout',
        },
        count: null,
        status: 500,
      }))
    );
    await assert.rejects(
      () => readUniqueCompareMaster('peer'),
      (err: unknown) =>
        isRateDataUnavailableError(err) &&
        err.message.includes('statement timeout')
    );

    // Query 2: sibling lookup
    for (const tc of MALFORMED_AND_POISONING_ENVELOPES) {
      setRateClientForTests(
        makeFlexibleRateClient((q) => {
          assert.equal(q.table, 'master_products');
          if (q.regexFilters.has('slug')) {
            return {
              data: [{ slug: 'peer-128gb', model_key: 'brand:peer:128gb' }],
              error: null,
              count: 1,
              status: 200,
            };
          }
          assert.ok(q.regexFilters.has('model_key'));
          return tc.build();
        })
      );

      await assert.rejects(
        () => readUniqueCompareMaster('peer'),
        (err: unknown) => isRateDataUnavailableError(err),
        `readUniqueCompareMaster sibling query must reject on ${tc.label}`
      );
    }
  });

  it('preserves legitimate HTTP 200 empty arrays and valid alias resolution', async () => {
    const { readUniqueCompareMaster } = compareSelection;

    // Alias query HTTP 200 [] -> resolves null cleanly.
    setRateClientForTests(
      makeFlexibleRateClient(() => ({
        data: [],
        error: null,
        count: 0,
        status: 200,
      }))
    );
    assert.equal(await readUniqueCompareMaster('missing-phone'), null);

    // Alias query unique match + sibling query HTTP 200 [] -> resolves candidate slug.
    setRateClientForTests(
      makeFlexibleRateClient((q) => {
        if (q.regexFilters.has('slug')) {
          return {
            data: [{ slug: 'peer-128gb', model_key: 'brand:peer:128gb' }],
            error: null,
            count: 1,
            status: 200,
          };
        }
        return { data: [], error: null, status: 200 };
      })
    );
    assert.equal(await readUniqueCompareMaster('peer'), 'peer-128gb');

    // Alias query unique match + sibling query HTTP 200 non-empty -> ambiguous -> null.
    setRateClientForTests(
      makeFlexibleRateClient((q) => {
        if (q.regexFilters.has('slug')) {
          return {
            data: [{ slug: 'peer-128gb', model_key: 'brand:peer:128gb' }],
            error: null,
            count: 1,
            status: 200,
          };
        }
        return { data: [{ slug: 'peer-256gb' }], error: null, status: 200 };
      })
    );
    assert.equal(await readUniqueCompareMaster('peer'), null);
  });

  it('does not poison the 1800s rate-compare-bare-alias Data Cache on transient sibling/alias 503 and recovers cleanly', async () => {
    const { getRequestedComparison } = compareSelection;
    const prevItemModel = process.env.RATE_ITEM_MODEL;
    delete process.env.RATE_ITEM_MODEL;

    const peerRow = {
      id: 'peer-128gb',
      slug: 'peer-128gb',
      name: 'Peer 128GB',
      model_key: 'brand:peer:128gb',
      status: 'published',
      metadata: { category_slug: 'smartphones' },
    };

    try {
      await withStubIncrementalCache(async (trace) => {
        let phase: 'alias_503' | 'sibling_non_array' | 'healthy' = 'alias_503';

        setRateClientForTests(
          makeFlexibleRateClient((q) => {
            if (q.table === 'categories') {
              return { data: [], error: null, status: 200 };
            }
            if (q.table === 'items') {
              return {
                data: null,
                error: { code: 'PGRST205', message: 'Item table unavailable' },
                status: 404,
              };
            }
            // Direct compare lookup via in('slug', ...)
            const inSlugs = q.inFilters.get('slug');
            if (inSlugs) {
              const matched = inSlugs.includes('peer-128gb') ? [peerRow] : [];
              return { data: matched, error: null, status: 200 };
            }
            // Alias regex lookup
            if (q.regexFilters.has('slug')) {
              if (phase === 'alias_503') {
                return { data: [], error: null, count: 0, status: 503 };
              }
              return {
                data: [{ slug: 'peer-128gb', model_key: 'brand:peer:128gb' }],
                error: null,
                count: 1,
                status: 200,
              };
            }
            // Sibling regex lookup
            if (q.regexFilters.has('model_key')) {
              if (phase === 'sibling_non_array') {
                return { data: null, error: null, status: 200 };
              }
              return { data: [], error: null, status: 200 };
            }
            return { data: [], error: null, status: 200 };
          })
        );

        // 1. Alias query error-less 503: degrades request safely without writing alias cache.
        const first = await getRequestedComparison(['peer'], {});
        assert.deepEqual(first.products, []);
        assert.equal(
          trace.sets.some((entry) =>
            entry.cacheKey.includes('rate-compare-bare-alias')
          ),
          false,
          'alias 503 must not write null to rate-compare-bare-alias Data Cache'
        );

        // 2. Sibling query non-array data: still does NOT write alias cache.
        phase = 'sibling_non_array';
        const second = await getRequestedComparison(['peer'], {});
        assert.deepEqual(second.products, []);
        assert.equal(
          trace.sets.some((entry) =>
            entry.cacheKey.includes('rate-compare-bare-alias')
          ),
          false,
          'sibling non-array data must not write null to rate-compare-bare-alias Data Cache'
        );

        // 3. Once healthy, alias recovers peer-128gb and caches the resolved slug cleanly.
        phase = 'healthy';
        const third = await getRequestedComparison(['peer'], {});
        assert.deepEqual(
          third.products.map((row) => row.slug),
          ['peer-128gb']
        );
        const aliasCacheWrites = trace.sets.filter((entry) =>
          entry.cacheKey.includes('rate-compare-bare-alias')
        );
        assert.equal(aliasCacheWrites.length, 1);
        assert.equal(aliasCacheWrites[0]?.value, 'peer-128gb');
      });
    } finally {
      if (prevItemModel === undefined) delete process.env.RATE_ITEM_MODEL;
      else process.env.RATE_ITEM_MODEL = prevItemModel;
    }
  });
});
