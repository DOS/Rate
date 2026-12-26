import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RateDataUnavailableError,
  compareMasterProducts,
  fetchAllRows,
  fetchUpToLimitRows,
  getCategorySlugMap,
  getMasterPlaceDetail,
  getMasterPlaceDetailsBatch,
  getMasterProductBySlug,
  getMasterProductSiblings,
  getMasterProducts,
  getMerchantProfileBase,
  getMerchantsList,
  getPlaceBranchSiblings,
  getPublishedMasterProductCategorySlug,
  isPublishedMasterProduct,
  resetRateClientForTests,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';

const UUID_A = '11111111-1111-4111-8111-111111114964';
const UUID_B = '22222222-2222-4222-8222-222222224964';
const UUID_C = '33333333-3333-4333-8333-333333334964';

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
        // Allow JS Promise resolution to treat this object as a non-thenable
        // value so it reaches parseRateQueryEnvelope, where traps fail closed.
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
  readonly filters: ReadonlyArray<string>;
};

function createEnvelopeMockClient(handlers: {
  readonly tables?: Record<string, (call: QueryCall) => unknown>;
  readonly rpc?: (name: string) => unknown;
}): RateSchemaClient {
  const makeQuery = (table: string) => {
    const filters: string[] = [];
    const resolve = (method: 'list' | 'maybeSingle') => {
      const fn = handlers.tables?.[table];
      return fn ? fn({ table, method, filters }) : { data: [], error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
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
    rpc: (name: string) =>
      Promise.resolve().then(() =>
        handlers.rpc ? handlers.rpc(name) : { data: [], error: null }
      ),
  } as unknown as RateSchemaClient;
}

async function withMockRateClient<T>(
  client: RateSchemaClient,
  fn: () => Promise<T>
): Promise<T> {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub-wave118.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-wave118-key';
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

async function withSilencedErrorLogs<T>(fn: () => Promise<T>): Promise<T> {
  const origError = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = origError;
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

const MALFORMED_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: () => unknown;
}> = [
  { label: 'null', make: () => null },
  { label: 'undefined', make: () => undefined },
  { label: 'string HTML', make: () => '<html>502 Bad Gateway</html>' },
  { label: 'number', make: () => 503 },
  { label: 'array', make: () => [] },
  { label: 'empty object', make: () => ({}) },
  { label: 'status-only object', make: () => ({ status: 503 }) },
  { label: 'Date instance', make: () => new Date() },
  { label: 'hostile proxy', make: () => makeHostileEnvelopeProxy() },
  {
    label: 'throwing status getter',
    make: () => makeThrowingGetterObject('status', { data: [], error: null }),
  },
  {
    label: 'throwing data getter',
    make: () => makeThrowingGetterObject('data', { error: null, status: 200 }),
  },
  {
    label: 'throwing error getter',
    make: () => makeThrowingGetterObject('error', { data: [], status: 200 }),
  },
];

const ERRORLESS_5XX_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: () => unknown;
}> = [
  {
    label: 'HTTP 500 with data: []',
    make: () => ({ data: [], error: null, status: 500 }),
  },
  {
    label: 'HTTP 502 with data: null',
    make: () => ({ data: null, error: null, status: 502 }),
  },
  {
    label: 'HTTP 503 numeric',
    make: () => ({ data: [], error: null, status: 503 }),
  },
  {
    label: 'HTTP 503 string',
    make: () => ({ data: [], error: null, status: '503' }),
  },
  {
    label: 'HTTP 504 with rows',
    make: () => ({ data: [{ id: UUID_A }], error: null, status: 504 }),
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
    label: 'undefined data',
    make: () => ({ data: undefined, error: null, status: 200 }),
  },
  {
    label: 'string data',
    make: () => ({ data: '<html>502</html>', error: null, status: 200 }),
  },
  {
    label: 'object data',
    make: () => ({ data: { rows: [] }, error: null, status: 200 }),
  },
  {
    label: 'number data',
    make: () => ({ data: 42, error: null, status: 200 }),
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
    label: 'string data',
    make: () => ({ data: '<html>502</html>', error: null, status: 200 }),
  },
  {
    label: 'array data',
    make: () => ({ data: [{ id: UUID_A }], error: null, status: 200 }),
  },
  {
    label: 'number data',
    make: () => ({ data: 123, error: null, status: 200 }),
  },
  {
    label: 'boolean data',
    make: () => ({ data: true, error: null, status: 200 }),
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

describe('DOS/Rate#4964: fetchUpToLimitRows and fetchAllRows envelope hardening', () => {
  const pagedRunners: ReadonlyArray<{
    readonly name: string;
    readonly run: <T>(
      buildPage: (from: number, to: number) => PromiseLike<unknown>
    ) => Promise<T[]>;
  }> = [
    {
      name: 'fetchUpToLimitRows',
      run: <T>(buildPage: (from: number, to: number) => PromiseLike<unknown>) =>
        fetchUpToLimitRows<T>('test_paged', 20, buildPage as never, 5, false),
    },
    {
      name: 'fetchAllRows',
      run: <T>(buildPage: (from: number, to: number) => PromiseLike<unknown>) =>
        fetchAllRows<T>('test_paged', buildPage as never, 5, false),
    },
  ];

  for (const runner of pagedRunners) {
    it(`${runner.name} rejects non-record and unreadable envelopes on page 1 and page 2`, async () => {
      for (const tc of MALFORMED_ENVELOPES) {
        await assert.rejects(
          () => runner.run(async () => tc.make()),
          RateDataUnavailableError,
          `${runner.name} page 1 must reject ${tc.label}`
        );

        let calls = 0;
        await assert.rejects(
          () =>
            runner.run(async () => {
              calls += 1;
              if (calls === 1) {
                return {
                  data: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
                  error: null,
                  count: 10,
                };
              }
              return tc.make();
            }),
          RateDataUnavailableError,
          `${runner.name} page 2 must reject ${tc.label} instead of returning partial rows`
        );
      }
    });

    it(`${runner.name} rejects error-less 5xx and PGRST103 with 5xx error/response status on from > 0`, async () => {
      for (const tc of ERRORLESS_5XX_ENVELOPES) {
        await assert.rejects(
          () => runner.run(async () => tc.make()),
          RateDataUnavailableError,
          `${runner.name} must reject ${tc.label}`
        );
      }

      const pgrst103Outages: ReadonlyArray<{
        label: string;
        make: () => unknown;
      }> = [
        {
          label: 'PGRST103 with error.status 503 and response status 200',
          make: () => ({
            data: null,
            error: {
              code: 'PGRST103',
              status: 503,
              message: 'service unavailable',
            },
            status: 200,
          }),
        },
        {
          label:
            'PGRST103 with string error.status 502 and response status 200',
          make: () => ({
            data: null,
            error: { code: ' pgrst103 ', status: '502' },
            status: 200,
          }),
        },
        {
          label: 'PGRST103 with response status 503',
          make: () => ({
            data: null,
            error: { code: 'PGRST103', message: 'range' },
            status: 503,
          }),
        },
        {
          label: 'PGRST103 with throwing error.status getter',
          make: () => ({
            data: null,
            error: makeThrowingGetterObject('status', { code: 'PGRST103' }),
            status: 200,
          }),
        },
        {
          label: 'PGRST103 attached to RateDataUnavailableError',
          make: () => ({
            data: null,
            error: Object.assign(
              new RateDataUnavailableError('inner', { message: 'outage' }),
              { code: 'PGRST103' }
            ),
            status: 200,
          }),
        },
      ];

      for (const tc of pgrst103Outages) {
        await assert.rejects(
          () =>
            runner.run(async (from) => {
              if (from === 0) {
                return {
                  data: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
                  error: null,
                  count: 10,
                };
              }
              return tc.make();
            }),
          RateDataUnavailableError,
          `${runner.name} must reject ${tc.label}`
        );
      }

      // Legitimate PGRST103 on from > 0 with status < 500 still ends pagination cleanly.
      const legitRows = await runner.run<{ id: number }>(async (from) => {
        if (from === 0) {
          return {
            data: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
            error: null,
            count: 10,
          };
        }
        return {
          data: null,
          error: {
            code: 'PGRST103',
            status: 416,
            message: 'Requested range not satisfiable',
          },
          status: 416,
          count: null,
        };
      });
      assert.equal(legitRows.length, 5);

      // PGRST103 on from === 0 still throws.
      await assert.rejects(
        () =>
          runner.run(async () => ({
            data: null,
            error: {
              code: 'PGRST103',
              status: 416,
              message: 'Requested range not satisfiable',
            },
            status: 416,
          })),
        RateDataUnavailableError
      );
    });

    it(`${runner.name} throws on non-null non-undefined non-array data and stays isolated from prototype pollution`, async () => {
      const nonArrayPayloads: ReadonlyArray<{
        label: string;
        make: () => unknown;
      }> = [
        { label: 'string', make: () => '<html>502</html>' },
        { label: 'plain object', make: () => ({ id: 1 }) },
        { label: 'number', make: () => 42 },
        { label: 'boolean', make: () => true },
        { label: 'hostile proxy', make: () => makeHostileEnvelopeProxy() },
      ];

      for (const tc of nonArrayPayloads) {
        await assert.rejects(
          () =>
            runner.run(async () => ({
              data: tc.make(),
              error: null,
              status: 200,
            })),
          RateDataUnavailableError,
          `${runner.name} must reject non-array data (${tc.label})`
        );
      }

      // data: null / undefined with HTTP 200 and error: null still terminates as empty page.
      const fromNull = await runner.run(async () => ({
        data: null,
        error: null,
        status: 200,
      }));
      assert.deepEqual(fromNull, []);

      // Prototype pollution cannot inject status, error, code: 'PGRST103',
      // message, or get/set descriptor traps into paged reads.
      await withProtoPollution('status', 503, async () => {
        const rows = await runner.run<{ id: number }>(async () => ({
          data: [{ id: 1 }],
          error: null,
          count: 1,
        }));
        assert.deepEqual(rows, [{ id: 1 }]);
      });

      await withProtoPollution(
        'error',
        { message: 'polluted error' },
        async () => {
          const rows = await runner.run<{ id: number }>(async () => ({
            data: [{ id: 1 }],
            count: 1,
          }));
          assert.deepEqual(rows, [{ id: 1 }]);
        }
      );

      await withProtoPollution('code', 'PGRST103', async () => {
        await assert.rejects(
          () =>
            runner.run(async (from) => {
              if (from === 0) {
                return {
                  data: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
                  error: null,
                  count: 10,
                };
              }
              return {
                data: null,
                error: { message: 'Permission denied' },
                status: 403,
              };
            }),
          RateDataUnavailableError,
          `${runner.name} must not treat polluted Object.prototype.code as PGRST103`
        );
      });

      await withProtoPollution('message', 'POLLUTED_MSG', async () => {
        await assert.rejects(
          () =>
            runner.run(async () => ({
              data: null,
              error: 'real upstream text',
              status: 503,
            })),
          (err: unknown) =>
            err instanceof RateDataUnavailableError &&
            err.message.includes('real upstream text') &&
            !err.message.includes('POLLUTED_MSG')
        );
      });

      await withProtoPollution(
        'get',
        () => {
          throw new Error('polluted get');
        },
        async () => {
          await withProtoPollution(
            'set',
            () => {
              throw new Error('polluted set');
            },
            async () => {
              const rows = await runner.run<{ id: number }>(async () => ({
                data: [{ id: 1 }],
                error: null,
                count: 1,
              }));
              assert.deepEqual(rows, [{ id: 1 }]);
            }
          );
        }
      );
    });
  }

  it('getMerchantsList bounded slice surfaces fetchUpToLimitRows 5xx/PGRST103 failures', async () => {
    await withSilencedErrorLogs(async () => {
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            merchants: () => ({
              data: null,
              error: null,
              status: 503,
            }),
          },
        }),
        async () => {
          await assert.rejects(
            () => getMerchantsList({ limit: 10 }),
            RateDataUnavailableError
          );
        }
      );
    });
  });
});

describe('DOS/Rate#4964: 13 core queries fail closed on error-less 5xx, malformed envelopes, and invalid payloads', () => {
  it('getMasterProducts fallback query fails closed on 5xx, malformed envelopes, and non-array data', async () => {
    await withSilencedErrorLogs(async () => {
      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES.slice(0, 5),
        ...NON_ARRAY_LIST_ENVELOPES,
      ]) {
        await withMockRateClient(
          createEnvelopeMockClient({
            rpc: () => ({
              data: null,
              error: { code: 'PGRST202', message: 'missing rpc' },
            }),
            tables: {
              categories: () => ({ data: [], error: null, status: 200 }),
              master_products: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMasterProducts({ limit: 10 }),
              RateDataUnavailableError,
              `getMasterProducts fallback must reject ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('getMasterProductBySlug preserves legitimate null and rejects 5xx, malformed envelopes, and non-record data', async () => {
    await withSilencedErrorLogs(async () => {
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            master_products: () => ({ data: null, error: null, status: 200 }),
          },
        }),
        async () => {
          const result = await getMasterProductBySlug('iphone-16-pro');
          assert.equal(result, null);
        }
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES,
        ...NON_RECORD_SINGLE_ENVELOPES,
      ]) {
        await withMockRateClient(
          createEnvelopeMockClient({
            tables: {
              master_products: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMasterProductBySlug('iphone-16-pro'),
              RateDataUnavailableError,
              `getMasterProductBySlug must reject ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('getMasterProductSiblings preserves empty list and rejects 5xx, malformed envelopes, and non-array data', async () => {
    await withSilencedErrorLogs(async () => {
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            master_products: () => ({ data: [], error: null, status: 200 }),
          },
        }),
        async () => {
          const siblings = await getMasterProductSiblings('apple:iphone-16:');
          assert.deepEqual(siblings, []);
        }
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES.slice(0, 5),
        ...NON_ARRAY_LIST_ENVELOPES,
      ]) {
        await withMockRateClient(
          createEnvelopeMockClient({
            tables: {
              master_products: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMasterProductSiblings('apple:iphone-16:'),
              RateDataUnavailableError,
              `getMasterProductSiblings must reject ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('fetchDosafeProvenanceByMerchantIds single-merchant query fails closed on 5xx, malformed envelopes, and non-array data', async () => {
    const merchantRow = {
      id: UUID_A,
      platform: 'shopee',
      platform_shop_id: 'shop-4964',
      name: 'Shop 4964',
      slug: 'shop-4964',
      is_official: false,
      risk_score: 10,
      review_risk_score: 5,
      metadata: {},
    };

    await withSilencedErrorLogs(async () => {
      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES.slice(0, 3),
        ...MALFORMED_ENVELOPES.slice(0, 4),
        ...NON_ARRAY_LIST_ENVELOPES.slice(0, 4),
      ]) {
        await withMockRateClient(
          createEnvelopeMockClient({
            tables: {
              merchants: () => ({ data: [merchantRow], error: null, count: 1 }),
              products: () => ({ data: [], error: null, count: 0 }),
              v_products_with_merchant_trust: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMerchantsList({ ids: [UUID_A] }),
              RateDataUnavailableError,
              `fetchDosafeProvenanceByMerchantIds must reject ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('isPublishedMasterProduct preserves legitimate true/false and rejects 5xx, malformed envelopes, and non-record data', async () => {
    await withSilencedErrorLogs(async () => {
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            master_products: () => ({ data: null, error: null, status: 200 }),
          },
        }),
        async () => {
          assert.equal(await isPublishedMasterProduct(UUID_A), false);
        }
      );
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            master_products: () => ({
              data: { id: UUID_A },
              error: null,
              status: 200,
            }),
          },
        }),
        async () => {
          assert.equal(await isPublishedMasterProduct(UUID_A), true);
        }
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES.slice(0, 5),
        ...NON_RECORD_SINGLE_ENVELOPES,
      ]) {
        await withMockRateClient(
          createEnvelopeMockClient({
            tables: {
              master_products: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => isPublishedMasterProduct(UUID_A),
              RateDataUnavailableError,
              `isPublishedMasterProduct must reject ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('getPublishedMasterProductCategorySlug preserves legitimate null/row and rejects 5xx, malformed envelopes, and non-record data', async () => {
    await withSilencedErrorLogs(async () => {
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            master_products: () => ({ data: null, error: null, status: 200 }),
          },
        }),
        async () => {
          assert.deepEqual(
            await getPublishedMasterProductCategorySlug(UUID_A),
            { published: false, category: null }
          );
        }
      );

      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            master_products: () => ({
              data: { id: UUID_A, category_id: UUID_B },
              error: null,
              status: 200,
            }),
            categories: () => ({
              data: [{ id: UUID_B, slug: 'smartphones' }],
              error: null,
              status: 200,
            }),
          },
        }),
        async () => {
          assert.deepEqual(
            await getPublishedMasterProductCategorySlug(UUID_A),
            { published: true, category: 'smartphones' }
          );
        }
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES.slice(0, 5),
        ...NON_RECORD_SINGLE_ENVELOPES,
      ]) {
        await withMockRateClient(
          createEnvelopeMockClient({
            tables: {
              master_products: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getPublishedMasterProductCategorySlug(UUID_A),
              RateDataUnavailableError,
              `getPublishedMasterProductCategorySlug must reject ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('compareMasterProducts preserves empty array and rejects 5xx, malformed envelopes, and non-array data', async () => {
    await withSilencedErrorLogs(async () => {
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            master_products: () => ({ data: [], error: null, status: 200 }),
          },
        }),
        async () => {
          assert.deepEqual(
            await compareMasterProducts(['iphone-16', 'galaxy-s25']),
            []
          );
        }
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES.slice(0, 5),
        ...NON_ARRAY_LIST_ENVELOPES,
      ]) {
        await withMockRateClient(
          createEnvelopeMockClient({
            tables: {
              master_products: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => compareMasterProducts(['iphone-16', 'galaxy-s25']),
              RateDataUnavailableError,
              `compareMasterProducts must reject ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('readCategorySlugMap refuses to cache empty map on error-less 5xx or malformed envelopes and preserves warm cache', async () => {
    for (const tc of [
      ...ERRORLESS_5XX_ENVELOPES,
      ...MALFORMED_ENVELOPES.slice(0, 5),
      ...NON_ARRAY_LIST_ENVELOPES,
    ]) {
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            categories: () => tc.make(),
          },
        }),
        async () => {
          const map = await getCategorySlugMap();
          assert.equal(
            map,
            null,
            `cold getCategorySlugMap must return null (not empty Map) on ${tc.label}`
          );
        }
      );
    }

    // Warm cache must survive an error-less 503 after TTL expires.
    const origDateNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;
    try {
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            categories: () => ({
              data: [{ id: UUID_A, slug: 'Smartphones' }],
              error: null,
              status: 200,
            }),
          },
        }),
        async () => {
          const warm = await getCategorySlugMap();
          assert.ok(warm);
          assert.equal(warm.get(UUID_A), 'smartphones');

          // Advance past 5-minute TTL and swap client to return error-less 503 with data: [].
          fakeNow += 6 * 60_000;
          setRateClientForTests(
            createEnvelopeMockClient({
              tables: {
                categories: () => ({ data: [], error: null, status: 503 }),
              },
            })
          );
          const afterOutage = await getCategorySlugMap();
          assert.ok(afterOutage);
          assert.equal(
            afterOutage.get(UUID_A),
            'smartphones',
            'warm category slug map must be preserved across error-less 503'
          );
        }
      );
    } finally {
      Date.now = origDateNow;
    }
  });

  it('getMerchantProfileBase (UUID, slug, categories) and readInChunks fail closed on 5xx, malformed envelopes, and invalid payloads', async () => {
    const merchantRow = {
      id: UUID_A,
      platform: 'shopee',
      platform_shop_id: 'shop-4964',
      name: 'Shop 4964',
      slug: 'shop-4964',
      is_official: false,
      risk_score: 10,
      review_risk_score: 5,
      metadata: {},
    };
    const listingRow = {
      id: UUID_B,
      merchant_id: UUID_A,
      platform: 'shopee',
      platform_item_id: 'item-1',
      title: 'Phone 4964',
      price_current: 10_000_000,
      price_original: null,
      stock: 5,
      historical_sold: 10,
      rating_star: 5,
      rating_count: 1,
      images: [],
      url: 'https://shopee.vn/product/1/1',
      cluster_id: UUID_C,
    };

    await withSilencedErrorLogs(async () => {
      // 1. Legitimate null on both UUID and slug returns null.
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            merchants: () => ({ data: null, error: null, status: 200 }),
            products: () => ({ data: [], error: null, count: 0 }),
          },
        }),
        async () => {
          assert.equal(await getMerchantProfileBase(UUID_A), null);
          assert.equal(await getMerchantProfileBase('missing-shop'), null);
        }
      );

      // 2. UUID lookup rejects error-less 5xx, malformed envelope, and non-record data.
      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES.slice(0, 3),
        ...MALFORMED_ENVELOPES.slice(0, 4),
        ...NON_RECORD_SINGLE_ENVELOPES.slice(0, 4),
      ]) {
        await withMockRateClient(
          createEnvelopeMockClient({
            tables: {
              merchants: () => tc.make(),
              products: () => ({ data: [], error: null, count: 0 }),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMerchantProfileBase(UUID_A),
              RateDataUnavailableError,
              `getMerchantProfileBase UUID lookup must reject ${tc.label}`
            );
          }
        );
      }

      // 3. Slug lookup (when UUID returns null or non-UUID identifier) rejects error-less 5xx / malformed / non-record.
      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES.slice(0, 3),
        ...MALFORMED_ENVELOPES.slice(0, 4),
        ...NON_RECORD_SINGLE_ENVELOPES.slice(0, 4),
      ]) {
        await withMockRateClient(
          createEnvelopeMockClient({
            tables: {
              merchants: (call) =>
                call.filters.some((f) => f.startsWith('eq:id='))
                  ? { data: null, error: null, status: 200 }
                  : tc.make(),
              products: () => ({ data: [], error: null, count: 0 }),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMerchantProfileBase(UUID_A),
              RateDataUnavailableError,
              `getMerchantProfileBase slug fallback must reject ${tc.label}`
            );
            await assert.rejects(
              () => getMerchantProfileBase('shop-4964'),
              RateDataUnavailableError,
              `getMerchantProfileBase slug lookup must reject ${tc.label}`
            );
          }
        );
      }

      // 4. readInChunks (master_products & reviews inside getMerchantProfileBase) rejects error-less 5xx, malformed, non-array.
      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES.slice(0, 3),
        ...MALFORMED_ENVELOPES.slice(0, 3),
        ...NON_ARRAY_LIST_ENVELOPES.slice(0, 3),
      ]) {
        await withMockRateClient(
          createEnvelopeMockClient({
            tables: {
              merchants: () => ({
                data: merchantRow,
                error: null,
                status: 200,
              }),
              products: () => ({ data: [listingRow], error: null, count: 1 }),
              master_products: () => tc.make(),
              categories: () => ({ data: [], error: null, status: 200 }),
              v_products_with_merchant_trust: () => ({
                data: [],
                error: null,
                status: 200,
              }),
              reviews: () => ({ data: [], error: null, status: 200 }),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMerchantProfileBase(UUID_A),
              RateDataUnavailableError,
              `readInChunks(master_products) must reject ${tc.label}`
            );
          }
        );
      }

      // 5. Categories read inside getMerchantProfileBase fails closed on error-less 503.
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            merchants: () => ({ data: merchantRow, error: null, status: 200 }),
            products: () => ({ data: [listingRow], error: null, count: 1 }),
            master_products: () => ({ data: [], error: null, status: 200 }),
            categories: () => ({ data: [], error: null, status: 503 }),
            v_products_with_merchant_trust: () => ({
              data: [],
              error: null,
              status: 200,
            }),
            reviews: () => ({ data: [], error: null, status: 200 }),
          },
        }),
        async () => {
          await assert.rejects(
            () => getMerchantProfileBase(UUID_A),
            RateDataUnavailableError,
            'getMerchantProfileBase categories read must reject error-less 503'
          );
        }
      );
    });
  });

  it('getMasterPlaceDetail preserves legitimate null and rejects 5xx, malformed envelopes, and non-record data', async () => {
    await withSilencedErrorLogs(async () => {
      const nullClient = createEnvelopeMockClient({
        tables: {
          place_details: () => ({ data: null, error: null, status: 200 }),
        },
      });
      assert.equal(
        await getMasterPlaceDetail(UUID_A, { client: nullClient }),
        null
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES,
        ...NON_RECORD_SINGLE_ENVELOPES,
      ]) {
        const client = createEnvelopeMockClient({
          tables: {
            place_details: () => tc.make(),
          },
        });
        await assert.rejects(
          () => getMasterPlaceDetail(UUID_A, { client }),
          RateDataUnavailableError,
          `getMasterPlaceDetail must reject ${tc.label}`
        );
      }
    });
  });

  it('getPlaceBranchSiblings preserves empty list and rejects 5xx, malformed envelopes, and non-array data', async () => {
    await withSilencedErrorLogs(async () => {
      const emptyClient = createEnvelopeMockClient({
        tables: {
          place_details: () => ({ data: [], error: null, status: 200 }),
        },
      });
      assert.deepEqual(
        await getPlaceBranchSiblings('katinat-chain', UUID_A, {
          client: emptyClient,
          categorySlugById: new Map(),
        }),
        []
      );

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES.slice(0, 5),
        ...NON_ARRAY_LIST_ENVELOPES,
      ]) {
        const client = createEnvelopeMockClient({
          tables: {
            place_details: () => tc.make(),
          },
        });
        await assert.rejects(
          () =>
            getPlaceBranchSiblings('katinat-chain', UUID_A, {
              client,
              categorySlugById: new Map(),
            }),
          RateDataUnavailableError,
          `getPlaceBranchSiblings must reject ${tc.label}`
        );
      }
    });
  });

  it('getMasterPlaceDetailsBatch preserves empty list and rejects 5xx, malformed envelopes, and non-array data on chunk 1 and chunk 2', async () => {
    await withSilencedErrorLogs(async () => {
      const emptyClient = createEnvelopeMockClient({
        tables: {
          place_details: () => ({ data: [], error: null, status: 200 }),
        },
      });
      const emptyMap = await getMasterPlaceDetailsBatch([UUID_A], {
        client: emptyClient,
      });
      assert.equal(emptyMap.size, 0);

      for (const tc of [
        ...ERRORLESS_5XX_ENVELOPES,
        ...MALFORMED_ENVELOPES,
        ...NON_ARRAY_LIST_ENVELOPES,
      ]) {
        const client = createEnvelopeMockClient({
          tables: {
            place_details: () => tc.make(),
          },
        });
        await assert.rejects(
          () => getMasterPlaceDetailsBatch([UUID_A], { client }),
          RateDataUnavailableError,
          `getMasterPlaceDetailsBatch chunk 1 must reject ${tc.label}`
        );
      }

      // Chunk 2 error-less 503 fails closed instead of returning partial chunk-1 results.
      const ids150 = Array.from({ length: 150 }, (_, i) => {
        const hex = (i + 1).toString(16).padStart(12, '0');
        return `49640000-0000-4000-8000-${hex}`;
      });
      let chunkCalls = 0;
      const chunk2OutageClient = createEnvelopeMockClient({
        tables: {
          place_details: () => {
            chunkCalls += 1;
            if (chunkCalls === 1) {
              return {
                data: [
                  {
                    master_id: ids150[0],
                    province_code: 'ho-chi-minh',
                    district_code: 'quan-1',
                    price_min: 50_000,
                    price_max: 100_000,
                    price_tier: '$$',
                    price_unit: 'vnd_per_person',
                    cuisine: 'Coffee',
                    star_rating: 4.5,
                  },
                ],
                error: null,
                status: 200,
              };
            }
            return { data: [], error: null, status: 503 };
          },
        },
      });
      await assert.rejects(
        () =>
          getMasterPlaceDetailsBatch(ids150, { client: chunk2OutageClient }),
        RateDataUnavailableError,
        'getMasterPlaceDetailsBatch chunk 2 error-less 503 must throw'
      );
      assert.equal(chunkCalls, 2);
    });
  });
});
