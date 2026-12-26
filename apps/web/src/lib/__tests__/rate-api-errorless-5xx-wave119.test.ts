import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RateDataUnavailableError,
  getCategoryDirectoryFacets,
  getMasterProductOffers,
  getMasterProducts,
  getRatePlatformStats,
  getSitemapRows,
  inspectProductOrShopUrl,
  resetRateClientForTests,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';

const UUID_CAT = '11111111-1111-4111-8111-111111114983';
const UUID_MASTER = '22222222-2222-4222-8222-222222224983';
const UUID_MERCHANT = '33333333-3333-4333-8333-333333334983';
const UUID_PRODUCT = '44444444-4444-4444-8444-444444444983';
const UUID_REVIEW = '55555555-5555-4555-8555-555555554983';

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeHostileEnvelopeProxy(): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        throw new Error(`hostile envelope proxy get(${String(prop)})`);
      },
      getPrototypeOf() {
        throw new Error('hostile envelope proxy getPrototypeOf');
      },
      getOwnPropertyDescriptor() {
        throw new Error('hostile envelope proxy getOwnPropertyDescriptor');
      },
    }
  );
}

function makeThrowingGetterObject(
  throwingKey: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...extra };
  Object.defineProperty(obj, throwingKey, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`hostile getter on ${throwingKey}`);
    },
  });
  return obj;
}

type QueryCall = {
  readonly table: string;
  readonly method: 'list' | 'maybeSingle';
  readonly selectCols: string;
  readonly head: boolean;
  readonly countMode: string | null;
  readonly filters: ReadonlyArray<string>;
};

function createWave119MockClient(handlers: {
  readonly tables?: Record<string, (call: QueryCall) => unknown>;
  readonly rpc?: (name: string, args: Record<string, unknown>) => unknown;
}): RateSchemaClient {
  const makeQuery = (table: string) => {
    const filters: string[] = [];
    let selectCols = '*';
    let head = false;
    let countMode: string | null = null;
    const resolve = (method: 'list' | 'maybeSingle') => {
      const fn = handlers.tables?.[table];
      return fn
        ? fn({ table, method, selectCols, head, countMode, filters })
        : { data: [], error: null, status: 200 };
    };
    const builder: Record<string, unknown> = {
      select: (cols?: string, opts?: { count?: string; head?: boolean }) => {
        if (typeof cols === 'string') selectCols = cols;
        if (opts && typeof opts === 'object') {
          if (opts.head === true) head = true;
          if (typeof opts.count === 'string') countMode = opts.count;
        }
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push(`eq:${col}=${String(val)}`);
        return builder;
      },
      neq: (col: string, val: unknown) => {
        filters.push(`neq:${col}=${String(val)}`);
        return builder;
      },
      not: (col: string, op: string, val: unknown) => {
        filters.push(`not:${col}:${op}=${String(val)}`);
        return builder;
      },
      in: (col: string, vals: readonly unknown[]) => {
        filters.push(`in:${col}:${vals.length}`);
        return builder;
      },
      is: (col: string, val: unknown) => {
        filters.push(`is:${col}=${String(val)}`);
        return builder;
      },
      or: (expr: string) => {
        filters.push(`or:${expr}`);
        return builder;
      },
      like: (col: string, pattern: string) => {
        filters.push(`like:${col}=${pattern}`);
        return builder;
      },
      ilike: (col: string, pattern: string) => {
        filters.push(`ilike:${col}=${pattern}`);
        return builder;
      },
      contains: () => builder,
      filter: () => builder,
      gte: () => builder,
      lte: () => builder,
      order: () => builder,
      limit: () => builder,
      range: (from: number, to: number) => {
        filters.push(`range:${from}-${to}`);
        return builder;
      },
      maybeSingle: () => Promise.resolve().then(() => resolve('maybeSingle')),
      then: (
        onFulfilled: (val: unknown) => unknown,
        onRejected?: (err: unknown) => unknown
      ) =>
        Promise.resolve()
          .then(() => resolve('list'))
          .then(onFulfilled, onRejected),
    };
    return builder;
  };

  return {
    from: (table: string) => makeQuery(table),
    rpc: (name: string, args?: Record<string, unknown>) =>
      Promise.resolve().then(() =>
        handlers.rpc
          ? handlers.rpc(name, args ?? {})
          : { data: [], error: null, status: 200 }
      ),
  } as unknown as RateSchemaClient;
}

async function withMockRateClient<T>(
  client: RateSchemaClient,
  fn: () => Promise<T>
): Promise<T> {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub-wave119.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-wave119-key';
  resetRateClientForTests();
  setRateClientForTests(client);
  try {
    return await fn();
  } finally {
    resetRateClientForTests();
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
  }
}

async function withSilencedLogs<T>(fn: () => Promise<T>): Promise<T> {
  const origError = console.error;
  const origWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.error = origError;
    console.warn = origWarn;
  }
}

async function withProtoPollution<T>(
  key: string,
  value: unknown,
  fn: () => T | Promise<T>
): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  const prev = Object.getOwnPropertyDescriptor(proto, key);
  const desc = Object.create(null) as PropertyDescriptor;
  desc.configurable = true;
  desc.writable = true;
  desc.enumerable = false;
  desc.value = value;
  Object.defineProperty(proto, key, desc);
  try {
    return await fn();
  } finally {
    if (prev) {
      const restore = Object.create(null) as Record<string, unknown>;
      for (const k of Object.keys(prev) as Array<keyof PropertyDescriptor>) {
        restore[k] = prev[k];
      }
      Object.defineProperty(proto, key, restore as PropertyDescriptor);
    } else {
      delete proto[key];
    }
  }
}

const SAMPLE_CATEGORY = {
  id: UUID_CAT,
  parent_id: null,
  name: 'Smartphones',
  slug: 'smartphones',
  icon: 'smartphone',
  display_order: 1,
};

function makeMasterRow(id = UUID_MASTER, name = 'Samsung Galaxy S24 Ultra') {
  return {
    id,
    slug: `slug-${id.slice(0, 8)}`,
    name,
    brand: 'Samsung',
    model: 'Galaxy S24 Ultra',
    category_id: UUID_CAT,
    status: 'published',
    min_price: 24_990_000,
    max_price: 27_990_000,
    merchant_count: 3,
    authentic_review_count: 15,
    key_specs: null,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:00.000Z',
  };
}

const ERRORLESS_5XX_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: () => unknown;
}> = [
  {
    label: 'HTTP 503 with data: null',
    make: () => ({ data: null, error: null, status: 503 }),
  },
  {
    label: 'HTTP 503 with data: []',
    make: () => ({ data: [], error: null, status: 503 }),
  },
  {
    label: 'HTTP 502 with string status',
    make: () => ({ data: [], error: null, status: '502' }),
  },
  {
    label: 'HTTP 500 with row payload',
    make: () => ({ data: [{ id: UUID_CAT }], error: null, status: 500 }),
  },
];

const MALFORMED_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: () => unknown;
}> = [
  { label: 'null', make: () => null },
  { label: 'undefined', make: () => undefined },
  { label: 'HTML gateway string', make: () => '<html>502 Bad Gateway</html>' },
  { label: 'empty object', make: () => ({}) },
  { label: 'status-only object', make: () => ({ status: 503 }) },
  { label: 'hostile proxy', make: () => makeHostileEnvelopeProxy() },
  {
    label: 'throwing status getter',
    make: () => makeThrowingGetterObject('status', { data: [], error: null }),
  },
  {
    label: 'throwing count getter',
    make: () =>
      makeThrowingGetterObject('count', {
        data: null,
        error: null,
        status: 200,
      }),
  },
];

const NON_ARRAY_LIST_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: () => unknown;
}> = [
  {
    label: 'null data',
    make: () => ({ data: null, error: null, status: 200 }),
  },
  {
    label: 'plain object data',
    make: () => ({ data: { rows: [] }, error: null, status: 200 }),
  },
  {
    label: 'string data',
    make: () => ({ data: '<html>502</html>', error: null, status: 200 }),
  },
  {
    label: 'revoked proxy data',
    make: () => ({ data: makeRevokedProxy(), error: null, status: 200 }),
  },
];

const NON_RECORD_SINGLE_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: () => unknown;
}> = [
  {
    label: 'undefined data',
    make: () => ({ data: undefined, error: null, status: 200 }),
  },
  {
    label: 'array data',
    make: () => ({ data: [{ id: UUID_CAT }], error: null, status: 200 }),
  },
  {
    label: 'string data',
    make: () => ({ data: '<html>502</html>', error: null, status: 200 }),
  },
  {
    label: 'revoked proxy data',
    make: () => ({ data: makeRevokedProxy(), error: null, status: 200 }),
  },
];

const HEAD_5XX_AND_INVALID_COUNT_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: () => unknown;
}> = [
  {
    label: 'HTTP 503 with count: null',
    make: () => ({ data: null, count: null, error: null, status: 503 }),
  },
  {
    label: 'HTTP 502 with count: 0',
    make: () => ({ data: null, count: 0, error: null, status: 502 }),
  },
  {
    label: 'HTTP 504 string status with count: 10',
    make: () => ({ data: null, count: 10, error: null, status: '504' }),
  },
  {
    label: 'non-null error on 400',
    make: () => ({
      data: null,
      count: null,
      error: { message: 'statement timeout' },
      status: 400,
    }),
  },
  {
    label: 'NaN count on 200',
    make: () => ({ data: null, count: Number.NaN, error: null, status: 200 }),
  },
  {
    label: 'Infinity count on 200',
    make: () => ({
      data: null,
      count: Number.POSITIVE_INFINITY,
      error: null,
      status: 200,
    }),
  },
  {
    label: 'negative count on 200',
    make: () => ({ data: null, count: -1, error: null, status: 200 }),
  },
  {
    label: 'string count on 200',
    make: () => ({ data: null, count: '42', error: null, status: 200 }),
  },
  {
    label: 'undefined count on 200',
    make: () => ({ data: null, count: undefined, error: null, status: 200 }),
  },
  {
    label: 'missing count property on 200',
    make: () => ({ data: null, error: null, status: 200 }),
  },
  ...MALFORMED_ENVELOPES,
];

describe('DOS/Rate#4983: getCategoryDirectoryFacets hardening', () => {
  it('fails closed on categories query 5xx, malformed envelopes, and non-array data while preserving HTTP 200 []', async () => {
    await withSilencedLogs(async () => {
      await withMockRateClient(
        createWave119MockClient({
          tables: {
            categories: () => ({ data: [], error: null, status: 200 }),
          },
        }),
        async () => {
          const res = await getCategoryDirectoryFacets('smartphones');
          assert.equal(res.currentCategory, null);
          assert.deepEqual(res.categories, []);
          assert.deepEqual(res.brands, []);
          assert.equal(res.totalUnfiltered, 0);
        }
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES,
        ...NON_ARRAY_LIST_ENVELOPES,
      ]) {
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              categories: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getCategoryDirectoryFacets('smartphones'),
              RateDataUnavailableError,
              `categories query must reject ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('triggers fallback when get_category_brand_facets RPC returns error-less 5xx or malformed envelope, and throws when fallback also fails', async () => {
    await withSilencedLogs(async () => {
      // Legitimate HTTP 200 empty RPC result must return [] without hitting fallback.
      let fallbackCalledOn200 = false;
      await withMockRateClient(
        createWave119MockClient({
          tables: {
            categories: () => ({
              data: [SAMPLE_CATEGORY],
              error: null,
              status: 200,
            }),
            master_products: () => {
              fallbackCalledOn200 = true;
              return { data: [], error: null, status: 200 };
            },
          },
          rpc: () => ({ data: [], error: null, status: 200 }),
        }),
        async () => {
          const res = await getCategoryDirectoryFacets('smartphones');
          assert.deepEqual(res.brands, []);
          assert.equal(res.totalUnfiltered, 0);
          assert.equal(fallbackCalledOn200, false);
        }
      );

      // Error-less 5xx and malformed RPC responses must fall back to master_products.
      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES.slice(0, 4),
        ...NON_ARRAY_LIST_ENVELOPES.slice(0, 2),
      ]) {
        let fallbackCalled = false;
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              categories: () => ({
                data: [SAMPLE_CATEGORY],
                error: null,
                status: 200,
              }),
              master_products: () => {
                fallbackCalled = true;
                return {
                  data: [
                    { brand: 'Samsung', category_id: UUID_CAT },
                    { brand: 'Samsung', category_id: UUID_CAT },
                  ],
                  error: null,
                  status: 200,
                };
              },
            },
            rpc: () => tc.make(),
          }),
          async () => {
            const res = await getCategoryDirectoryFacets('smartphones');
            assert.equal(
              fallbackCalled,
              true,
              `RPC ${tc.label} must fall back to master_products`
            );
            assert.deepEqual(res.brands, [{ name: 'Samsung', count: 2 }]);
            assert.equal(res.totalUnfiltered, 2);
          }
        );

        // When fallback also returns error-less 5xx, throw RateDataUnavailableError.
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              categories: () => ({
                data: [SAMPLE_CATEGORY],
                error: null,
                status: 200,
              }),
              master_products: () => ({
                data: null,
                error: null,
                status: 503,
              }),
            },
            rpc: () => tc.make(),
          }),
          async () => {
            await assert.rejects(
              () => getCategoryDirectoryFacets('smartphones'),
              RateDataUnavailableError,
              `RPC ${tc.label} + fallback 503 must throw RateDataUnavailableError`
            );
          }
        );
      }

      // Direct fallback query rejects error-less 5xx, malformed, and non-array payloads.
      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES.slice(0, 4),
        ...NON_ARRAY_LIST_ENVELOPES,
      ]) {
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              categories: () => ({
                data: [SAMPLE_CATEGORY],
                error: null,
                status: 200,
              }),
              master_products: () => tc.make(),
            },
            rpc: () => ({
              data: null,
              error: { code: 'PGRST202', message: 'missing rpc' },
              status: 404,
            }),
          }),
          async () => {
            await assert.rejects(
              () => getCategoryDirectoryFacets('smartphones'),
              RateDataUnavailableError,
              `master_products fallback must reject ${tc.label}`
            );
          }
        );
      }
    });
  });
});

describe('DOS/Rate#4983: getMasterProducts category lookup and search_master_products RPC hardening', () => {
  it('hardens category slug maybeSingle lookup while preserving HTTP 200 null and prototype isolation', async () => {
    await withSilencedLogs(async () => {
      await withMockRateClient(
        createWave119MockClient({
          tables: {
            categories: () => ({ data: null, error: null, status: 200 }),
          },
        }),
        async () => {
          const rows = await getMasterProducts({
            categorySlug: 'unknown-cat',
          });
          assert.deepEqual(rows, []);
        }
      );

      await withProtoPollution('id', UUID_CAT, async () => {
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              categories: () => ({ data: {}, error: null, status: 200 }),
            },
          }),
          async () => {
            const rows = await getMasterProducts({
              categorySlug: 'smartphones',
            });
            assert.deepEqual(rows, []);
          }
        );
      });

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES,
        ...NON_RECORD_SINGLE_ENVELOPES,
      ]) {
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              categories: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMasterProducts({ categorySlug: 'smartphones' }),
              RateDataUnavailableError,
              `category lookup must reject ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('triggers fallback on single-variant search_master_products error-less 5xx and preserves HTTP 200 []', async () => {
    await withSilencedLogs(async () => {
      // Legitimate HTTP 200 empty RPC returns [] without calling fallback.
      let fallbackHit = false;
      await withMockRateClient(
        createWave119MockClient({
          tables: {
            categories: () => ({
              data: [SAMPLE_CATEGORY],
              error: null,
              status: 200,
            }),
            master_products: () => {
              fallbackHit = true;
              return { data: [makeMasterRow()], error: null, status: 200 };
            },
            expert_citations: () => ({ data: [], error: null, status: 200 }),
          },
          rpc: () => ({ data: [], error: null, status: 200 }),
        }),
        async () => {
          const rows = await getMasterProducts({ limit: 10 });
          assert.deepEqual(rows, []);
          assert.equal(fallbackHit, false);
        }
      );

      // Error-less 5xx / malformed RPC triggers fallback (recovers on 200, throws on 503).
      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES.slice(0, 4),
        ...NON_ARRAY_LIST_ENVELOPES.slice(0, 2),
      ]) {
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              categories: () => ({
                data: [SAMPLE_CATEGORY],
                error: null,
                status: 200,
              }),
              master_products: () => ({
                data: [makeMasterRow()],
                error: null,
                status: 200,
              }),
              expert_citations: () => ({ data: [], error: null, status: 200 }),
            },
            rpc: () => tc.make(),
          }),
          async () => {
            const rows = await getMasterProducts({ limit: 10 });
            assert.equal(
              rows.length,
              1,
              `single-variant RPC ${tc.label} must fall back to master_products`
            );
          }
        );

        await withMockRateClient(
          createWave119MockClient({
            tables: {
              categories: () => ({
                data: [SAMPLE_CATEGORY],
                error: null,
                status: 200,
              }),
              master_products: () => ({
                data: [],
                error: null,
                status: 503,
              }),
            },
            rpc: () => tc.make(),
          }),
          async () => {
            await assert.rejects(
              () => getMasterProducts({ limit: 10 }),
              RateDataUnavailableError,
              `single-variant RPC ${tc.label} + fallback 503 must throw`
            );
          }
        );
      }
    });
  });

  it('triggers fallback on multi-variant Pass 1 and Pass 2 top-up search_master_products error-less 5xx', async () => {
    await withSilencedLogs(async () => {
      // Pass 1 error-less 5xx on multi-variant search ("s24 ultra" -> ["s24 ultra", "s 24 ultra"]).
      await withMockRateClient(
        createWave119MockClient({
          tables: {
            categories: () => ({
              data: [SAMPLE_CATEGORY],
              error: null,
              status: 200,
            }),
            master_products: () => ({
              data: null,
              error: null,
              status: 503,
            }),
          },
          rpc: () => ({ data: [], error: null, status: 503 }),
        }),
        async () => {
          await assert.rejects(
            () => getMasterProducts({ search: 's24 ultra', limit: 10 }),
            RateDataUnavailableError,
            'multi-variant Pass 1 error-less 503 must fall back and throw on 503'
          );
        }
      );

      // Pass 2 top-up error-less 5xx: Pass 1 variant 0 saturates 150 rows,
      // variant 1 returns 0 rows (leaving 150 budget), Pass 2 top-up returns 503.
      let rpcCallIndex = 0;
      const saturatedPass1Rows = Array.from({ length: 150 }, (_, idx) =>
        makeMasterRow(
          `22222222-2222-4222-8222-${String(idx).padStart(12, '0')}`,
          `Samsung Galaxy S24 Ultra #${idx}`
        )
      );
      await withMockRateClient(
        createWave119MockClient({
          tables: {
            categories: () => ({
              data: [SAMPLE_CATEGORY],
              error: null,
              status: 200,
            }),
            master_products: () => ({
              data: [],
              error: null,
              status: 503,
            }),
          },
          rpc: (_name, args) => {
            rpcCallIndex += 1;
            const offset = Number(args.p_offset ?? 0);
            if (rpcCallIndex === 1 && offset === 0) {
              return { data: saturatedPass1Rows, error: null, status: 200 };
            }
            if (rpcCallIndex === 2 && offset === 0) {
              return { data: [], error: null, status: 200 };
            }
            // Pass 2 top-up call (offset === 150) returns error-less 503.
            return { data: [], error: null, status: 503 };
          },
        }),
        async () => {
          await assert.rejects(
            () => getMasterProducts({ search: 's24 ultra', limit: 10 }),
            RateDataUnavailableError,
            'multi-variant Pass 2 top-up error-less 503 must fall back and throw'
          );
          assert.equal(
            rpcCallIndex,
            3,
            'Pass 2 top-up RPC must have been called'
          );
        }
      );
    });
  });
});

describe('DOS/Rate#4983: sellerExtrasForTrustViewRows (merchant pricing extras) hardening', () => {
  const trustViewRow = {
    product_id: UUID_PRODUCT,
    cluster_id: UUID_MASTER,
    merchant_id: UUID_MERCHANT,
    platform: 'shopee',
    platform_item_id: 'shop-1-item-1',
    title: 'Samsung Galaxy S24 Ultra 256GB',
    url: 'https://shopee.vn/i.100.200',
    current_price: 24_990_000,
    original_price: 27_990_000,
    is_available: true,
    merchant_name: 'Official Store',
    merchant_slug: 'official-store',
    is_official: true,
    merchant_risk_score: 5,
    review_risk_score: 5,
    review_risk_breakdown: null,
    updated_at: '2026-12-20T00:00:00.000Z',
  };

  it('fails closed on merchants pricing metadata 5xx, malformed envelopes, and non-array data while preserving HTTP 200 []', async () => {
    const makeSinglePageTrustView = () => {
      let returned = false;
      return () => {
        if (returned) return { data: [], error: null, status: 200 };
        returned = true;
        return { data: [trustViewRow], error: null, status: 200 };
      };
    };

    await withSilencedLogs(async () => {
      await withMockRateClient(
        createWave119MockClient({
          tables: {
            v_products_with_merchant_trust: makeSinglePageTrustView(),
            merchants: () => ({ data: [], error: null, status: 200 }),
            products: () => ({ data: [], error: null, status: 200 }),
          },
          rpc: () => ({ data: [], error: null, status: 200 }),
        }),
        async () => {
          const offers = await getMasterProductOffers(UUID_MASTER);
          assert.equal(offers.length, 1);
        }
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES,
        ...NON_ARRAY_LIST_ENVELOPES,
      ]) {
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              v_products_with_merchant_trust: makeSinglePageTrustView(),
              merchants: () => tc.make(),
              products: () => ({ data: [], error: null, status: 200 }),
            },
            rpc: () => ({ data: [], error: null, status: 200 }),
          }),
          async () => {
            await assert.rejects(
              () => getMasterProductOffers(UUID_MASTER),
              RateDataUnavailableError,
              `merchant pricing extras must reject ${tc.label}`
            );
          }
        );
      }
    });
  });
});

describe('DOS/Rate#4983: getSitemapRows categories hardening', () => {
  it('fails closed on categories 5xx, malformed envelopes, and non-array data while preserving HTTP 200 []', async () => {
    await withSilencedLogs(async () => {
      await withMockRateClient(
        createWave119MockClient({
          tables: {
            master_products: () => ({ data: [], error: null, status: 200 }),
            merchants: () => ({ data: [], error: null, status: 200 }),
            categories: () => ({ data: [], error: null, status: 200 }),
          },
        }),
        async () => {
          const res = await getSitemapRows();
          assert.equal(res.categorySlugById.size, 0);
        }
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES,
        ...NON_ARRAY_LIST_ENVELOPES,
      ]) {
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              master_products: () => ({ data: [], error: null, status: 200 }),
              merchants: () => ({ data: [], error: null, status: 200 }),
              categories: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getSitemapRows(),
              RateDataUnavailableError,
              `getSitemapRows categories must reject ${tc.label}`
            );
          }
        );
      }
    });
  });
});

describe('DOS/Rate#4983: getRatePlatformStats list and 7 head-count query hardening', () => {
  type StatsOverride = {
    categories?: () => unknown;
    headProducts?: () => unknown;
    headMerchants?: () => unknown;
    headPriceHistory?: () => unknown;
    headReviews?: () => unknown;
    reviewIds?: () => unknown;
    reviewDetails?: () => unknown;
    sampleProducts?: () => unknown;
    headUnanalyzed?: () => unknown;
    headFilteredExplicit?: () => unknown;
    headFilteredDerived?: () => unknown;
  };

  function makeStatsClient(overrides: StatsOverride = {}): RateSchemaClient {
    let masterListReturned = false;
    let itemLinksReturned = false;
    return createWave119MockClient({
      tables: {
        categories: () =>
          overrides.categories
            ? overrides.categories()
            : { data: [SAMPLE_CATEGORY], error: null, status: 200 },
        master_products: (call) => {
          if (call.selectCols.includes('item_id')) {
            if (itemLinksReturned) {
              return { data: [], error: null, status: 200 };
            }
            itemLinksReturned = true;
            return {
              data: [{ id: UUID_MASTER, item_id: null }],
              error: null,
              status: 200,
            };
          }
          if (masterListReturned) {
            return { data: [], error: null, status: 200 };
          }
          masterListReturned = true;
          return { data: [makeMasterRow()], error: null, status: 200 };
        },
        products: (call) => {
          if (call.head) {
            return overrides.headProducts
              ? overrides.headProducts()
              : { data: null, count: 250, error: null, status: 200 };
          }
          return overrides.sampleProducts
            ? overrides.sampleProducts()
            : {
                data: [
                  {
                    id: UUID_PRODUCT,
                    title: 'Samsung Galaxy S24 Ultra 256GB',
                    cluster_id: UUID_MASTER,
                  },
                ],
                error: null,
                status: 200,
              };
        },
        merchants: () =>
          overrides.headMerchants
            ? overrides.headMerchants()
            : { data: null, count: 40, error: null, status: 200 },
        price_history: () =>
          overrides.headPriceHistory
            ? overrides.headPriceHistory()
            : { data: null, count: 5000, error: null, status: 200 },
        reviews: (call) => {
          if (call.head) {
            return overrides.headReviews
              ? overrides.headReviews()
              : { data: null, count: 1200, error: null, status: 200 };
          }
          if (call.selectCols === 'id') {
            return overrides.reviewIds
              ? overrides.reviewIds()
              : { data: [{ id: UUID_REVIEW }], error: null, status: 200 };
          }
          return overrides.reviewDetails
            ? overrides.reviewDetails()
            : {
                data: [
                  {
                    id: UUID_REVIEW,
                    product_id: UUID_PRODUCT,
                    author_name: 'Minh',
                    rating_star: 5,
                    comment: 'Great battery life and sharp display.',
                    created_at: '2026-12-20T00:00:00.000Z',
                    review_flags: [],
                    review_points: [],
                  },
                ],
                error: null,
                status: 200,
              };
        },
        review_flags: (call) => {
          if (call.filters.includes('eq:verdict=unanalyzed')) {
            return overrides.headUnanalyzed
              ? overrides.headUnanalyzed()
              : { data: null, count: 10, error: null, status: 200 };
          }
          if (call.filters.includes('eq:include_in_rating=false')) {
            return overrides.headFilteredExplicit
              ? overrides.headFilteredExplicit()
              : { data: null, count: 20, error: null, status: 200 };
          }
          return overrides.headFilteredDerived
            ? overrides.headFilteredDerived()
            : { data: null, count: 5, error: null, status: 200 };
        },
      },
    });
  }

  it('preserves legitimate HTTP 200 counts including 0, -0 normalization, and null count', async () => {
    await withMockRateClient(
      makeStatsClient({
        headProducts: () => ({
          data: null,
          count: 0,
          error: null,
          status: 200,
        }),
        headMerchants: () => ({
          data: null,
          count: -0,
          error: null,
          status: 200,
        }),
        headPriceHistory: () => ({
          data: null,
          count: null,
          error: null,
          status: 200,
        }),
      }),
      async () => {
        const stats = await getRatePlatformStats();
        assert.equal(stats.listingsCount, 0);
        assert.equal(Object.is(stats.merchantsCount, 0), true);
        assert.equal(stats.priceObservationsCount, 0);
        assert.equal(stats.totalReviewsCount, 1200);
        assert.equal(stats.filteredSeedingCount, 25);
        assert.equal(stats.authenticReviewsCount, 1165);
      }
    );
  });

  it('fails closed on every list query (categories, reviewIds, reviewRows, sampleProds)', async () => {
    const listKeys: ReadonlyArray<keyof StatsOverride> = [
      'categories',
      'reviewIds',
      'reviewDetails',
      'sampleProducts',
    ];

    await withSilencedLogs(async () => {
      for (const key of listKeys) {
        for (const tc of [
          ...ERRORLESS_5XX_ENVELOPES,
          ...MALFORMED_ENVELOPES.slice(0, 4),
          ...NON_ARRAY_LIST_ENVELOPES,
        ]) {
          await withMockRateClient(
            makeStatsClient({ [key]: () => tc.make() }),
            async () => {
              await assert.rejects(
                () => getRatePlatformStats(),
                RateDataUnavailableError,
                `getRatePlatformStats ${key} must reject ${tc.label}`
              );
            }
          );
        }
      }
    });
  });

  it('fails closed on all 7 head-count queries on error-less 5xx, non-null error, non-finite count, and malformed envelopes', async () => {
    const headKeys: ReadonlyArray<keyof StatsOverride> = [
      'headProducts',
      'headMerchants',
      'headPriceHistory',
      'headReviews',
      'headUnanalyzed',
      'headFilteredExplicit',
      'headFilteredDerived',
    ];

    await withSilencedLogs(async () => {
      for (const key of headKeys) {
        for (const tc of HEAD_5XX_AND_INVALID_COUNT_ENVELOPES) {
          await withMockRateClient(
            makeStatsClient({ [key]: () => tc.make() }),
            async () => {
              await assert.rejects(
                () => getRatePlatformStats(),
                RateDataUnavailableError,
                `getRatePlatformStats ${key} must reject ${tc.label}`
              );
            }
          );
        }
      }

      // Prototype pollution on Object.prototype.count cannot supply a missing count.
      await withProtoPollution('count', 999, async () => {
        await withMockRateClient(
          makeStatsClient({
            headMerchants: () => ({ data: null, error: null, status: 200 }),
          }),
          async () => {
            await assert.rejects(
              () => getRatePlatformStats(),
              RateDataUnavailableError,
              'polluted Object.prototype.count must not satisfy missing head count'
            );
          }
        );
      });
    });
  });
});

describe('DOS/Rate#4983: inspectProductOrShopUrl (lookupByUrl) hardening', () => {
  const shopeeUrl = 'https://shopee.vn/product/88201679/24871920101';

  it('fails closed on products listing lookup 5xx, malformed envelopes, and invalid payloads while preserving HTTP 200 [] and null', async () => {
    await withSilencedLogs(async () => {
      for (const okData of [[], null] as const) {
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              products: () => ({ data: okData, error: null, status: 200 }),
              merchants: () => ({ data: [], error: null, status: 200 }),
              master_products: (call) =>
                call.method === 'maybeSingle'
                  ? { data: null, error: null, status: 200 }
                  : { data: [], error: null, status: 200 },
              categories: () => ({
                data: [SAMPLE_CATEGORY],
                error: null,
                status: 200,
              }),
            },
            rpc: () => ({ data: [], error: null, status: 200 }),
          }),
          async () => {
            const res = await inspectProductOrShopUrl(shopeeUrl);
            assert.equal(res.matchedType, 'not_found');
          }
        );
      }

      const invalidListingPayloads: ReadonlyArray<{
        readonly label: string;
        readonly make: () => unknown;
      }> = [
        {
          label: 'undefined data',
          make: () => ({ data: undefined, error: null, status: 200 }),
        },
        {
          label: 'HTML string data',
          make: () => ({ data: '<html>502</html>', error: null, status: 200 }),
        },
        {
          label: 'number data',
          make: () => ({ data: 42, error: null, status: 200 }),
        },
        {
          label: 'Date data',
          make: () => ({ data: new Date(), error: null, status: 200 }),
        },
        {
          label: 'revoked proxy data',
          make: () => ({ data: makeRevokedProxy(), error: null, status: 200 }),
        },
      ];

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES,
        ...invalidListingPayloads,
      ]) {
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              products: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => inspectProductOrShopUrl(shopeeUrl),
              RateDataUnavailableError,
              `inspectProductOrShopUrl products lookup must reject ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('fails closed on master_products maybeSingle lookup 5xx, malformed envelopes, and non-record data while preserving HTTP 200 null draft fallback', async () => {
    const matchedListingRow = {
      id: UUID_PRODUCT,
      cluster_id: UUID_MASTER,
      merchant_id: UUID_MERCHANT,
      platform: 'shopee',
      platform_item_id: '24871920101',
    };

    await withSilencedLogs(async () => {
      // Legitimate HTTP 200 null (draft master) falls back to listing merchant lookup cleanly.
      await withMockRateClient(
        createWave119MockClient({
          tables: {
            products: () => ({
              data: [matchedListingRow],
              error: null,
              status: 200,
            }),
            master_products: (call) =>
              call.method === 'maybeSingle'
                ? { data: null, error: null, status: 200 }
                : { data: [], error: null, status: 200 },
            merchants: () => ({ data: [], error: null, status: 200 }),
            categories: () => ({
              data: [SAMPLE_CATEGORY],
              error: null,
              status: 200,
            }),
          },
          rpc: () => ({ data: [], error: null, status: 200 }),
        }),
        async () => {
          const res = await inspectProductOrShopUrl(shopeeUrl);
          assert.equal(res.matchedType, 'not_found');
          assert.equal(res.masterProduct, null);
        }
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES,
        ...NON_RECORD_SINGLE_ENVELOPES,
      ]) {
        await withMockRateClient(
          createWave119MockClient({
            tables: {
              products: () => ({
                data: [matchedListingRow],
                error: null,
                status: 200,
              }),
              master_products: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => inspectProductOrShopUrl(shopeeUrl),
              RateDataUnavailableError,
              `inspectProductOrShopUrl master_products lookup must reject ${tc.label}`
            );
          }
        );
      }
    });
  });
});
