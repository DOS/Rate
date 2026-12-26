import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type { MerchantOffer, RateSchemaClient } from '@/lib/rate-api';
import type { ItemRouteDeps } from '../item-route';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

Object.assign(globalThis, { AsyncLocalStorage });

type RateApiModule = typeof import('@/lib/rate-api');
type MerchantV5Module =
  typeof import('@/app/[locale]/merchants/[id]/merchant-v5-data');
type ItemRouteModule = typeof import('../item-route');
type McpInsightsModule = typeof import('../mcp-insights');
type ProductOriginProfileModule = typeof import('@/lib/product-origin-profile');

let rateApi!: RateApiModule;
let merchantV5!: MerchantV5Module;
let itemRoute!: ItemRouteModule;
let mcpInsights!: McpInsightsModule;
let originProfile!: ProductOriginProfileModule;

before(async () => {
  rateApi = await import('@/lib/rate-api');
  merchantV5 = await import('@/app/[locale]/merchants/[id]/merchant-v5-data');
  itemRoute = await import('../item-route');
  mcpInsights = await import('../mcp-insights');
  originProfile = await import('@/lib/product-origin-profile');
});

const MERCHANT_ID = '11111111-1111-4111-8111-111111115038';
const BUSINESS_ID = '22222222-2222-4222-8222-222222225038';
const REVIEW_ID = '33333333-3333-4333-8333-333333335038';
const MASTER_ID = '44444444-4444-4444-8444-444444445038';
const ITEM_ID = '55555555-5555-4555-8555-555555555038';
const OFFER_ID = '66666666-6666-4666-8666-666666665038';
const CAT_PHONES_ID = '77777777-7777-4777-8777-777777775038';
const CAT_NEW_ID = '88888888-8888-4888-8888-888888885038';
const IDENTIFIER_ID = '99999999-9999-4999-8999-999999995038';
const VALID_GTIN = '8934563138165';

const SAMPLE_OFFER: MerchantOffer = {
  id: OFFER_ID,
  product_id: OFFER_ID,
  cluster_id: MASTER_ID,
  price: 15_000_000,
  price_original: 18_000_000,
  currency: 'VND',
  availability: 'in_stock',
  merchant: {
    id: MERCHANT_ID,
    name: 'Test Store',
    platform: 'shopee',
    is_official: true,
  },
} as unknown as MerchantOffer;

const SAMPLE_MASTER_PRODUCT_ROW = {
  id: MASTER_ID,
  slug: 'wave123-origin-phone',
  name: 'Wave123 Origin Phone',
  brand: 'Acme',
  model: 'W123',
  category_id: CAT_PHONES_ID,
  status: 'published',
  thumbnail: 'https://cdn.rate.vn/wave123.jpg',
  images: [],
  rating_score: 4.5,
  user_rating_weighted: 4.5,
  average_rating: 4.5,
  expert_rating: 8.6,
  total_reviews: 25,
  authentic_review_count: 20,
  min_price: 15_000_000,
  merchant_count: 3,
  metadata: { category_slug: 'smartphones' },
  specifications: {},
};

const SAMPLE_IDENTIFIER_ROW = {
  id: IDENTIFIER_ID,
  master_product_id: MASTER_ID,
  item_id: ITEM_ID,
  identifier_type: 'ean13',
  identifier_value: VALID_GTIN,
  normalized_value: VALID_GTIN,
  market_code: 'VN',
  gs1_prefix_country: 'VN',
  country_of_origin: 'VN',
  authorized_distributor: null,
  provenance: 'brand_official',
  source_url: 'https://example.com/origin',
  verified_at: '2026-12-20T00:00:00Z',
  created_at: '2026-12-20T00:00:00Z',
};

const SAMPLE_ORIGIN_PROFILE_ROW = {
  master_product_id: MASTER_ID,
  country_of_origin: 'VN',
  origin_status: 'resolved',
  conflicting_countries: [],
  provenance: 'brand_official',
  source_url: 'https://example.com/origin',
  source_listing_count: 3,
  verified_at: '2026-12-20T00:00:00Z',
};

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
  originProfile.resetOriginSchemaCacheForTests();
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

async function withSupabaseEnv(fn: () => Promise<void>): Promise<void> {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://wave123-test.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'wave123-test-anon-key';
  try {
    await fn();
  } finally {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
  }
}

function makeThrowingProtoProxy(): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        throw new Error(`throwing proxy get(${String(prop)})`);
      },
      getPrototypeOf() {
        throw new Error('throwing proxy getPrototypeOf');
      },
    }
  );
}

function makeThrowingHasOwnProxy(): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        return undefined;
      },
      getOwnPropertyDescriptor() {
        throw new Error('throwing proxy getOwnPropertyDescriptor');
      },
    }
  );
}

function makeThrowingGetterEnvelope(
  throwingKey: 'data' | 'error' | 'status'
): Record<string, unknown> {
  const envelope: Record<string, unknown> = {
    data: [],
    error: null,
    status: 200,
  };
  Object.defineProperty(envelope, throwingKey, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing ${throwingKey} getter`);
    },
  });
  return envelope;
}

interface EnvelopeCase {
  readonly label: string;
  readonly envelope: unknown;
}

function buildPoisonListEnvelopes(): readonly EnvelopeCase[] {
  return [
    // Non-record envelopes
    { label: 'null envelope', envelope: null },
    { label: 'undefined envelope', envelope: undefined },
    { label: 'string HTML 503', envelope: '<html>503</html>' },
    { label: 'number envelope', envelope: 503 },
    { label: 'array envelope', envelope: [] },
    {
      label: 'prototype-delegated envelope',
      envelope: Object.create({ data: [], error: null, status: 200 }),
    },
    {
      label: 'throwing getPrototypeOf proxy',
      envelope: makeThrowingProtoProxy(),
    },
    {
      label: 'throwing getOwnPropertyDescriptor proxy',
      envelope: makeThrowingHasOwnProxy(),
    },

    // Empty / incomplete envelopes
    { label: 'empty plain {}', envelope: {} },
    { label: 'empty null-proto object', envelope: Object.create(null) },
    { label: 'status-only envelope', envelope: { status: 200 } },
    {
      label: 'error:null without own data',
      envelope: { error: null, status: 200 },
    },

    // Throwing getters
    {
      label: 'throwing data getter',
      envelope: makeThrowingGetterEnvelope('data'),
    },
    {
      label: 'throwing error getter',
      envelope: makeThrowingGetterEnvelope('error'),
    },
    {
      label: 'throwing status getter',
      envelope: makeThrowingGetterEnvelope('status'),
    },

    // status: 0 and invalid statuses
    {
      label: 'status 0 (error-less)',
      envelope: { data: [], error: null, status: 0 },
    },
    {
      label: 'status 0 with PGRST205 error',
      envelope: {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 0,
      },
    },
    {
      label: 'status 0 with 42P01 error',
      envelope: {
        data: null,
        error: { code: '42P01', message: 'relation does not exist' },
        status: 0,
      },
    },
    {
      label: 'status NaN',
      envelope: { data: [], error: null, status: Number.NaN },
    },
    {
      label: 'status Infinity',
      envelope: { data: [], error: null, status: Number.POSITIVE_INFINITY },
    },
    { label: 'status 99', envelope: { data: [], error: null, status: 99 } },
    { label: 'status 600', envelope: { data: [], error: null, status: 600 } },
    { label: 'status 999', envelope: { data: [], error: null, status: 999 } },
    {
      label: 'status 200.5 non-integer',
      envelope: { data: [], error: null, status: 200.5 },
    },
    {
      label: 'status "bad"',
      envelope: { data: [], error: null, status: 'bad' },
    },
    {
      label: 'status "0"',
      envelope: { data: [], error: null, status: '0' },
    },
    {
      label: 'status "999"',
      envelope: { data: [], error: null, status: '999' },
    },
    {
      label: 'status ""',
      envelope: { data: [], error: null, status: '' },
    },
    {
      label: 'status null',
      envelope: { data: [], error: null, status: null },
    },

    // String & numeric 5xx
    {
      label: 'string status "503" (error-less)',
      envelope: { data: [], error: null, status: '503' },
    },
    {
      label: 'padded string status " 502 " (error-less)',
      envelope: { data: [], error: null, status: ' 502 ' },
    },
    {
      label: 'numeric status 503 (error-less)',
      envelope: { data: [], error: null, status: 503 },
    },
    {
      label: 'string status "503" with PGRST205',
      envelope: {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: '503',
      },
    },

    // Error-less 4xx and 204
    {
      label: 'error-less 429',
      envelope: { data: [], error: null, status: 429 },
    },
    {
      label: 'error-less string "429"',
      envelope: { data: [], error: null, status: '429' },
    },
    {
      label: 'error-less 403',
      envelope: { data: [], error: null, status: 403 },
    },
    {
      label: 'error-less string "403"',
      envelope: { data: [], error: null, status: '403' },
    },
    {
      label: 'error-less 401',
      envelope: { data: [], error: null, status: 401 },
    },
    {
      label: 'error-less 400',
      envelope: { data: [], error: null, status: 400 },
    },
    {
      label: 'error-less 204',
      envelope: { data: [], error: null, status: 204 },
    },

    // Non-array data on 200
    {
      label: 'data null on 200',
      envelope: { data: null, error: null, status: 200 },
    },
    {
      label: 'data string HTML on 200',
      envelope: { data: '<html>503</html>', error: null, status: 200 },
    },
    {
      label: 'data object on 200',
      envelope: { data: { unexpected: true }, error: null, status: 200 },
    },

    // Falsy non-nullish errors
    {
      label: 'empty string error',
      envelope: { data: [], error: '', status: 200 },
    },
    {
      label: 'boolean false error',
      envelope: { data: [], error: false, status: 200 },
    },
    {
      label: 'numeric 0 error',
      envelope: { data: [], error: 0, status: 200 },
    },
  ];
}

const CORE_CACHE_POISON_CASES: readonly EnvelopeCase[] = [
  { label: 'status 0', envelope: { data: [], error: null, status: 0 } },
  {
    label: 'string "503"',
    envelope: { data: [], error: null, status: '503' },
  },
  {
    label: 'status NaN',
    envelope: { data: [], error: null, status: Number.NaN },
  },
  { label: 'status 999', envelope: { data: [], error: null, status: 999 } },
  {
    label: 'status "bad"',
    envelope: { data: [], error: null, status: 'bad' },
  },
  { label: 'error-less 429', envelope: { data: [], error: null, status: 429 } },
  { label: 'error-less 403', envelope: { data: [], error: null, status: 403 } },
];

function makeChainClient(
  handler: (table: string, meta: { from?: number; terminal: string }) => unknown
): RateSchemaClient {
  return {
    from(table: string) {
      let lastFrom: number | undefined;
      let lastTerminal = 'then';
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of [
        'select',
        'eq',
        'in',
        'gt',
        'gte',
        'lte',
        'is',
        'not',
        'filter',
        'or',
        'order',
      ]) {
        builder[method] = chain;
      }
      builder.limit = () => {
        lastTerminal = 'limit';
        return builder;
      };
      builder.maybeSingle = () =>
        Promise.resolve(
          handler(table, { from: lastFrom, terminal: 'maybeSingle' })
        );
      builder.range = (from: number) => {
        lastFrom = from;
        lastTerminal = 'range';
        return builder;
      };
      builder.then = (
        onFulfilled?: (v: unknown) => unknown,
        onRejected?: (e: unknown) => unknown
      ) =>
        Promise.resolve(
          handler(table, { from: lastFrom, terminal: lastTerminal })
        ).then(onFulfilled, onRejected);
      return builder;
    },
  } as unknown as RateSchemaClient;
}

describe('Wave 123: merchant-v5-data strict PostgREST envelopes (DOS/Rate#5038)', () => {
  it('rejects every poison envelope in readLinkedVerifiedBusinessWithClient (both tables) and readSellerRepliesWithClient', async () => {
    const cases = buildPoisonListEnvelopes();
    for (const tc of cases) {
      // 1. business_listings query fails
      const listingsClient = makeChainClient(() => tc.envelope);
      await assert.rejects(
        () =>
          merchantV5.readLinkedVerifiedBusinessWithClient(
            listingsClient as unknown as Parameters<
              MerchantV5Module['readLinkedVerifiedBusinessWithClient']
            >[0],
            MERCHANT_ID,
            { throwOnError: true }
          ),
        rateApi.RateDataUnavailableError,
        `business_listings ${tc.label} must throw RateDataUnavailableError`
      );

      // 2. businesses query fails after valid listing row
      const businessesClient = makeChainClient((table) => {
        if (table === 'business_listings') {
          return {
            data: [{ business_id: BUSINESS_ID }],
            error: null,
            status: 200,
          };
        }
        return tc.envelope;
      });
      await assert.rejects(
        () =>
          merchantV5.readLinkedVerifiedBusinessWithClient(
            businessesClient as unknown as Parameters<
              MerchantV5Module['readLinkedVerifiedBusinessWithClient']
            >[0],
            MERCHANT_ID,
            { throwOnError: true }
          ),
        rateApi.RateDataUnavailableError,
        `businesses ${tc.label} must throw RateDataUnavailableError`
      );

      // 3. reviews seller_reply query fails
      const repliesClient = makeChainClient(() => tc.envelope);
      await assert.rejects(
        () =>
          merchantV5.readSellerRepliesWithClient(
            repliesClient as unknown as Parameters<
              MerchantV5Module['readSellerRepliesWithClient']
            >[0],
            [REVIEW_ID],
            { throwOnError: true }
          ),
        rateApi.RateDataUnavailableError,
        `reviews ${tc.label} must throw RateDataUnavailableError`
      );
    }
  });

  it('accepts omitted status, numeric 200, and string "200" in merchant-v5-data readers', async () => {
    for (const validStatus of [undefined, 200, '200', 206, '206']) {
      const client = makeChainClient((table) => {
        const base = validStatus === undefined ? {} : { status: validStatus };
        if (table === 'business_listings') {
          return {
            ...base,
            data: [{ business_id: BUSINESS_ID }],
            error: null,
          };
        }
        if (table === 'businesses') {
          return {
            ...base,
            data: [
              {
                id: BUSINESS_ID,
                slug: 'acme-official',
                name: 'Acme Official',
                primary_domain: 'acme.vn',
                verification_status: 'verified',
              },
            ],
            error: null,
          };
        }
        return {
          ...base,
          data: [{ id: REVIEW_ID, seller_reply: 'Thanks for your review!' }],
          error: null,
        };
      });

      const biz = await merchantV5.readLinkedVerifiedBusinessWithClient(
        client as unknown as Parameters<
          MerchantV5Module['readLinkedVerifiedBusinessWithClient']
        >[0],
        MERCHANT_ID,
        { throwOnError: true }
      );
      assert.equal(biz?.slug, 'acme-official');

      const replies = await merchantV5.readSellerRepliesWithClient(
        client as unknown as Parameters<
          MerchantV5Module['readSellerRepliesWithClient']
        >[0],
        [REVIEW_ID],
        { throwOnError: true }
      );
      assert.equal(replies[REVIEW_ID], 'Thanks for your review!');
    }
  });

  it('never writes null or empty entries into withRateDataCache on status 0, "503", invalid statuses, or error-less 429/403', async () => {
    await withSupabaseEnv(async () => {
      for (const tc of CORE_CACHE_POISON_CASES) {
        await withStubIncrementalCache(async (trace) => {
          let healthy = false;
          rateApi.setRateClientForTests(
            makeChainClient((table) => {
              if (!healthy) return tc.envelope;
              if (table === 'business_listings') {
                return {
                  data: [{ business_id: BUSINESS_ID }],
                  error: null,
                  status: 200,
                };
              }
              if (table === 'businesses') {
                return {
                  data: [
                    {
                      id: BUSINESS_ID,
                      slug: 'acme-official',
                      name: 'Acme Official',
                      primary_domain: 'acme.vn',
                      verification_status: 'verified',
                    },
                  ],
                  error: null,
                  status: 200,
                };
              }
              return {
                data: [{ id: REVIEW_ID, seller_reply: 'Verified reply' }],
                error: null,
                status: 200,
              };
            })
          );

          const degradedBiz =
            await merchantV5.getLinkedVerifiedBusinessForMerchant(MERCHANT_ID);
          assert.equal(
            degradedBiz,
            null,
            `linked business fail-open on ${tc.label}`
          );
          const degradedReplies = await merchantV5.getSellerRepliesForReviewIds(
            MERCHANT_ID,
            [REVIEW_ID]
          );
          assert.deepEqual(
            degradedReplies,
            {},
            `seller replies fail-open on ${tc.label}`
          );
          assert.equal(
            trace.sets.length,
            0,
            `withRateDataCache must NOT store poisoned merchant entry for ${tc.label}`
          );

          healthy = true;
          const recoveredBiz =
            await merchantV5.getLinkedVerifiedBusinessForMerchant(MERCHANT_ID);
          assert.equal(recoveredBiz?.slug, 'acme-official');
          const recoveredReplies =
            await merchantV5.getSellerRepliesForReviewIds(MERCHANT_ID, [
              REVIEW_ID,
            ]);
          assert.equal(recoveredReplies[REVIEW_ID], 'Verified reply');
          assert.equal(trace.sets.length, 2);
        });
      }
    });
  });
});

describe('Wave 123: item-route readDbResponse strict envelopes (DOS/Rate#5038)', () => {
  it('rejects every poison envelope in getCachedCategorySlugById', async () => {
    for (const tc of buildPoisonListEnvelopes()) {
      const client = makeChainClient(() => tc.envelope);
      await assert.rejects(
        () =>
          itemRoute.getCachedCategorySlugById({
            client: client as unknown as NonNullable<ItemRouteDeps['client']>,
          }),
        rateApi.RateDataUnavailableError,
        `getCachedCategorySlugById ${tc.label} must throw RateDataUnavailableError`
      );
    }
  });

  it('rejects poison envelopes and non-record data in uncached category lookup while keeping genuine maybeSingle null', async () => {
    const item = {
      id: ITEM_ID,
      item_key: 'acme:wave123',
      slug: 'acme-wave123',
      name: 'Acme Wave123',
      brand: 'Acme',
      model: 'Wave123',
      category_id: CAT_NEW_ID,
      default_variant_id: null,
      min_price: 10_000_000,
      max_price: 10_000_000,
      price_variant_count: 1,
      merchant_count: 1,
      listing_count: 1,
      unknown_variant_listing_count: 0,
      updated_at: null,
    };

    const singlePoisonCases: readonly EnvelopeCase[] = [
      ...CORE_CACHE_POISON_CASES,
      { label: 'empty {}', envelope: {} },
      { label: 'status-only', envelope: { status: 200 } },
      {
        label: 'error:null without data',
        envelope: { error: null, status: 200 },
      },
      {
        label: 'non-record string data on 200',
        envelope: { data: '<html>503</html>', error: null, status: 200 },
      },
      {
        label: 'array data on maybeSingle 200',
        envelope: { data: [], error: null, status: 200 },
      },
      {
        label: 'status 0 with PGRST205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'missing' },
          status: 0,
        },
      },
      {
        label: 'string "503" with PGRST205',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'missing' },
          status: '503',
        },
      },
    ];

    for (const tc of singlePoisonCases) {
      const client = makeChainClient((_table, meta) => {
        if (meta.terminal === 'maybeSingle') {
          return tc.envelope;
        }
        return {
          data: [{ id: CAT_PHONES_ID, slug: 'smartphones' }],
          error: null,
          status: 200,
        };
      });

      await assert.rejects(
        () =>
          itemRoute.resolveItemRoute(
            { slug: item.slug, categoryBasePath: '/smartphones' },
            {
              client: client as unknown as NonNullable<ItemRouteDeps['client']>,
              resolveCatalogSlug: async () => ({
                kind: 'item',
                item,
                variant: null,
              }),
              getItemVariants: async () => [],
            }
          ),
        rateApi.RateDataUnavailableError,
        `resolveItemRoute uncached category lookup ${tc.label} must throw RateDataUnavailableError`
      );
    }

    // Genuine maybeSingle not-found ({ data: null, error: null, status: 200 })
    // does not throw; the unknown category resolves to not_found.
    const notFoundClient = makeChainClient((_table, meta) => {
      if (meta.terminal === 'maybeSingle') {
        return { data: null, error: null, status: 200 };
      }
      return {
        data: [{ id: CAT_PHONES_ID, slug: 'smartphones' }],
        error: null,
        status: 200,
      };
    });
    const plan = await itemRoute.resolveItemRoute(
      { slug: item.slug, categoryBasePath: '/smartphones' },
      {
        client: notFoundClient as unknown as NonNullable<
          ItemRouteDeps['client']
        >,
        resolveCatalogSlug: async () => ({
          kind: 'item',
          item,
          variant: null,
        }),
        getItemVariants: async () => [],
      }
    );
    assert.deepEqual(plan, { kind: 'not_found' });
  });

  it('never poisons withRateDataCache for getCachedCategorySlugById on default client', async () => {
    for (const tc of CORE_CACHE_POISON_CASES) {
      await withStubIncrementalCache(async (trace) => {
        let healthy = false;
        rateApi.setRateClientForTests(
          makeChainClient(() =>
            healthy
              ? {
                  data: [{ id: CAT_PHONES_ID, slug: 'smartphones' }],
                  error: null,
                  status: '200',
                }
              : tc.envelope
          )
        );

        await assert.rejects(
          () => itemRoute.getCachedCategorySlugById(),
          rateApi.RateDataUnavailableError,
          `default getCachedCategorySlugById ${tc.label} must reject`
        );
        assert.equal(
          trace.sets.length,
          0,
          `withRateDataCache must not write empty category map on ${tc.label}`
        );

        healthy = true;
        const recovered = await itemRoute.getCachedCategorySlugById();
        assert.equal(recovered.get(CAT_PHONES_ID), 'smartphones');
        assert.equal(trace.sets.length, 1);
      });
    }
  });
});

describe('Wave 123: mcp-insights strict PostgREST envelopes (DOS/Rate#5038)', () => {
  it('isMissingHighlightReviewSchemaError rejects status 0, string "503", invalid statuses, and throwing getters while keeping genuine PGRST205/42P01', () => {
    // Genuine missing schema with omitted or < 500 status
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError({ code: 'PGRST205' }),
      true
    );
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError({ code: '42P01' }, 404),
      true
    );
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError(
        { code: 'PGRST205' },
        '404'
      ),
      true
    );
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError({
        code: '42P01',
        status: '400',
      }),
      true
    );

    // Invalid / 0 / 5xx responseStatus or error.status must return false
    const badStatuses: readonly unknown[] = [
      0,
      '0',
      '503',
      503,
      500,
      '502',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      99,
      600,
      999,
      '999',
      'bad',
      '',
      null,
      {},
    ];
    for (const badStatus of badStatuses) {
      assert.equal(
        mcpInsights.isMissingHighlightReviewSchemaError(
          { code: 'PGRST205' },
          badStatus
        ),
        false,
        `responseStatus=${String(badStatus)} must not match missing schema`
      );
      assert.equal(
        mcpInsights.isMissingHighlightReviewSchemaError({
          code: '42P01',
          status: badStatus,
        }),
        false,
        `error.status=${String(badStatus)} must not match missing schema`
      );
    }

    // Throwing status getter on error
    const throwingErr: Record<string, unknown> = { code: 'PGRST205' };
    Object.defineProperty(throwingErr, 'status', {
      enumerable: true,
      get() {
        throw new Error('status getter boom');
      },
    });
    assert.equal(
      mcpInsights.isMissingHighlightReviewSchemaError(throwingErr),
      false
    );
  });

  it('normalizeHighlightPagedDbResponse rejects poison envelopes and never downgrades PGRST103/PGRST205 on 0, "503", or invalid status', () => {
    for (const tc of buildPoisonListEnvelopes()) {
      const normalized = mcpInsights.normalizeHighlightPagedDbResponse(
        tc.envelope,
        {
          ignoreMissingSchema: true,
        }
      );
      assert.equal(
        normalized.data,
        null,
        `normalizeHighlightPagedDbResponse ${tc.label} must return data: null`
      );
      assert.ok(
        normalized.error !== null,
        `normalizeHighlightPagedDbResponse ${tc.label} must return non-null error`
      );
    }

    // PGRST103 with status 0, "503", NaN, "bad" must NOT forward code PGRST103
    for (const badStatus of [0, '503', Number.NaN, 999, 'bad']) {
      const fromRes = mcpInsights.normalizeHighlightPagedDbResponse({
        data: null,
        error: { code: 'PGRST103', message: 'Range Not Satisfiable' },
        status: badStatus,
      });
      assert.equal(fromRes.data, null);
      assert.notEqual(
        fromRes.error?.code,
        'PGRST103',
        `PGRST103 with response status=${String(badStatus)} must not pass through`
      );

      const fromErr = mcpInsights.normalizeHighlightPagedDbResponse({
        data: null,
        error: {
          code: 'PGRST103',
          message: 'Range Not Satisfiable',
          status: badStatus,
        },
        status: 416,
      });
      assert.equal(fromErr.data, null);
      assert.notEqual(
        fromErr.error?.code,
        'PGRST103',
        `PGRST103 with error.status=${String(badStatus)} must not pass through`
      );
    }

    // Genuine PGRST103 with status 416 preserves code for fetchAllRows pagination
    const validRangeEnd = mcpInsights.normalizeHighlightPagedDbResponse({
      data: null,
      error: { code: 'PGRST103', message: 'Range Not Satisfiable' },
      status: 416,
    });
    assert.equal(validRangeEnd.data, null);
    assert.equal(validRangeEnd.error?.code, 'PGRST103');

    // Genuine PGRST205 with status 404 and ignoreMissingSchema degrades to empty
    const validMissing = mcpInsights.normalizeHighlightPagedDbResponse(
      {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 404,
      },
      { ignoreMissingSchema: true }
    );
    assert.deepEqual(validMissing, { data: [], error: null, count: 0 });
  });

  it('queryMasterProductPriceHistoryWindow rejects poison envelopes and invalid-status PGRST103 while preserving valid 416 PGRST103', async () => {
    const startIso = '2026-11-26T00:00:00.000Z';
    const endIso = '2026-12-26T00:00:00.000Z';

    await withQuietConsole(async () => {
      for (const tc of buildPoisonListEnvelopes()) {
        const client = makeChainClient(() => tc.envelope);
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductPriceHistoryWindow(
              MASTER_ID,
              [SAMPLE_OFFER],
              startIso,
              endIso,
              client
            ),
          rateApi.RateDataUnavailableError,
          `price history ${tc.label} must throw RateDataUnavailableError`
        );
      }

      // PGRST103 on from > 0 with status 0, "503", NaN, or "bad" must reject
      for (const badStatus of [0, '503', Number.NaN, 'bad']) {
        const pgrst103BadClient = makeChainClient((_table, meta) => {
          if (meta.terminal === 'limit') {
            return { data: [], error: null, status: 200 };
          }
          if (meta.from === 0) {
            const pageRows = Array.from({ length: 1000 }, (_, i) => ({
              id: `ph-${i}`,
              product_id: OFFER_ID,
              price: 15_000_000,
              price_original: 18_000_000,
              recorded_at: '2026-12-20T00:00:00.000Z',
              source: 'crawl',
            }));
            return { data: pageRows, error: null, status: 200, count: 1001 };
          }
          return {
            data: null,
            error: { code: 'PGRST103', message: 'Range Not Satisfiable' },
            status: badStatus,
          };
        });
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductPriceHistoryWindow(
              MASTER_ID,
              [SAMPLE_OFFER],
              startIso,
              endIso,
              pgrst103BadClient
            ),
          rateApi.RateDataUnavailableError,
          `price history PGRST103 with status=${String(badStatus)} must throw RateDataUnavailableError`
        );
      }

      // Genuine PGRST103 with status 416 on from > 0 finishes cleanly
      const pgrst103ValidClient = makeChainClient((_table, meta) => {
        if (meta.terminal === 'limit') {
          return { data: [], error: null, status: 200 };
        }
        if (meta.from === 0) {
          const pageRows = Array.from({ length: 1000 }, (_, i) => ({
            id: `ph-ok-${i}`,
            product_id: OFFER_ID,
            price: 15_000_000,
            price_original: 18_000_000,
            recorded_at: '2026-12-20T00:00:00.000Z',
            source: 'crawl',
          }));
          return { data: pageRows, error: null, status: 200, count: 1000 };
        }
        return {
          data: null,
          error: { code: 'PGRST103', message: 'Range Not Satisfiable' },
          status: 416,
        };
      });
      const okSummary = await mcpInsights.queryMasterProductPriceHistoryWindow(
        MASTER_ID,
        [SAMPLE_OFFER],
        startIso,
        endIso,
        pgrst103ValidClient
      );
      assert.ok(okSummary.points.length > 0);
    });
  });

  it('queryMasterProductReviewHighlights validates master_products envelope and non-record data, plus reviews envelopes', async () => {
    const masterPoisonCases: readonly EnvelopeCase[] = [
      ...CORE_CACHE_POISON_CASES,
      { label: 'empty {}', envelope: {} },
      { label: 'status-only', envelope: { status: 200 } },
      {
        label: 'error:null without data',
        envelope: { error: null, status: 200 },
      },
      {
        label: 'non-record string data on 200',
        envelope: { data: '<html>503</html>', error: null, status: 200 },
      },
      {
        label: 'non-record number data on 200',
        envelope: { data: 123, error: null, status: 200 },
      },
      {
        label: 'non-record array data on 200',
        envelope: { data: [], error: null, status: 200 },
      },
      {
        label: 'non-record undefined data on 200',
        envelope: { data: undefined, error: null, status: 200 },
      },
      {
        label: 'PGRST205 with status 0',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'missing' },
          status: 0,
        },
      },
      {
        label: 'PGRST205 with status "503"',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'missing' },
          status: '503',
        },
      },
      {
        label: 'throwing data getter',
        envelope: makeThrowingGetterEnvelope('data'),
      },
      {
        label: 'throwing status getter',
        envelope: makeThrowingGetterEnvelope('status'),
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of masterPoisonCases) {
        const client = makeChainClient((table) => {
          if (table === 'master_products') return tc.envelope;
          return { data: [], error: null, status: 200, count: 0 };
        });
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductReviewHighlights(
              MASTER_ID,
              null,
              client
            ),
          rateApi.RateDataUnavailableError,
          `master_products ${tc.label} must throw RateDataUnavailableError`
        );
      }

      // Genuine maybeSingle null data on status 200 succeeds cleanly
      const validNullMasterClient = makeChainClient((table) => {
        if (table === 'master_products') {
          return { data: null, error: null, status: 200 };
        }
        return { data: [], error: null, status: 200, count: 0 };
      });
      const okEmpty = await mcpInsights.queryMasterProductReviewHighlights(
        MASTER_ID,
        null,
        validNullMasterClient
      );
      assert.deepEqual(okEmpty.highlights, []);

      // Reviews query poison envelopes throw RateDataUnavailableError
      for (const tc of CORE_CACHE_POISON_CASES) {
        const client = makeChainClient((table) => {
          if (table === 'master_products') {
            return { data: { item_id: ITEM_ID }, error: null, status: 200 };
          }
          return tc.envelope;
        });
        await assert.rejects(
          () =>
            mcpInsights.queryMasterProductReviewHighlights(
              MASTER_ID,
              null,
              client
            ),
          rateApi.RateDataUnavailableError,
          `reviews ${tc.label} must throw RateDataUnavailableError`
        );
      }
    });
  });

  it('never poisons withRateDataCache in getCachedMasterProductPriceHistoryWindow and getCachedMasterProductReviewHighlights', async () => {
    const startIso = '2026-11-26T00:00:00.000Z';
    const endIso = '2026-12-26T00:00:00.000Z';

    await withQuietConsole(async () => {
      for (let i = 0; i < CORE_CACHE_POISON_CASES.length; i += 1) {
        const tc = CORE_CACHE_POISON_CASES[i]!;
        const uniqueMasterId = `44444444-4444-4444-8444-4444444450${String(i).padStart(2, '0')}`;
        await withStubIncrementalCache(async (trace) => {
          let healthy = false;
          rateApi.setRateClientForTests(
            makeChainClient((table) => {
              if (!healthy) return tc.envelope;
              if (table === 'master_products') {
                return { data: { item_id: ITEM_ID }, error: null, status: 200 };
              }
              if (table === 'price_history') {
                return {
                  data: [
                    {
                      id: 'ph-ok',
                      product_id: OFFER_ID,
                      price: 15_000_000,
                      price_original: 18_000_000,
                      recorded_at: '2026-12-20T00:00:00.000Z',
                      source: 'crawl',
                    },
                  ],
                  error: null,
                  status: 200,
                  count: 1,
                };
              }
              return { data: [], error: null, status: 200, count: 0 };
            })
          );

          await assert.rejects(
            () =>
              mcpInsights.getCachedMasterProductPriceHistoryWindow(
                uniqueMasterId,
                [SAMPLE_OFFER],
                startIso,
                endIso
              ),
            rateApi.RateDataUnavailableError,
            `cached price history ${tc.label} must reject`
          );
          await assert.rejects(
            () =>
              mcpInsights.getCachedMasterProductReviewHighlights(
                uniqueMasterId,
                null
              ),
            rateApi.RateDataUnavailableError,
            `cached review highlights ${tc.label} must reject`
          );
          assert.equal(
            trace.sets.length,
            0,
            `withRateDataCache must not store entries on ${tc.label}`
          );

          healthy = true;
          const okPrice =
            await mcpInsights.getCachedMasterProductPriceHistoryWindow(
              uniqueMasterId,
              [SAMPLE_OFFER],
              startIso,
              endIso
            );
          assert.ok(okPrice.points.length > 0);
          const okHighlights =
            await mcpInsights.getCachedMasterProductReviewHighlights(
              uniqueMasterId,
              null
            );
          assert.deepEqual(okHighlights.highlights, []);
          assert.equal(trace.sets.length, 2);
        });
      }
    });
  });
});

describe('Wave 123: product-origin-profile strict PostgREST envelopes (DOS/Rate#5038)', () => {
  it('isOriginSchemaMissingError rejects status 0, string "503", invalid statuses while keeping genuine PGRST205/42P01', () => {
    assert.equal(
      originProfile.isOriginSchemaMissingError({ code: 'PGRST205' }),
      true
    );
    assert.equal(
      originProfile.isOriginSchemaMissingError({ code: '42P01' }, 404),
      true
    );
    assert.equal(
      originProfile.isOriginSchemaMissingError({ code: 'PGRST205' }, '404'),
      true
    );

    for (const badStatus of [
      0,
      '0',
      '503',
      503,
      Number.NaN,
      99,
      600,
      999,
      '999',
      'bad',
      '',
      null,
    ]) {
      assert.equal(
        originProfile.isOriginSchemaMissingError(
          { code: 'PGRST205' },
          badStatus
        ),
        false,
        `responseStatus=${String(badStatus)} must return false`
      );
      assert.equal(
        originProfile.isOriginSchemaMissingError({
          code: '42P01',
          status: badStatus,
        }),
        false,
        `error.status=${String(badStatus)} must return false`
      );
    }
  });

  it('never writes unverified or degraded origin profiles into withRateDataCache across all 4 tables', async () => {
    const tables = [
      'product_identifiers',
      'product_certifications',
      'product_origin_profiles',
      'product_attestations',
    ] as const;

    const cases: readonly EnvelopeCase[] = [
      ...CORE_CACHE_POISON_CASES,
      {
        label: 'PGRST205 with status 0',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 0,
        },
      },
      {
        label: 'PGRST205 with string "503"',
        envelope: {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: '503',
        },
      },
      { label: 'empty {}', envelope: {} },
      {
        label: 'error-less 204',
        envelope: { data: [], error: null, status: 204 },
      },
      {
        label: 'boolean false error',
        envelope: { data: [], error: false, status: 200 },
      },
    ];

    await withQuietConsole(async () => {
      for (const failTable of tables) {
        for (let i = 0; i < cases.length; i += 1) {
          const tc = cases[i]!;
          originProfile.resetOriginSchemaCacheForTests();
          const uniqueMasterId = `99999999-9999-4999-8999-${String(
            tables.indexOf(failTable) * 100 + i
          ).padStart(12, '0')}`;

          await withStubIncrementalCache(async (trace) => {
            let healthy = false;
            rateApi.setRateClientForTests(
              makeChainClient((table) => {
                if (!healthy && table === failTable) {
                  return tc.envelope;
                }
                if (table === 'product_identifiers') {
                  return {
                    data: [
                      {
                        ...SAMPLE_IDENTIFIER_ROW,
                        master_product_id: uniqueMasterId,
                      },
                    ],
                    error: null,
                    status: 200,
                  };
                }
                if (table === 'product_origin_profiles') {
                  return {
                    data: [
                      {
                        ...SAMPLE_ORIGIN_PROFILE_ROW,
                        master_product_id: uniqueMasterId,
                      },
                    ],
                    error: null,
                    status: 200,
                  };
                }
                return { data: [], error: null, status: 200 };
              })
            );

            const degradedRes =
              await originProfile.getProductOriginProfileResult({
                masterProductId: uniqueMasterId,
              });
            assert.equal(
              degradedRes.degraded,
              true,
              `${failTable} ${tc.label} must mark degraded: true`
            );
            assert.equal(
              trace.sets.length,
              0,
              `${failTable} ${tc.label} must NEVER write into withRateDataCache`
            );

            // Recovery succeeds immediately (no poisoned cache and no false 60s
            // missing-schema TTL) and stores the verified profile.
            healthy = true;
            const recoveredProfile =
              await originProfile.getProductOriginProfile({
                masterProductId: uniqueMasterId,
              });
            assert.equal(recoveredProfile.schemaReady, true);
            assert.equal(recoveredProfile.identifiers.length, 1);
            assert.equal(recoveredProfile.originProfile?.countryOfOrigin, 'VN');
            assert.equal(trace.sets.length, 1);
          });
        }
      }
    });
  });

  it('lookupMasterProductByGtin rejects poison envelopes with RateDataUnavailableError and marks optional-table failures non-cacheable', async () => {
    await withQuietConsole(async () => {
      for (const tc of buildPoisonListEnvelopes()) {
        originProfile.resetOriginSchemaCacheForTests();

        // 1. product_identifiers fails -> RateDataUnavailableError
        const idFailClient = makeChainClient(() => tc.envelope);
        await assert.rejects(
          () =>
            originProfile.lookupMasterProductByGtin(VALID_GTIN, {
              client: idFailClient,
            }),
          rateApi.RateDataUnavailableError,
          `lookupMasterProductByGtin product_identifiers ${tc.label} must throw RateDataUnavailableError`
        );

        // 2. master_products fails -> RateDataUnavailableError
        originProfile.resetOriginSchemaCacheForTests();
        const mpFailClient = makeChainClient((table) => {
          if (table === 'product_identifiers') {
            return {
              data: [SAMPLE_IDENTIFIER_ROW],
              error: null,
              status: 200,
            };
          }
          return tc.envelope;
        });
        await assert.rejects(
          () =>
            originProfile.lookupMasterProductByGtin(VALID_GTIN, {
              client: mpFailClient,
            }),
          rateApi.RateDataUnavailableError,
          `lookupMasterProductByGtin master_products ${tc.label} must throw RateDataUnavailableError`
        );
      }

      // Optional tables (certs, sibling identifiers, origin profile, attestations)
      // returning status 0 / "503" / invalid / error-less 429/403 must call onCacheability(false)
      for (const optTable of [
        'product_certifications',
        'product_origin_profiles',
        'product_attestations',
        'sibling_identifiers',
      ] as const) {
        for (const tc of CORE_CACHE_POISON_CASES) {
          originProfile.resetOriginSchemaCacheForTests();
          let idCalls = 0;
          let cacheableFlag: boolean | null = null;
          const client = makeChainClient((table) => {
            if (table === 'product_identifiers') {
              idCalls += 1;
              if (optTable === 'sibling_identifiers' && idCalls > 1) {
                return tc.envelope;
              }
              return {
                data: [SAMPLE_IDENTIFIER_ROW],
                error: null,
                status: 200,
              };
            }
            if (table === 'master_products') {
              return {
                data: [SAMPLE_MASTER_PRODUCT_ROW],
                error: null,
                status: 200,
              };
            }
            if (table === optTable) {
              return tc.envelope;
            }
            return { data: [], error: null, status: 200 };
          });

          const res = await originProfile.lookupMasterProductByGtin(
            VALID_GTIN,
            {
              client,
              onCacheability: (c) => {
                cacheableFlag = c;
              },
            }
          );
          assert.equal(res?.matched, true);
          assert.equal(
            cacheableFlag,
            false,
            `optional ${optTable} ${tc.label} must mark onCacheability(false)`
          );
        }
      }
    });
  });
});
