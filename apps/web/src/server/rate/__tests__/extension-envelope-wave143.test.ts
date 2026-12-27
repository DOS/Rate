import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import {
  RateDataUnavailableError,
  type MasterProduct,
  type MerchantOffer,
} from '@/lib/rate-api';
import {
  ingestExtensionCrowdSignal,
  lookupExtensionProduct,
  type CrowdIngestRpcClient,
  type ExtensionCrowdIngestInput,
  type ExtensionLookupReaders,
} from '../extension';

class SubArray<T> extends Array<T> {}

function makeNullProto<T extends Record<string, unknown>>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    Object.defineProperty(out, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeOwnKeysThrowingProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('hostile ownKeys trap');
    },
  });
}

function makeThrowingProp(
  key: string,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`hostile getter on ${key}`);
    },
  });
  return obj;
}

function makeOwnProtoObject(
  base: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return obj;
}

async function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void>
): Promise<void> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  try {
    await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

async function withPollutedArrayPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void>
): Promise<void> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Array.prototype, key));
    Object.defineProperty(Array.prototype, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  try {
    await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        Object.defineProperty(Array.prototype, key, desc);
      } else {
        delete (Array.prototype as unknown as Record<string, unknown>)[key];
      }
    }
  }
}

const MASTER_ID = '22222222-2222-4222-8222-222222225308';

function makeMasterRow(overrides: Record<string, unknown> = {}): MasterProduct {
  return {
    id: MASTER_ID,
    slug: 'iphone-16-pro-128gb',
    name: 'iPhone 16 Pro 128GB',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    model_key: 'apple-iphone-16-pro',
    category_id: null,
    category_slug: 'smartphones',
    entity_type: 'product',
    status: 'published',
    min_price: 25_000_000,
    max_price: 29_000_000,
    merchant_count: 2,
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    average_rating: 4.6,
    total_reviews: 15,
    expert_rating: null,
    screen_size_inch: 6.3,
    ram_gb: 8,
    storage_gb: 128,
    has_5g: true,
    images: ['https://cdn.example.com/iphone-16-pro.jpg'],
    metadata: {},
    specifications: { category_slug: 'smartphones' },
    key_specs: {},
    ...overrides,
  } as unknown as MasterProduct;
}

function makeStubRateClient(handlers: {
  products?: () => unknown;
  master_products?: () => unknown;
}) {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        in: () => builder,
        not: () => builder,
        eq: () => builder,
        limit: () => {
          if (table === 'products' && handlers.products) {
            return Promise.resolve(handlers.products());
          }
          return Promise.resolve({ data: [], error: null, status: 200 });
        },
        maybeSingle: () => {
          if (table === 'master_products' && handlers.master_products) {
            return Promise.resolve(handlers.master_products());
          }
          return Promise.resolve({ data: null, error: null, status: 200 });
        },
      };
      return builder;
    },
  };
}

function makeLookupReaders(
  rateClient: unknown,
  catalogCandidates: MasterProduct[] = [makeMasterRow()]
): ExtensionLookupReaders {
  return {
    getMasterProducts: async () => catalogCandidates,
    getMasterProductBySlug: async () => null,
    getRateClient: () =>
      rateClient as ReturnType<
        NonNullable<ExtensionLookupReaders['getRateClient']>
      >,
    getCategorySlugMap: async () => new Map<string, string>(),
    resolveListingItemContext: async () => null,
    resolveVariantItemContext: async () => null,
    getMasterProductOffers: async () => [] as MerchantOffer[],
    getMasterProductPriceHistory: async () =>
      null as unknown as Awaited<
        ReturnType<
          NonNullable<ExtensionLookupReaders['getMasterProductPriceHistory']>
        >
      >,
    getMasterProductReviews: async () =>
      [] as unknown as Awaited<
        ReturnType<
          NonNullable<ExtensionLookupReaders['getMasterProductReviews']>
        >
      >,
    getMasterProductReviewSummary: async () =>
      null as unknown as Awaited<
        ReturnType<
          NonNullable<ExtensionLookupReaders['getMasterProductReviewSummary']>
        >
      >,
    getMerchantsList: async () =>
      [] as unknown as Awaited<
        ReturnType<NonNullable<ExtensionLookupReaders['getMerchantsList']>>
      >,
    getItemSlugsFor: async () => ({}),
  };
}

function makeValidCrowdInput(
  overrides: Partial<ExtensionCrowdIngestInput> = {}
): ExtensionCrowdIngestInput {
  return {
    platform: 'shopee',
    externalItemId: '987654321',
    externalShopId: '111222',
    url: 'https://shopee.vn/iphone-16-pro-i.111222.987654321',
    title: 'Apple iPhone 16 Pro 128GB',
    price: 25_000_000,
    ratingStar: 4.8,
    ratingCount: 50,
    userConsentOptIn: true,
    ...overrides,
  };
}

const BAD_HTTP_STATUSES: ReadonlyArray<readonly [string, unknown]> = [
  ['0', 0],
  ['-0', -0],
  ['100', 100],
  ['101', 101],
  ['102', 102],
  ['103', 103],
  ['199', 199],
  ['204', 204],
  ['205', 205],
  ['300', 300],
  ['301', 301],
  ['302', 302],
  ['304', 304],
  ['307', 307],
  ['308', 308],
  ['400', 400],
  ['401', 401],
  ['403', 403],
  ['404', 404],
  ['429', 429],
  ['500', 500],
  ['502', 502],
  ['503', 503],
  ['504', 504],
  ['-1', -1],
  ['99', 99],
  ['600', 600],
  ['200.5', 200.5],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-Infinity', Number.NEGATIVE_INFINITY],
  ['"200"', '200'],
  ['"503"', '503'],
  ['null', null],
  ['true', true],
  ['{}', {}],
  ['[]', []],
];

const HEALTHY_HTTP_STATUSES: ReadonlyArray<number | undefined> = [
  undefined,
  200,
  201,
  202,
  203,
  206,
];

describe('server/rate/extension PostgREST envelope & outage hardening (DOS/Rate#5308)', () => {
  describe('lookupExtensionProduct products query', () => {
    it('accepts omitted and healthy 2xx statuses (including null-prototype envelopes) and resolves exact_listing', async () => {
      for (const status of HEALTHY_HTTP_STATUSES) {
        const prodEnvelope =
          status === undefined
            ? {
                data: [
                  {
                    cluster_id: MASTER_ID,
                    platform: 'shopee',
                    platform_item_id: '222',
                  },
                ],
                error: null,
              }
            : makeNullProto({
                data: [
                  {
                    cluster_id: MASTER_ID,
                    platform: 'shopee',
                    platform_item_id: '222',
                  },
                ],
                error: null,
                status,
              });
        const client = makeStubRateClient({
          products: () => prodEnvelope,
          master_products: () => ({
            data: makeMasterRow(),
            error: null,
            status: 200,
          }),
        });
        const res = await lookupExtensionProduct(
          {
            platform: 'shopee',
            url: 'https://shopee.vn/iphone-16-pro-i.111.222',
            title: 'iPhone 16 Pro 128GB',
            mode: 'pill',
          },
          makeLookupReaders(client, [])
        );
        assert.equal(
          res.matchStatus,
          'exact_listing',
          `healthy status=${String(status)} must resolve exact_listing`
        );
        assert.equal(res.masterProduct?.id, MASTER_ID);
      }
    });

    it('fails closed with RateDataUnavailableError on 0, -0, 1xx, 204, 205, 3xx, 4xx, 429, 5xx, and invalid statuses', async () => {
      await withQuietConsole(async () => {
        for (const [label, status] of BAD_HTTP_STATUSES) {
          const client = makeStubRateClient({
            products: () => ({
              data: [],
              error: null,
              status,
            }),
          });
          await assert.rejects(
            () =>
              lookupExtensionProduct(
                {
                  platform: 'shopee',
                  url: 'https://shopee.vn/iphone-16-pro-i.111.222',
                  title: 'iPhone 16 Pro 128GB',
                  mode: 'pill',
                },
                makeLookupReaders(client)
              ),
            RateDataUnavailableError,
            `products query must fail closed on status=${label}`
          );
        }
      });
    });

    it('fails closed on malformed envelopes, missing own data, throwing getters, falsy non-null errors, and non-Array.prototype data', async () => {
      const throwingElementArr: unknown[] = [];
      Object.defineProperty(throwingElementArr, 0, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('hostile array element');
        },
      });
      const subArr = new SubArray({
        cluster_id: MASTER_ID,
        platform: 'shopee',
        platform_item_id: '222',
      });
      const ownProtoArr: unknown[] = [];
      Object.defineProperty(ownProtoArr, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        writable: true,
        configurable: true,
      });

      const hostileResponses: ReadonlyArray<readonly [string, unknown]> = [
        ['null envelope', null],
        ['undefined envelope', undefined],
        ['primitive envelope', 'ok'],
        ['array envelope', []],
        ['Date envelope', new Date()],
        ['Error envelope', new Error('boom')],
        ['revoked Proxy envelope', makeRevokedProxy({})],
        [
          'throwing ownKeys envelope',
          makeOwnKeysThrowingProxy({ data: [], error: null }),
        ],
        ['empty object envelope', {}],
        ['status-only envelope', { status: 200 }],
        ['missing own data envelope', { error: null, status: 200 }],
        [
          'own __proto__ envelope',
          makeOwnProtoObject({ data: [], error: null }),
        ],
        ['throwing error getter', makeThrowingProp('error', { data: [] })],
        ['throwing data getter', makeThrowingProp('data', { error: null })],
        [
          'throwing status getter',
          makeThrowingProp('status', { data: [], error: null }),
        ],
        ['falsy empty-string error', { data: [], error: '', status: 200 }],
        ['falsy zero error', { data: [], error: 0, status: 200 }],
        ['falsy boolean error', { data: [], error: false, status: 200 }],
        [
          'throwing getter on error.message',
          { data: null, error: makeThrowingProp('message', { code: '500' }) },
        ],
        ['revoked Proxy error', { data: null, error: makeRevokedProxy({}) }],
        [
          'null data (must not coerce to [])',
          { data: null, error: null, status: 200 },
        ],
        ['undefined data', { data: undefined, error: null, status: 200 }],
        ['object data', { data: {}, error: null, status: 200 }],
        ['string data', { data: '[]', error: null, status: 200 }],
        ['number data', { data: 123, error: null, status: 200 }],
        ['Array subclass data', { data: subArr, error: null, status: 200 }],
        [
          'revoked Proxy array data',
          { data: makeRevokedProxy([]), error: null, status: 200 },
        ],
        [
          'throwing ownKeys array data',
          { data: makeOwnKeysThrowingProxy([]), error: null, status: 200 },
        ],
        [
          'throwing array element getter',
          { data: throwingElementArr, error: null, status: 200 },
        ],
        [
          'own __proto__ array data',
          { data: ownProtoArr, error: null, status: 200 },
        ],
      ];

      await withQuietConsole(async () => {
        for (const [label, response] of hostileResponses) {
          const client = makeStubRateClient({ products: () => response });
          await assert.rejects(
            () =>
              lookupExtensionProduct(
                {
                  platform: 'shopee',
                  url: 'https://shopee.vn/iphone-16-pro-i.111.222',
                  title: 'iPhone 16 Pro 128GB',
                  mode: 'pill',
                },
                makeLookupReaders(client)
              ),
            RateDataUnavailableError,
            `products query must fail closed on ${label}`
          );
        }

        // Rejected query promise and broken query builder fail closed.
        const rejectingClient = makeStubRateClient({
          products: () => Promise.reject(new Error('network reset')),
        });
        await assert.rejects(
          () =>
            lookupExtensionProduct(
              {
                platform: 'shopee',
                url: 'https://shopee.vn/iphone-16-pro-i.111.222',
                title: 'iPhone 16 Pro 128GB',
                mode: 'pill',
              },
              makeLookupReaders(rejectingClient)
            ),
          RateDataUnavailableError
        );

        const throwingFromClient = {
          from: () => {
            throw new Error('client transport failure');
          },
        };
        await assert.rejects(
          () =>
            lookupExtensionProduct(
              {
                platform: 'shopee',
                url: 'https://shopee.vn/iphone-16-pro-i.111.222',
                title: 'iPhone 16 Pro 128GB',
                mode: 'pill',
              },
              makeLookupReaders(throwingFromClient)
            ),
          RateDataUnavailableError
        );
      });
    });

    it('ignores polluted Object.prototype status/data and preserves revoked-client canonical_model invariant', async () => {
      await withQuietConsole(async () => {
        await withPollutedObjectPrototype(
          { data: [], status: 200 },
          async () => {
            const missingOwnDataClient = makeStubRateClient({
              products: () => ({ error: null }),
            });
            await assert.rejects(
              () =>
                lookupExtensionProduct(
                  {
                    platform: 'shopee',
                    url: 'https://shopee.vn/iphone-16-pro-i.111.222',
                    title: 'iPhone 16 Pro 128GB',
                    mode: 'pill',
                  },
                  makeLookupReaders(missingOwnDataClient)
                ),
              RateDataUnavailableError
            );

            const outageClient = makeStubRateClient({
              products: () => ({ data: [], error: null, status: 503 }),
            });
            await assert.rejects(
              () =>
                lookupExtensionProduct(
                  {
                    platform: 'shopee',
                    url: 'https://shopee.vn/iphone-16-pro-i.111.222',
                    title: 'iPhone 16 Pro 128GB',
                    mode: 'pill',
                  },
                  makeLookupReaders(outageClient)
                ),
              RateDataUnavailableError
            );
          }
        );

        await withPollutedObjectPrototype({ status: 503 }, async () => {
          const omittedStatusClient = makeStubRateClient({
            products: () => ({ data: [], error: null }),
          });
          const res = await lookupExtensionProduct(
            {
              platform: 'shopee',
              url: 'https://shopee.vn/iphone-16-pro-i.111.222',
              title: 'iPhone 16 Pro 128GB',
              mode: 'pill',
            },
            makeLookupReaders(omittedStatusClient)
          );
          assert.equal(res.matchStatus, 'canonical_model');
        });
      });

      // Critical invariant: getRateClient returning a revoked Proxy (null fromFn)
      // still resolves canonical_model via catalog candidates.
      const revokedClient = makeRevokedProxy<Record<string, unknown>>({});
      const res = await lookupExtensionProduct(
        {
          platform: 'shopee',
          url: 'https://shopee.vn/iphone-16-pro-i.111.222',
          title: 'iPhone 16 Pro 128GB',
          mode: 'pill',
        },
        makeLookupReaders(revokedClient)
      );
      assert.equal(res.matchStatus, 'canonical_model');
    });
  });

  describe('lookupExtensionProduct master_products maybeSingle query', () => {
    const validProdRes = () => ({
      data: [
        {
          cluster_id: MASTER_ID,
          platform: 'shopee',
          platform_item_id: '222',
        },
      ],
      error: null,
      status: 200,
    });

    it('accepts genuine null miss as unpublished model and healthy plain/null-proto rows as exact_listing', async () => {
      for (const status of HEALTHY_HTTP_STATUSES) {
        const missEnvelope =
          status === undefined
            ? { data: null, error: null }
            : makeNullProto({ data: null, error: null, status });
        const missClient = makeStubRateClient({
          products: validProdRes,
          master_products: () => missEnvelope,
        });
        const missRes = await lookupExtensionProduct(
          {
            platform: 'shopee',
            url: 'https://shopee.vn/iphone-16-pro-i.111.222',
            title: 'iPhone 16 Pro 128GB',
            mode: 'pill',
          },
          makeLookupReaders(missClient)
        );
        // Genuine unpublished draft master must NOT fall back to catalog guess.
        assert.equal(missRes.matchStatus, 'not_found');
        assert.equal(missRes.masterProduct, null);
      }

      const nullProtoRowClient = makeStubRateClient({
        products: validProdRes,
        master_products: () =>
          makeNullProto({
            data: makeNullProto(
              makeMasterRow() as unknown as Record<string, unknown>
            ),
            error: null,
            status: 200,
          }),
      });
      const hitRes = await lookupExtensionProduct(
        {
          platform: 'shopee',
          url: 'https://shopee.vn/iphone-16-pro-i.111.222',
          title: 'iPhone 16 Pro 128GB',
          mode: 'pill',
        },
        makeLookupReaders(nullProtoRowClient, [])
      );
      assert.equal(hitRes.matchStatus, 'exact_listing');
      assert.equal(hitRes.masterProduct?.id, MASTER_ID);
    });

    it('fails closed with RateDataUnavailableError on bad statuses instead of falling through to listingOfUnpublishedModel', async () => {
      await withQuietConsole(async () => {
        for (const [label, status] of BAD_HTTP_STATUSES) {
          const client = makeStubRateClient({
            products: validProdRes,
            master_products: () => ({
              data: null,
              error: null,
              status,
            }),
          });
          await assert.rejects(
            () =>
              lookupExtensionProduct(
                {
                  platform: 'shopee',
                  url: 'https://shopee.vn/iphone-16-pro-i.111.222',
                  title: 'iPhone 16 Pro 128GB',
                  mode: 'pill',
                },
                makeLookupReaders(client)
              ),
            RateDataUnavailableError,
            `master_products query must fail closed on status=${label}`
          );
        }
      });
    });

    it('fails closed on malformed envelopes, throwing getters, missing own data, and non-null/non-plain-record data', async () => {
      const hostileMasterResponses: ReadonlyArray<readonly [string, unknown]> =
        [
          ['null envelope', null],
          ['undefined envelope', undefined],
          ['primitive envelope', 'ok'],
          ['array envelope', []],
          ['Date envelope', new Date()],
          ['revoked Proxy envelope', makeRevokedProxy({})],
          [
            'throwing ownKeys envelope',
            makeOwnKeysThrowingProxy({ data: null, error: null }),
          ],
          ['empty object envelope', {}],
          ['status-only envelope', { status: 200 }],
          ['missing own data', { error: null, status: 200 }],
          [
            'own __proto__ envelope',
            makeOwnProtoObject({ data: null, error: null }),
          ],
          ['throwing error getter', makeThrowingProp('error', { data: null })],
          ['throwing data getter', makeThrowingProp('data', { error: null })],
          [
            'throwing status getter',
            makeThrowingProp('status', { data: null, error: null }),
          ],
          ['falsy empty-string error', { data: null, error: '', status: 200 }],
          ['falsy zero error', { data: null, error: 0, status: 200 }],
          ['falsy boolean error', { data: null, error: false, status: 200 }],
          ['undefined data', { data: undefined, error: null, status: 200 }],
          ['empty array data', { data: [], error: null, status: 200 }],
          [
            'single-row array data',
            { data: [makeMasterRow()], error: null, status: 200 },
          ],
          ['string data', { data: 'master', error: null, status: 200 }],
          ['number data', { data: 42, error: null, status: 200 }],
          ['boolean data', { data: true, error: null, status: 200 }],
          ['Date data', { data: new Date(), error: null, status: 200 }],
          [
            'revoked Proxy data',
            { data: makeRevokedProxy({}), error: null, status: 200 },
          ],
          [
            'throwing ownKeys data',
            {
              data: makeOwnKeysThrowingProxy({ id: MASTER_ID }),
              error: null,
              status: 200,
            },
          ],
          [
            'own __proto__ data',
            {
              data: makeOwnProtoObject({ id: MASTER_ID }),
              error: null,
              status: 200,
            },
          ],
        ];

      await withQuietConsole(async () => {
        for (const [label, response] of hostileMasterResponses) {
          const client = makeStubRateClient({
            products: validProdRes,
            master_products: () => response,
          });
          await assert.rejects(
            () =>
              lookupExtensionProduct(
                {
                  platform: 'shopee',
                  url: 'https://shopee.vn/iphone-16-pro-i.111.222',
                  title: 'iPhone 16 Pro 128GB',
                  mode: 'pill',
                },
                makeLookupReaders(client)
              ),
            RateDataUnavailableError,
            `master_products query must fail closed on ${label}`
          );
        }

        // Rejected maybeSingle promise fails closed.
        const rejectingMasterClient = makeStubRateClient({
          products: validProdRes,
          master_products: () => Promise.reject(new Error('timeout')),
        });
        await assert.rejects(
          () =>
            lookupExtensionProduct(
              {
                platform: 'shopee',
                url: 'https://shopee.vn/iphone-16-pro-i.111.222',
                title: 'iPhone 16 Pro 128GB',
                mode: 'pill',
              },
              makeLookupReaders(rejectingMasterClient)
            ),
          RateDataUnavailableError
        );
      });
    });

    it('does not allow Object.prototype.data or status to forge a valid master_products envelope', async () => {
      await withQuietConsole(async () => {
        await withPollutedObjectPrototype(
          { data: null, status: 200 },
          async () => {
            const client = makeStubRateClient({
              products: validProdRes,
              master_products: () => ({ error: null }),
            });
            await assert.rejects(
              () =>
                lookupExtensionProduct(
                  {
                    platform: 'shopee',
                    url: 'https://shopee.vn/iphone-16-pro-i.111.222',
                    title: 'iPhone 16 Pro 128GB',
                    mode: 'pill',
                  },
                  makeLookupReaders(client)
                ),
              RateDataUnavailableError
            );
          }
        );
      });
    });
  });

  describe('ingestExtensionCrowdSignal enqueue_crowd_verify_signal RPC', () => {
    it('accepts healthy envelopes, single-element arrays, null-proto rows, and huge sparse arrays with zero hole scanning', async () => {
      for (const status of HEALTHY_HTTP_STATUSES) {
        const envelope =
          status === undefined
            ? { data: { state: 'enqueued', job_id: 'job-200' }, error: null }
            : makeNullProto({
                data: makeNullProto({
                  state: 'deduplicated',
                  job_id: 'job-201',
                }),
                error: null,
                status,
              });
        const res = await ingestExtensionCrowdSignal(makeValidCrowdInput(), {
          rpc: async () => envelope,
        } as CrowdIngestRpcClient);
        assert.equal(res.accepted, true, `healthy status=${String(status)}`);
        assert.equal(res.quarantinedForWorker, true);
        assert.equal(
          res.jobState,
          status === undefined ? 'enqueued' : 'deduplicated'
        );
        assert.equal(res.jobId, status === undefined ? 'job-200' : 'job-201');
      }

      // Row with only job_id defaults jobState to 'enqueued'; row with only state leaves jobId null.
      const jobIdOnly = await ingestExtensionCrowdSignal(
        makeValidCrowdInput(),
        {
          rpc: async () => ({
            data: { job_id: 'job-only-1' },
            error: null,
            status: 200,
          }),
        }
      );
      assert.equal(jobIdOnly.accepted, true);
      assert.equal(jobIdOnly.jobState, 'enqueued');
      assert.equal(jobIdOnly.jobId, 'job-only-1');

      const stateOnly = await ingestExtensionCrowdSignal(
        makeValidCrowdInput(),
        {
          rpc: async () => ({
            data: [{ state: 'queued' }],
            error: null,
            status: 200,
          }),
        }
      );
      assert.equal(stateOnly.accepted, true);
      assert.equal(stateOnly.jobState, 'queued');
      assert.equal(stateOnly.jobId, null);

      // Critical invariant: 10M sparse array with omitted status succeeds with zero hole scanning.
      const holeWatch = createHoleWatch();
      const sparseRpcData = new Array<unknown>(10_000_000);
      sparseRpcData[9_999_999] = {
        state: 'enqueued\uD800',
        job_id: 'job-1\uDC00',
      };
      const sparseRes = await ingestExtensionCrowdSignal(
        makeValidCrowdInput(),
        {
          rpc: async () => ({
            data: holeWatch.track(sparseRpcData),
            error: null,
          }),
        }
      );
      assert.equal(sparseRes.accepted, true);
      assert.equal(sparseRes.quarantinedForWorker, true);
      assert.equal(sparseRes.jobState, 'enqueued');
      assert.equal(sparseRes.jobId, 'job-1');
      holeWatch.assertNoHoleScan();
    });

    it('propagates RateDataUnavailableError on 502/503/504 and returns queue_error on 0, -0, 1xx, 204, 205, 3xx, 4xx, 429, 500, and invalid statuses', async () => {
      await withQuietConsole(async () => {
        for (const [label, status] of BAD_HTTP_STATUSES) {
          const run = () =>
            ingestExtensionCrowdSignal(makeValidCrowdInput(), {
              rpc: async () =>
                ({
                  data: { state: 'enqueued', job_id: 'job-should-not-accept' },
                  error: null,
                  status,
                }) as unknown as Awaited<
                  ReturnType<CrowdIngestRpcClient['rpc']>
                >,
            });
          if (status === 502 || status === 503 || status === 504) {
            await assert.rejects(
              run,
              RateDataUnavailableError,
              `crowd ingest must propagate RateDataUnavailableError on status=${label}`
            );
            continue;
          }
          const res = await run();
          assert.equal(
            res.accepted,
            false,
            `crowd ingest must fail closed on status=${label}`
          );
          assert.equal(res.quarantinedForWorker, false);
          assert.equal(res.jobState, 'queue_error');
          assert.equal(res.jobId, null);
        }
      });
    });

    it('returns queue_error on malformed envelopes, throwing getters, rejections, and empty/non-record data', async () => {
      const throwingElementArr: unknown[] = [];
      Object.defineProperty(throwingElementArr, 0, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('hostile rpc array element');
        },
      });
      const subArr = new SubArray({ state: 'enqueued', job_id: 'job-sub' });
      const allHolesSparse = new Array<unknown>(10_000_000);
      const holeWatch = createHoleWatch();
      const trackedAllHoles = holeWatch.track(allHolesSparse);

      const hostileRpcResponses: ReadonlyArray<readonly [string, unknown]> = [
        ['null envelope', null],
        ['undefined envelope', undefined],
        ['primitive envelope', 'ok'],
        ['array envelope', [{ state: 'enqueued', job_id: '1' }]],
        ['Date envelope', new Date()],
        ['revoked Proxy envelope', makeRevokedProxy({})],
        [
          'throwing ownKeys envelope',
          makeOwnKeysThrowingProxy({
            data: { state: 'enqueued' },
            error: null,
          }),
        ],
        ['empty object envelope', {}],
        ['status-only envelope', { status: 200 }],
        ['missing own data', { error: null, status: 200 }],
        [
          'own __proto__ envelope',
          makeOwnProtoObject({ data: { state: 'enqueued' }, error: null }),
        ],
        [
          'throwing error getter',
          makeThrowingProp('error', { data: { state: 'enqueued' } }),
        ],
        ['throwing data getter', makeThrowingProp('data', { error: null })],
        [
          'throwing status getter',
          makeThrowingProp('status', {
            data: { state: 'enqueued' },
            error: null,
          }),
        ],
        [
          'falsy empty-string error',
          { data: { state: 'enqueued' }, error: '' },
        ],
        ['falsy zero error', { data: { state: 'enqueued' }, error: 0 }],
        ['falsy boolean error', { data: { state: 'enqueued' }, error: false }],
        [
          'hostile error getter',
          {
            data: null,
            error: makeThrowingProp('message', {
              code: 'secret_internal_code',
            }),
          },
        ],
        ['revoked Proxy error', { data: null, error: makeRevokedProxy({}) }],
        ['null data', { data: null, error: null, status: 200 }],
        ['undefined data', { data: undefined, error: null, status: 200 }],
        ['empty array data', { data: [], error: null, status: 200 }],
        [
          'all-holes sparse array',
          { data: trackedAllHoles, error: null, status: 200 },
        ],
        ['Array subclass data', { data: subArr, error: null, status: 200 }],
        [
          'revoked Proxy array data',
          { data: makeRevokedProxy([]), error: null, status: 200 },
        ],
        [
          'throwing element array',
          { data: throwingElementArr, error: null, status: 200 },
        ],
        ['string data', { data: 'enqueued', error: null, status: 200 }],
        ['number data', { data: 1, error: null, status: 200 }],
        ['boolean data', { data: true, error: null, status: 200 }],
        ['Date data', { data: new Date(), error: null, status: 200 }],
        ['[null] data', { data: [null], error: null, status: 200 }],
        ['["enqueued"] data', { data: ['enqueued'], error: null, status: 200 }],
        ['[Date] data', { data: [new Date()], error: null, status: 200 }],
        [
          '[revokedProxy] data',
          { data: [makeRevokedProxy({})], error: null, status: 200 },
        ],
        ['empty object {} data', { data: {}, error: null, status: 200 }],
        ['[{}] data', { data: [{}], error: null, status: 200 }],
        [
          'unrelated gateway object',
          { data: { message: 'proxy ok' }, error: null, status: 200 },
        ],
        [
          'empty state and job_id',
          { data: { state: '', job_id: '' }, error: null, status: 200 },
        ],
        [
          'whitespace-only state and null job_id',
          { data: { state: '   ', job_id: null }, error: null, status: 200 },
        ],
        [
          'lone-surrogate-only state and job_id',
          {
            data: { state: '\uD800', job_id: '\uDC00' },
            error: null,
            status: 200,
          },
        ],
        [
          'non-string state',
          { data: { state: 123, job_id: 'job-1' }, error: null, status: 200 },
        ],
        [
          'non-string job_id',
          { data: { state: 'enqueued', job_id: 99 }, error: null, status: 200 },
        ],
        [
          'throwing row.state getter',
          {
            data: makeThrowingProp('state', { job_id: 'job-1' }),
            error: null,
            status: 200,
          },
        ],
        [
          'throwing row.job_id getter',
          {
            data: makeThrowingProp('job_id', { state: 'enqueued' }),
            error: null,
            status: 200,
          },
        ],
        [
          'own __proto__ row',
          {
            data: makeOwnProtoObject({ state: 'enqueued', job_id: 'job-1' }),
            error: null,
            status: 200,
          },
        ],
      ];

      await withQuietConsole(async () => {
        for (const [label, response] of hostileRpcResponses) {
          const res = await ingestExtensionCrowdSignal(makeValidCrowdInput(), {
            rpc: async () =>
              response as Awaited<ReturnType<CrowdIngestRpcClient['rpc']>>,
          });
          assert.equal(
            res.accepted,
            false,
            `crowd ingest must fail closed on ${label}`
          );
          assert.equal(res.quarantinedForWorker, false);
          assert.equal(res.jobState, 'queue_error');
          assert.equal(res.jobId, null);
          assert.equal(res.reason.includes('secret_internal_code'), false);
        }

        // Transient async rejection propagates sanitized RateDataUnavailableError,
        // while non-transient synchronous throw returns queue_error.
        await assert.rejects(
          () =>
            ingestExtensionCrowdSignal(makeValidCrowdInput(), {
              rpc: async () => {
                throw new Error('ECONNRESET secret_db_host');
              },
            }),
          (err: unknown) => {
            assert.ok(err instanceof RateDataUnavailableError);
            assert.equal(err.message.includes('secret_db_host'), false);
            return true;
          }
        );

        const syncThrowRes = await ingestExtensionCrowdSignal(
          makeValidCrowdInput(),
          {
            rpc: () => {
              throw new Error('sync rpc failure');
            },
          }
        );
        assert.equal(syncThrowRes.accepted, false);
        assert.equal(syncThrowRes.quarantinedForWorker, false);
        assert.equal(syncThrowRes.jobState, 'queue_error');
        assert.equal(syncThrowRes.jobId, null);
      });

      holeWatch.assertNoHoleScan();
    });

    it('resists Object.prototype and Array.prototype pollution on envelope and row fields', async () => {
      await withQuietConsole(async () => {
        await withPollutedObjectPrototype(
          {
            status: 200,
            data: { state: 'polluted', job_id: 'polluted-job' },
            state: 'polluted_state',
            job_id: 'polluted_job',
          },
          async () => {
            await withPollutedArrayPrototype(
              { 0: { state: 'arr_polluted', job_id: 'arr_job' } },
              async () => {
                // Missing own data must fail closed even with Object.prototype.data.
                const missingData = await ingestExtensionCrowdSignal(
                  makeValidCrowdInput(),
                  {
                    rpc: async () =>
                      ({ error: null }) as unknown as Awaited<
                        ReturnType<CrowdIngestRpcClient['rpc']>
                      >,
                  }
                );
                assert.equal(missingData.accepted, false);
                assert.equal(missingData.jobState, 'queue_error');

                // Empty row {} must not read Object.prototype.state or job_id.
                const emptyRow = await ingestExtensionCrowdSignal(
                  makeValidCrowdInput(),
                  {
                    rpc: async () => ({ data: {}, error: null }),
                  }
                );
                assert.equal(emptyRow.accepted, false);
                assert.equal(emptyRow.jobState, 'queue_error');

                // Empty array [] must not read Array.prototype[0].
                const emptyArr = await ingestExtensionCrowdSignal(
                  makeValidCrowdInput(),
                  {
                    rpc: async () => ({ data: [], error: null }),
                  }
                );
                assert.equal(emptyArr.accepted, false);
                assert.equal(emptyArr.jobState, 'queue_error');

                // Own status 503 must not be masked by Object.prototype.status = 200.
                await assert.rejects(
                  () =>
                    ingestExtensionCrowdSignal(makeValidCrowdInput(), {
                      rpc: async () => ({
                        data: { state: 'enqueued', job_id: 'job-1' },
                        error: null,
                        status: 503,
                      }),
                    }),
                  RateDataUnavailableError
                );
              }
            );
          }
        );

        // Polluted Object.prototype.status = 503 must not poison valid omitted-status mocks.
        await withPollutedObjectPrototype({ status: 503 }, async () => {
          const validMock = await ingestExtensionCrowdSignal(
            makeValidCrowdInput(),
            {
              rpc: async () => ({
                data: { state: 'enqueued', job_id: 'job-ok' },
                error: null,
              }),
            }
          );
          assert.equal(validMock.accepted, true);
          assert.equal(validMock.jobState, 'enqueued');
          assert.equal(validMock.jobId, 'job-ok');
        });
      });
    });
  });
});
