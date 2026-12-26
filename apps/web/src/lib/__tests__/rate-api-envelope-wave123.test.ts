import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EMPTY_PLACE_PHOTOS_SUMMARY,
  ItemModelUnavailableError,
  RateDataUnavailableError,
  countPublishedItems,
  fetchAllRows,
  fetchMerchantBaitReportSummaries,
  fetchProductSocialSummaryResult,
  fetchUpToLimitRows,
  getCategoryDirectoryFacets,
  getItemById,
  getItemByPreviousSlug,
  getItemBySlug,
  getItemLinksForMasters,
  getItemVariants,
  getMasterProductBySlug,
  getMasterProductExpertCitations,
  getMasterProductReviewStarCounts,
  getMasterProductReviewsPage,
  getMasterProductSiblings,
  getMasterProducts,
  getPlacePhotosSummaryResult,
  getRatePlatformStats,
  isItemDirectReviewMissingSchemaError,
  isMissingPlacePhotosSchemaError,
  isMissingProductSocialRpcError,
  isPublishedMasterProduct,
  listItems,
  resetRateClientForTests,
  resolveCatalogSlug,
  resolveExpertScoreOriginsBatch,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';

const UUID_CAT = '11111111-1111-4111-8111-111111115037';
const UUID_MASTER = '22222222-2222-4222-8222-222222225037';
const UUID_ITEM = '33333333-3333-4333-8333-333333335037';
const UUID_PRODUCT = '44444444-4444-4444-8444-444444445037';
const UUID_MERCHANT = '55555555-5555-4555-8555-555555555037';
const UUID_REVIEW = '66666666-6666-4666-8666-666666665037';

type QueryCall = {
  readonly table: string;
  readonly method: 'list' | 'maybeSingle';
  readonly selectCols: string;
  readonly head: boolean;
  readonly countMode: string | null;
  readonly filters: ReadonlyArray<string>;
};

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

function createWave123MockClient(handlers: {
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
      contains: (col: string, val: unknown) => {
        filters.push(`contains:${col}=${JSON.stringify(val)}`);
        return builder;
      },
      filter: (col: string, op: string, val: unknown) => {
        filters.push(`filter:${col}:${op}=${String(val)}`);
        return builder;
      },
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
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub-wave123.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-wave123-key';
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

const SAMPLE_ITEM_ROW = {
  id: UUID_ITEM,
  item_key: 'samsung-galaxy-s24',
  slug: 'samsung-galaxy-s24',
  name: 'Samsung Galaxy S24',
  brand: 'Samsung',
  model: 'Galaxy S24',
  category_id: UUID_CAT,
  default_variant_id: UUID_MASTER,
  min_price: 18_000_000,
  max_price: 22_000_000,
  price_variant_count: 2,
  merchant_count: 3,
  listing_count: 4,
  unknown_variant_listing_count: 0,
  updated_at: '2026-12-20T00:00:00.000Z',
  entity_type: 'product',
};

const SAMPLE_VARIANT_ROW = {
  id: UUID_MASTER,
  item_id: UUID_ITEM,
  slug: 'samsung-galaxy-s24-256gb',
  name: 'Samsung Galaxy S24 256GB',
  variant_key: '256gb',
  variant_name: '256GB',
  sort_order: 1,
  storage_gb: 256,
  min_price: 18_000_000,
  max_price: 20_000_000,
  merchant_count: 3,
  status: 'published',
};

const ERRORLESS_FAILURE_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: () => unknown;
}> = [
  {
    label: 'status: 0 with error: null and data: []',
    make: () => ({ status: 0, error: null, data: [] }),
  },
  {
    label: 'status: -0 with error: null and data: null',
    make: () => ({ status: -0, error: null, data: null }),
  },
  {
    label: 'status: 204 (postgrest-js empty-body 404) with error: null',
    make: () => ({ status: 204, error: null, data: null, count: null }),
  },
  {
    label: 'status: 400 with error: null and data: []',
    make: () => ({ status: 400, error: null, data: [] }),
  },
  {
    label: 'status: 401 with error: null and data: null',
    make: () => ({ status: 401, error: null, data: null }),
  },
  {
    label: 'status: 403 with error: null and data: []',
    make: () => ({ status: 403, error: null, data: [] }),
  },
  {
    label: 'status: 404 with error: null and data: null',
    make: () => ({ status: 404, error: null, data: null }),
  },
  {
    label: 'status: 429 with error: null and data: null',
    make: () => ({ status: 429, error: null, data: null }),
  },
  {
    label: 'status: " 429 " with error: null and data: []',
    make: () => ({ status: ' 429 ', error: null, data: [] }),
  },
  {
    label: 'status: "503" with error: null and data: []',
    make: () => ({ status: '503', error: null, data: [] }),
  },
  {
    label: 'status: 503 with error: null and data: null',
    make: () => ({ status: 503, error: null, data: null }),
  },
];

const INVALID_STATUS_ENVELOPES: ReadonlyArray<{
  readonly label: string;
  readonly make: () => unknown;
}> = [
  {
    label: 'status: NaN',
    make: () => ({ status: Number.NaN, error: null, data: [], count: 0 }),
  },
  {
    label: 'status: Infinity',
    make: () => ({
      status: Number.POSITIVE_INFINITY,
      error: null,
      data: [],
      count: 0,
    }),
  },
  {
    label: 'status: -1',
    make: () => ({ status: -1, error: null, data: [], count: 0 }),
  },
  {
    label: 'status: 99',
    make: () => ({ status: 99, error: null, data: [], count: 0 }),
  },
  {
    label: 'status: 200.5',
    make: () => ({ status: 200.5, error: null, data: [], count: 0 }),
  },
  {
    label: 'status: 600',
    make: () => ({ status: 600, error: null, data: [], count: 0 }),
  },
  {
    label: 'status: 999',
    make: () => ({ status: 999, error: null, data: [], count: 0 }),
  },
  {
    label: 'status: "bad"',
    make: () => ({ status: 'bad', error: null, data: [], count: 0 }),
  },
  {
    label: 'status: ""',
    make: () => ({ status: '', error: null, data: [], count: 0 }),
  },
  {
    label: 'status: "0"',
    make: () => ({ status: '0', error: null, data: [], count: 0 }),
  },
  {
    label: 'status: "000"',
    make: () => ({ status: '000', error: null, data: [], count: 0 }),
  },
  {
    label: 'status: "099"',
    make: () => ({ status: '099', error: null, data: [], count: 0 }),
  },
  {
    label: 'status: "600"',
    make: () => ({ status: '600', error: null, data: [], count: 0 }),
  },
  {
    label: 'status: "999"',
    make: () => ({ status: '999', error: null, data: [], count: 0 }),
  },
  {
    label: 'status: null',
    make: () => ({ status: null, error: null, data: [], count: 0 }),
  },
  {
    label: 'status: true',
    make: () => ({ status: true, error: null, data: [], count: 0 }),
  },
  {
    label: 'status: {}',
    make: () => ({ status: {}, error: null, data: [], count: 0 }),
  },
];

const BAD_STATUS_VALUES: ReadonlyArray<{
  readonly label: string;
  readonly value: unknown;
}> = [
  { label: '0', value: 0 },
  { label: '-0', value: -0 },
  { label: '503', value: 503 },
  { label: '"503"', value: '503' },
  { label: '" 502 "', value: ' 502 ' },
  { label: 'NaN', value: Number.NaN },
  { label: '999', value: 999 },
  { label: '99', value: 99 },
  { label: '200.5', value: 200.5 },
  { label: '"bad"', value: 'bad' },
  { label: '"0"', value: '0' },
  { label: '"999"', value: '999' },
  { label: 'null', value: null },
];

const ALL_BAD_ENVELOPES = [
  ...ERRORLESS_FAILURE_ENVELOPES,
  ...INVALID_STATUS_ENVELOPES,
];

describe('DOS/Rate#5037: missing-schema classifiers reject status 0, 5xx strings, and invalid statuses', () => {
  it('isMissingProductSocialRpcError, isItemDirectReviewMissingSchemaError, and isMissingPlacePhotosSchemaError fail closed on status 0, 5xx, and invalid statuses while keeping genuine 4xx/omitted', () => {
    const detectors: ReadonlyArray<{
      readonly name: string;
      readonly fn: (err: unknown, responseStatus?: unknown) => boolean;
      readonly validCode: string;
    }> = [
      {
        name: 'isMissingProductSocialRpcError',
        fn: isMissingProductSocialRpcError,
        validCode: 'PGRST205',
      },
      {
        name: 'isItemDirectReviewMissingSchemaError',
        fn: isItemDirectReviewMissingSchemaError,
        validCode: '42P01',
      },
      {
        name: 'isMissingPlacePhotosSchemaError',
        fn: isMissingPlacePhotosSchemaError,
        validCode: 'PGRST205',
      },
    ];

    for (const detector of detectors) {
      // Genuine 4xx and omitted status still classify missing schema cleanly.
      assert.equal(
        detector.fn({ code: detector.validCode, status: 404 }, 404),
        true,
        `${detector.name} must recognize genuine 404 ${detector.validCode}`
      );
      assert.equal(
        detector.fn({ code: detector.validCode, status: '400' }, '400'),
        true,
        `${detector.name} must recognize string 400 ${detector.validCode}`
      );
      assert.equal(
        detector.fn({ code: detector.validCode }),
        true,
        `${detector.name} must recognize omitted status ${detector.validCode}`
      );

      // status: 0, 5xx (numeric or string), or invalid status on error OR response must return false.
      for (const bad of BAD_STATUS_VALUES) {
        assert.equal(
          detector.fn({ code: detector.validCode, status: bad.value }),
          false,
          `${detector.name} must reject error.status=${bad.label}`
        );
        assert.equal(
          detector.fn({ code: detector.validCode }, bad.value),
          false,
          `${detector.name} must reject responseStatus=${bad.label}`
        );
        assert.equal(
          detector.fn({ code: detector.validCode, status: 404 }, bad.value),
          false,
          `${detector.name} must reject valid error.status paired with bad responseStatus=${bad.label}`
        );
        assert.equal(
          detector.fn({ code: detector.validCode, status: bad.value }, 404),
          false,
          `${detector.name} must reject bad error.status=${bad.label} paired with responseStatus=404`
        );
      }
    }
  });
});

describe('DOS/Rate#5037: parsePagedReadResult (fetchAllRows / fetchUpToLimitRows) rejects error-less 4xx/0, invalid status, and bad-status PGRST103', () => {
  it('throws RateDataUnavailableError on error-less 0/4xx/5xx and invalid status, while preserving clean 200/undefined and 416 PGRST103 on from > 0', async () => {
    await withSilencedLogs(async () => {
      const runners = [
        {
          name: 'fetchAllRows',
          run: <T>(
            fn: (from: number, to: number) => Promise<unknown>
          ): Promise<T[]> =>
            fetchAllRows<T>('wave123_paged', fn as never, 5, false),
        },
        {
          name: 'fetchUpToLimitRows',
          run: <T>(
            fn: (from: number, to: number) => Promise<unknown>
          ): Promise<T[]> =>
            fetchUpToLimitRows<T>('wave123_paged', 20, fn as never, 5, false),
        },
      ];

      for (const runner of runners) {
        for (const tc of ALL_BAD_ENVELOPES) {
          await assert.rejects(
            () => runner.run(async () => tc.make()),
            (err: unknown) => {
              if (!(err instanceof RateDataUnavailableError)) return false;
              if (INVALID_STATUS_ENVELOPES.includes(tc)) {
                return err.message.includes(
                  'Invalid query response HTTP status'
                );
              }
              return true;
            },
            `${runner.name} must reject ${tc.label}`
          );
        }

        // PGRST103 on from > 0 with status: 0, '503', or invalid status must throw, NOT end cleanly.
        for (const bad of BAD_STATUS_VALUES) {
          await assert.rejects(
            () =>
              runner.run(async (from) => {
                if (from === 0) {
                  return {
                    data: [
                      { id: 1 },
                      { id: 2 },
                      { id: 3 },
                      { id: 4 },
                      { id: 5 },
                    ],
                    error: null,
                    count: 10,
                    status: 200,
                  };
                }
                return {
                  data: null,
                  error: {
                    code: 'PGRST103',
                    status: bad.value,
                    message: 'range failure',
                  },
                  status: 416,
                };
              }),
            RateDataUnavailableError,
            `${runner.name} must reject PGRST103 with error.status=${bad.label}`
          );

          await assert.rejects(
            () =>
              runner.run(async (from) => {
                if (from === 0) {
                  return {
                    data: [
                      { id: 1 },
                      { id: 2 },
                      { id: 3 },
                      { id: 4 },
                      { id: 5 },
                    ],
                    error: null,
                    count: 10,
                    status: 200,
                  };
                }
                return {
                  data: null,
                  error: {
                    code: 'PGRST103',
                    message: 'range failure',
                  },
                  status: bad.value,
                };
              }),
            RateDataUnavailableError,
            `${runner.name} must reject PGRST103 with responseStatus=${bad.label}`
          );
        }

        // Genuine PGRST103 on 416 with from > 0 ends pagination cleanly.
        const legit = await runner.run<{ id: number }>(async (from) => {
          if (from === 0) {
            return {
              data: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }],
              error: null,
              count: 10,
              status: 206,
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
          };
        });
        assert.equal(legit.length, 5);

        // Clean omitted status and string '200' pass cleanly.
        const cleanOmitted = await runner.run<{ id: number }>(async () => ({
          data: [{ id: 1 }],
          error: null,
          count: 1,
        }));
        assert.deepEqual(cleanOmitted, [{ id: 1 }]);

        const cleanStr200 = await runner.run<{ id: number }>(async () => ({
          data: [{ id: 2 }],
          error: null,
          count: 1,
          status: ' 200 ',
        }));
        assert.deepEqual(cleanStr200, [{ id: 2 }]);
      }
    });
  });
});

describe('DOS/Rate#5037: assertRateQueryOk readers reject error-less 0/4xx/5xx and invalid status', () => {
  it('hardens getMasterProductBySlug, getMasterProductSiblings, isPublishedMasterProduct, and getRatePlatformStats', async () => {
    await withSilencedLogs(async () => {
      for (const tc of ALL_BAD_ENVELOPES) {
        const client = createWave123MockClient({
          tables: {
            master_products: () => tc.make(),
            categories: () => tc.make(),
          },
        });
        await withMockRateClient(client, async () => {
          await assert.rejects(
            () => getMasterProductBySlug('samsung-galaxy-s24'),
            RateDataUnavailableError,
            `getMasterProductBySlug must reject ${tc.label}`
          );
          await assert.rejects(
            () => getMasterProductSiblings('samsung:galaxy-s24:'),
            RateDataUnavailableError,
            `getMasterProductSiblings must reject ${tc.label}`
          );
          await assert.rejects(
            () => isPublishedMasterProduct(UUID_MASTER),
            RateDataUnavailableError,
            `isPublishedMasterProduct must reject ${tc.label}`
          );
          await assert.rejects(
            () => getRatePlatformStats(),
            RateDataUnavailableError,
            `getRatePlatformStats must reject ${tc.label}`
          );
        });
      }

      // Prototype pollution of status=0 or status=429 must not break clean envelopes without own status.
      await withProtoPollution('status', 429, async () => {
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              master_products: () => ({ data: null, error: null }),
            },
          }),
          async () => {
            assert.equal(
              await getMasterProductBySlug('samsung-galaxy-s24'),
              null
            );
          }
        );
      });
    });
  });
});

describe('DOS/Rate#5037: Item model readers, maybeSingle record shape, and countPublishedItems integer validation', () => {
  it('readItem (getItemBySlug/getItemById), getItemByPreviousSlug, resolveCatalogSlug, countPublishedItems, listItems, and throwIfItemSchemaMissing fail closed on error-less 0/4xx/5xx and invalid statuses', async () => {
    await withSilencedLogs(async () => {
      for (const tc of ALL_BAD_ENVELOPES) {
        const client = createWave123MockClient({
          tables: {
            items: () => tc.make(),
            master_products: () => tc.make(),
          },
        });
        await withMockRateClient(client, async () => {
          await assert.rejects(
            () => getItemBySlug('samsung-galaxy-s24'),
            RateDataUnavailableError,
            `getItemBySlug must reject ${tc.label}`
          );
          await assert.rejects(
            () => getItemById(UUID_ITEM),
            RateDataUnavailableError,
            `getItemById must reject ${tc.label}`
          );
          await assert.rejects(
            () => getItemByPreviousSlug('samsung-galaxy-s23'),
            RateDataUnavailableError,
            `getItemByPreviousSlug must reject ${tc.label}`
          );
          await assert.rejects(
            () => countPublishedItems(),
            RateDataUnavailableError,
            `countPublishedItems must reject ${tc.label}`
          );
          await assert.rejects(
            () => listItems({ limit: 10, offset: 0 }),
            RateDataUnavailableError,
            `listItems must reject ${tc.label}`
          );
          await assert.rejects(
            () => getItemVariants(UUID_ITEM),
            RateDataUnavailableError,
            `getItemVariants must reject ${tc.label}`
          );
          await assert.rejects(
            () => getItemLinksForMasters([UUID_MASTER]),
            RateDataUnavailableError,
            `getItemLinksForMasters must reject ${tc.label}`
          );
        });

        // resolveCurrentCatalogSlug variant lookup (items returns null, master_products returns bad envelope).
        const variantBadClient = createWave123MockClient({
          tables: {
            items: () => ({ data: null, error: null, status: 200 }),
            master_products: () => tc.make(),
          },
        });
        await withMockRateClient(variantBadClient, async () => {
          await assert.rejects(
            () => resolveCatalogSlug('samsung-galaxy-s24-256gb'),
            RateDataUnavailableError,
            `resolveCatalogSlug must reject variant ${tc.label}`
          );
        });
      }

      // Missing-schema codes paired with status: 0, '503', or invalid status must throw RateDataUnavailableError, NOT ItemModelUnavailableError.
      for (const bad of BAD_STATUS_VALUES) {
        const client = createWave123MockClient({
          tables: {
            items: () => ({
              data: null,
              error: { code: 'PGRST205', status: bad.value, message: 'err' },
              status: 404,
            }),
            master_products: () => ({
              data: null,
              error: { code: '42P01', message: 'err' },
              status: bad.value,
            }),
          },
        });
        await withMockRateClient(client, async () => {
          await assert.rejects(
            () => getItemBySlug('samsung-galaxy-s24'),
            RateDataUnavailableError,
            `getItemBySlug must throw RateDataUnavailableError for PGRST205 + status=${bad.label}`
          );
          await assert.rejects(
            () => getItemVariants(UUID_ITEM),
            RateDataUnavailableError,
            `getItemVariants must throw RateDataUnavailableError for 42P01 + status=${bad.label}`
          );
          await assert.rejects(
            () => countPublishedItems(),
            RateDataUnavailableError,
            `countPublishedItems must throw RateDataUnavailableError for PGRST205 + status=${bad.label}`
          );
        });
      }

      // Genuine 4xx PGRST205 / 42P01 still throws ItemModelUnavailableError.
      await withMockRateClient(
        createWave123MockClient({
          tables: {
            items: () => ({
              data: null,
              error: { code: 'PGRST205', status: 404, message: 'no table' },
              status: 404,
            }),
          },
        }),
        async () => {
          await assert.rejects(
            () => getItemBySlug('samsung-galaxy-s24'),
            ItemModelUnavailableError
          );
          await assert.rejects(
            () => countPublishedItems(),
            ItemModelUnavailableError
          );
        }
      );

      // throwIfItemSchemaMissing: PGRST103 on page 2 with status: 0 / '503' / invalid must throw RateDataUnavailableError, while 416 ends cleanly.
      for (const bad of BAD_STATUS_VALUES) {
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              master_products: (call) => {
                if (call.filters.includes('range:0-999')) {
                  return {
                    data: [SAMPLE_VARIANT_ROW],
                    error: null,
                    status: 200,
                  };
                }
                return {
                  data: null,
                  error: {
                    code: 'PGRST103',
                    status: bad.value,
                    message: 'range failure',
                  },
                  status: 416,
                };
              },
            },
          }),
          async () => {
            await assert.rejects(
              () => getItemVariants(UUID_ITEM),
              RateDataUnavailableError,
              `getItemVariants must reject page-2 PGRST103 with error.status=${bad.label}`
            );
          }
        );
      }

      await withMockRateClient(
        createWave123MockClient({
          tables: {
            master_products: (call) => {
              if (call.filters.includes('range:0-999')) {
                return {
                  data: [SAMPLE_VARIANT_ROW],
                  error: null,
                  status: 200,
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
              };
            },
          },
        }),
        async () => {
          const variants = await getItemVariants(UUID_ITEM);
          assert.equal(variants.length, 1);
          assert.equal(variants[0]?.slug, 'samsung-galaxy-s24-256gb');
        }
      );
    });
  });

  it('validates maybeSingle record shape in readItem and resolveCurrentCatalogSlug, and finite non-negative integer count in countPublishedItems', async () => {
    await withSilencedLogs(async () => {
      const malformedPayloads: ReadonlyArray<{
        readonly label: string;
        readonly make: () => unknown;
      }> = [
        { label: 'undefined', make: () => undefined },
        { label: 'HTML string', make: () => '<html>502</html>' },
        { label: 'array', make: () => [SAMPLE_ITEM_ROW] },
        { label: 'number', make: () => 42 },
        { label: 'boolean', make: () => true },
        { label: 'Date instance', make: () => new Date() },
        { label: 'hostile proxy', make: () => makeHostileEnvelopeProxy() },
      ];

      for (const tc of malformedPayloads) {
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              items: () => ({ data: tc.make(), error: null, status: 200 }),
            },
          }),
          async () => {
            await assert.rejects(
              () => getItemBySlug('samsung-galaxy-s24'),
              RateDataUnavailableError,
              `readItem must reject non-record data (${tc.label})`
            );
          }
        );

        await withMockRateClient(
          createWave123MockClient({
            tables: {
              items: () => ({ data: null, error: null, status: 200 }),
              master_products: () => ({
                data: tc.make(),
                error: null,
                status: 200,
              }),
            },
          }),
          async () => {
            await assert.rejects(
              () => resolveCatalogSlug('samsung-galaxy-s24-256gb'),
              RateDataUnavailableError,
              `resolveCurrentCatalogSlug must reject non-record data (${tc.label})`
            );
          }
        );
      }

      // Clean null and valid record succeed in readItem and resolveCatalogSlug.
      await withMockRateClient(
        createWave123MockClient({
          tables: {
            items: () => ({ data: null, error: null, status: 200 }),
            master_products: () => ({ data: null, error: null, status: 200 }),
          },
        }),
        async () => {
          assert.equal(await getItemBySlug('missing-item'), null);
        }
      );

      await withMockRateClient(
        createWave123MockClient({
          tables: {
            items: (call) =>
              call.method === 'maybeSingle'
                ? { data: SAMPLE_ITEM_ROW, error: null, status: 200 }
                : { data: [], error: null, status: 200 },
            master_products: () => ({
              data: [SAMPLE_VARIANT_ROW],
              error: null,
              status: 200,
              count: 1,
            }),
          },
        }),
        async () => {
          const item = await getItemBySlug('samsung-galaxy-s24');
          assert.equal(item?.id, UUID_ITEM);
        }
      );

      // countPublishedItems rejects non-integer / negative / null / undefined / NaN / Infinity / string counts.
      const invalidCounts: ReadonlyArray<{
        readonly label: string;
        readonly count: unknown;
      }> = [
        { label: 'null', count: null },
        { label: 'undefined', count: undefined },
        { label: 'NaN', count: Number.NaN },
        { label: 'Infinity', count: Number.POSITIVE_INFINITY },
        { label: '-Infinity', count: Number.NEGATIVE_INFINITY },
        { label: '-1', count: -1 },
        { label: '1.5', count: 1.5 },
        { label: 'string "10"', count: '10' },
        { label: 'unsafe integer', count: Number.MAX_SAFE_INTEGER + 1 },
      ];

      for (const tc of invalidCounts) {
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              items: () => ({
                data: null,
                count: tc.count,
                error: null,
                status: 200,
              }),
            },
          }),
          async () => {
            await assert.rejects(
              () => countPublishedItems(),
              RateDataUnavailableError,
              `countPublishedItems must reject count=${tc.label}`
            );
          }
        );
      }

      // Prototype-polluted count must not satisfy countPublishedItems.
      await withProtoPollution('count', 12, async () => {
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              items: () => ({ data: null, error: null, status: 200 }),
            },
          }),
          async () => {
            await assert.rejects(
              () => countPublishedItems(),
              RateDataUnavailableError
            );
          }
        );
      });

      // Valid finite non-negative integer counts (0, -0 -> +0, positive integer) succeed.
      for (const [input, expected] of [
        [0, 0],
        [-0, 0],
        [42, 42],
      ] as const) {
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              items: () => ({
                data: null,
                count: input,
                error: null,
                status: 200,
              }),
            },
          }),
          async () => {
            const actual = await countPublishedItems();
            assert.equal(Object.is(actual, expected), true);
          }
        );
      }
    });
  });
});

describe('DOS/Rate#5037: RPC fallbacks, fail-soft readers, reviews, expert citations, and bait summaries', () => {
  it('getCategoryDirectoryFacets and getMasterProducts reject error-less 0/4xx/5xx and invalid status from RPCs (falling back, or throwing when fallback fails)', async () => {
    await withSilencedLogs(async () => {
      for (const tc of ALL_BAD_ENVELOPES) {
        let facetsFallbackCalled = false;
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              categories: () => ({
                data: [SAMPLE_CATEGORY],
                error: null,
                status: 200,
              }),
              master_products: () => {
                facetsFallbackCalled = true;
                return {
                  data: [{ brand: 'Samsung', category_id: UUID_CAT }],
                  error: null,
                  status: 200,
                };
              },
            },
            rpc: () => tc.make(),
          }),
          async () => {
            const facets = await getCategoryDirectoryFacets('smartphones');
            assert.equal(
              facetsFallbackCalled,
              true,
              `getCategoryDirectoryFacets RPC ${tc.label} must fall back`
            );
            assert.deepEqual(facets.brands, [{ name: 'Samsung', count: 1 }]);
          }
        );

        await withMockRateClient(
          createWave123MockClient({
            tables: {
              categories: () => ({
                data: [SAMPLE_CATEGORY],
                error: null,
                status: 200,
              }),
              master_products: () => tc.make(),
            },
            rpc: () => tc.make(),
          }),
          async () => {
            await assert.rejects(
              () => getCategoryDirectoryFacets('smartphones'),
              RateDataUnavailableError,
              `getCategoryDirectoryFacets must throw when both RPC and fallback return ${tc.label}`
            );
          }
        );

        let searchFallbackCalled = false;
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              categories: () => ({
                data: [SAMPLE_CATEGORY],
                error: null,
                status: 200,
              }),
              master_products: () => {
                searchFallbackCalled = true;
                return { data: [], error: null, status: 200 };
              },
            },
            rpc: () => tc.make(),
          }),
          async () => {
            await getMasterProducts({ limit: 5 });
            assert.equal(
              searchFallbackCalled,
              true,
              `getMasterProducts RPC ${tc.label} must fall back`
            );
          }
        );

        await withMockRateClient(
          createWave123MockClient({
            tables: {
              categories: () => ({
                data: [SAMPLE_CATEGORY],
                error: null,
                status: 200,
              }),
              master_products: () => tc.make(),
            },
            rpc: () => tc.make(),
          }),
          async () => {
            await assert.rejects(
              () => getMasterProducts({ limit: 5 }),
              RateDataUnavailableError,
              `getMasterProducts must throw when both RPC and fallback return ${tc.label}`
            );
          }
        );
      }
    });
  });

  it('fetchProductSocialSummaryResult and getPlacePhotosSummaryResult return degraded: true on error-less 0/4xx/5xx, invalid status, and bad-status missing-schema errors', async () => {
    await withSilencedLogs(async () => {
      for (const tc of ALL_BAD_ENVELOPES) {
        await withMockRateClient(
          createWave123MockClient({
            rpc: () => tc.make(),
            tables: { place_photos: () => tc.make() },
          }),
          async () => {
            assert.deepEqual(
              await fetchProductSocialSummaryResult(UUID_MASTER),
              { summary: null, degraded: true },
              `fetchProductSocialSummaryResult must degrade on ${tc.label}`
            );
            assert.deepEqual(
              await getPlacePhotosSummaryResult(UUID_MASTER),
              { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: true },
              `getPlacePhotosSummaryResult must degrade on ${tc.label}`
            );
          }
        );
      }

      for (const bad of BAD_STATUS_VALUES) {
        await withMockRateClient(
          createWave123MockClient({
            rpc: () => ({
              data: null,
              error: { code: 'PGRST205', status: bad.value, message: 'err' },
              status: 404,
            }),
            tables: {
              place_photos: () => ({
                data: null,
                error: { code: '42P01', message: 'err' },
                status: bad.value,
              }),
            },
          }),
          async () => {
            assert.deepEqual(
              await fetchProductSocialSummaryResult(UUID_MASTER),
              { summary: null, degraded: true },
              `fetchProductSocialSummaryResult must degrade on PGRST205 + status=${bad.label}`
            );
            assert.deepEqual(
              await getPlacePhotosSummaryResult(UUID_MASTER),
              { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: true },
              `getPlacePhotosSummaryResult must degrade on 42P01 + status=${bad.label}`
            );
          }
        );
      }

      // Clean 200 and omitted status return degraded: false.
      for (const status of [200, undefined] as const) {
        await withMockRateClient(
          createWave123MockClient({
            rpc: () =>
              status === undefined
                ? { data: [], error: null }
                : { data: [], error: null, status },
            tables: {
              place_photos: () =>
                status === undefined
                  ? { data: [], error: null }
                  : { data: [], error: null, status },
            },
          }),
          async () => {
            assert.deepEqual(
              await fetchProductSocialSummaryResult(UUID_MASTER),
              { summary: null, degraded: false }
            );
            assert.deepEqual(await getPlacePhotosSummaryResult(UUID_MASTER), {
              summary: EMPTY_PLACE_PHOTOS_SUMMARY,
              degraded: false,
            });
          }
        );
      }
    });
  });

  it('getItemIdForMaster, getMasterProductReviewsPage (list + count chunks and item-direct chunks), and getMasterProductReviewStarCounts reject error-less 0/4xx/5xx and invalid status', async () => {
    await withSilencedLogs(async () => {
      for (const tc of ALL_BAD_ENVELOPES) {
        // 1. getItemIdForMaster fails closed
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              products: () => ({ data: [], error: null, status: 200 }),
              master_products: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMasterProductReviewStarCounts(UUID_MASTER),
              RateDataUnavailableError,
              `getItemIdForMaster must reject ${tc.label}`
            );
          }
        );

        // 2. readReviewChunkBatch product chunk fails closed
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              products: () => ({
                data: [{ id: UUID_PRODUCT }],
                error: null,
                status: 200,
                count: 1,
              }),
              master_products: () => ({
                data: { item_id: null },
                error: null,
                status: 200,
              }),
              reviews: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMasterProductReviewsPage(UUID_MASTER, { limit: 10 }),
              RateDataUnavailableError,
              `readReviewChunkBatch product chunk must reject ${tc.label}`
            );
          }
        );

        // 3. readReviewChunkBatch item-direct chunk fails closed
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              products: () => ({
                data: [],
                error: null,
                status: 200,
                count: 0,
              }),
              master_products: () => ({
                data: { item_id: UUID_ITEM },
                error: null,
                status: 200,
              }),
              reviews: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMasterProductReviewsPage(UUID_MASTER, { limit: 10 }),
              RateDataUnavailableError,
              `readReviewChunkBatch item-direct chunk must reject ${tc.label}`
            );
          }
        );

        // 4. countMasterProductReviews product head query fails closed (triggered via cursor)
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              products: () => ({
                data: [{ id: UUID_PRODUCT }],
                error: null,
                status: 200,
                count: 1,
              }),
              master_products: () => ({
                data: { item_id: null },
                error: null,
                status: 200,
              }),
              reviews: (call) =>
                call.head ? tc.make() : { data: [], error: null, status: 200 },
            },
          }),
          async () => {
            await assert.rejects(
              () =>
                getMasterProductReviewsPage(UUID_MASTER, {
                  limit: 10,
                  cursor: {
                    createdAt: '2026-12-20T00:00:00.000Z',
                    id: UUID_REVIEW,
                  },
                }),
              RateDataUnavailableError,
              `countMasterProductReviews product head must reject ${tc.label}`
            );
          }
        );

        // 5. countMasterProductReviews item-direct head query fails closed
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              products: () => ({
                data: [],
                error: null,
                status: 200,
                count: 0,
              }),
              master_products: () => ({
                data: { item_id: UUID_ITEM },
                error: null,
                status: 200,
              }),
              reviews: (call) =>
                call.head ? tc.make() : { data: [], error: null, status: 200 },
            },
          }),
          async () => {
            await assert.rejects(
              () =>
                getMasterProductReviewsPage(UUID_MASTER, {
                  limit: 10,
                  cursor: {
                    createdAt: '2026-12-20T00:00:00.000Z',
                    id: UUID_REVIEW,
                  },
                }),
              RateDataUnavailableError,
              `countMasterProductReviews item-direct head must reject ${tc.label}`
            );
          }
        );

        // 6. getMasterProductReviewStarCounts item-direct query fails closed
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              products: () => ({
                data: [],
                error: null,
                status: 200,
                count: 0,
              }),
              master_products: () => ({
                data: { item_id: UUID_ITEM },
                error: null,
                status: 200,
              }),
              reviews: () => tc.make(),
            },
          }),
          async () => {
            await assert.rejects(
              () => getMasterProductReviewStarCounts(UUID_MASTER),
              RateDataUnavailableError,
              `getMasterProductReviewStarCounts item-direct query must reject ${tc.label}`
            );
          }
        );
      }

      // getMasterProductReviewStarCounts item-direct PGRST103 on page 2: rejects status 0/'503'/invalid, accepts 416.
      for (const bad of BAD_STATUS_VALUES) {
        await withMockRateClient(
          createWave123MockClient({
            tables: {
              products: () => ({ data: [], error: null, status: 200 }),
              master_products: () => ({
                data: { item_id: UUID_ITEM },
                error: null,
                status: 200,
              }),
              reviews: (call) => {
                if (call.filters.includes('range:0-999')) {
                  return {
                    data: [
                      {
                        id: UUID_REVIEW,
                        rating_star: 5,
                        ai_verdict: 'authentic',
                        review_flag_category: 'authentic',
                        include_in_rating: true,
                      },
                    ],
                    error: null,
                    status: 200,
                  };
                }
                return {
                  data: null,
                  error: {
                    code: 'PGRST103',
                    status: bad.value,
                    message: 'range failure',
                  },
                  status: 416,
                };
              },
            },
          }),
          async () => {
            await assert.rejects(
              () => getMasterProductReviewStarCounts(UUID_MASTER),
              RateDataUnavailableError,
              `star counts item-direct page-2 PGRST103 must reject error.status=${bad.label}`
            );
          }
        );
      }

      await withMockRateClient(
        createWave123MockClient({
          tables: {
            products: () => ({ data: [], error: null, status: 200 }),
            master_products: () => ({
              data: { item_id: UUID_ITEM },
              error: null,
              status: 200,
            }),
            reviews: (call) => {
              if (call.filters.includes('range:0-999')) {
                return {
                  data: [
                    {
                      id: UUID_REVIEW,
                      rating_star: 5,
                      ai_verdict: 'authentic',
                      review_flag_category: 'authentic',
                      include_in_rating: true,
                    },
                  ],
                  error: null,
                  status: 200,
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
              };
            },
          },
        }),
        async () => {
          const counts = await getMasterProductReviewStarCounts(UUID_MASTER);
          assert.equal(counts.total, 1);
          assert.equal(counts[5], 1);
        }
      );
    });
  });

  it('getMasterProductExpertCitations, resolveExpertScoreOriginsBatch, and fetchMerchantBaitReportSummaries fail closed on error-less 0/4xx/5xx, invalid status, and bad-status missing-schema codes', async () => {
    await withSilencedLogs(async () => {
      for (const tc of ALL_BAD_ENVELOPES) {
        const client = createWave123MockClient({
          tables: {
            expert_citations: () => tc.make(),
          },
          rpc: () => tc.make(),
        });
        await withMockRateClient(client, async () => {
          await assert.rejects(
            () =>
              getMasterProductExpertCitations({ masterProductId: UUID_MASTER }),
            RateDataUnavailableError,
            `getMasterProductExpertCitations must reject ${tc.label}`
          );
          await assert.rejects(
            () =>
              resolveExpertScoreOriginsBatch({
                masterProductIds: [UUID_MASTER],
              }),
            RateDataUnavailableError,
            `resolveExpertScoreOriginsBatch must reject ${tc.label}`
          );
          await assert.rejects(
            () =>
              fetchMerchantBaitReportSummaries([UUID_MERCHANT], {
                failClosed: true,
              }),
            RateDataUnavailableError,
            `fetchMerchantBaitReportSummaries(failClosed) must reject ${tc.label}`
          );
        });
      }

      // Missing-schema codes paired with status: 0, '503', or invalid status must throw RateDataUnavailableError.
      for (const bad of BAD_STATUS_VALUES) {
        const client = createWave123MockClient({
          tables: {
            expert_citations: () => ({
              data: null,
              error: { code: 'PGRST205', status: bad.value, message: 'err' },
              status: 404,
            }),
          },
          rpc: () => ({
            data: null,
            error: { code: 'PGRST202', message: 'err' },
            status: bad.value,
          }),
        });
        await withMockRateClient(client, async () => {
          await assert.rejects(
            () =>
              getMasterProductExpertCitations({ masterProductId: UUID_MASTER }),
            RateDataUnavailableError,
            `getMasterProductExpertCitations must throw on PGRST205 + status=${bad.label}`
          );
          await assert.rejects(
            () =>
              resolveExpertScoreOriginsBatch({
                masterProductIds: [UUID_MASTER],
              }),
            RateDataUnavailableError,
            `resolveExpertScoreOriginsBatch must throw on PGRST205 + status=${bad.label}`
          );
          await assert.rejects(
            () =>
              fetchMerchantBaitReportSummaries([UUID_MERCHANT], {
                failClosed: true,
              }),
            RateDataUnavailableError,
            `fetchMerchantBaitReportSummaries must throw on PGRST202 + status=${bad.label}`
          );
        });
      }

      // Genuine 4xx PGRST205 / 42P01 still degrades cleanly to [] / empty maps.
      await withMockRateClient(
        createWave123MockClient({
          tables: {
            expert_citations: () => ({
              data: null,
              error: { code: '42P01', status: 404, message: 'missing table' },
              status: 404,
            }),
          },
          rpc: () => ({
            data: null,
            error: { code: 'PGRST202', status: 404, message: 'missing rpc' },
            status: 404,
          }),
        }),
        async () => {
          assert.deepEqual(
            await getMasterProductExpertCitations({
              masterProductId: UUID_MASTER,
            }),
            []
          );
          const batch = await resolveExpertScoreOriginsBatch({
            masterProductIds: [UUID_MASTER],
          });
          assert.equal(batch.byMasterProductId.size, 0);
          const bait = await fetchMerchantBaitReportSummaries([UUID_MERCHANT], {
            failClosed: true,
          });
          assert.equal(bait.size, 0);
        }
      );
    });
  });
});
