import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type {
  MasterProduct,
  RateItem,
  RateItemVariant,
  RateSchemaClient,
} from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import type { DealRadarSupabaseClient } from '../deals';
import type { ItemApiDeps } from '../item-api';
import type {
  RewardsQueryBuilder,
  RewardsQueryResult,
  RewardsSchemaReader,
} from '../rewards-hub';

Object.assign(globalThis, { AsyncLocalStorage });

type RateApiModule = typeof import('@/lib/rate-api');
type IsrGuardsModule = typeof import('@/lib/isr-guards');
type DealsModule = typeof import('../deals');
type ServerRateIndexModule = typeof import('../index');
type CompareSelectionModule = typeof import('../compare-selection');
type BusinessClaimModule = typeof import('../business-claim');
type PlacePhotosModule = typeof import('../place-photos');
type ItemApiModule = typeof import('../item-api');
type RewardsHubModule = typeof import('../rewards-hub');

let rateApi!: RateApiModule;
let isrGuards!: IsrGuardsModule;
let deals!: DealsModule;
let serverRate!: ServerRateIndexModule;
let compareSelection!: CompareSelectionModule;
let businessClaim!: BusinessClaimModule;
let placePhotos!: PlacePhotosModule;
let itemApi!: ItemApiModule;
let rewardsHub!: RewardsHubModule;

before(async () => {
  rateApi = await import('@/lib/rate-api');
  isrGuards = await import('@/lib/isr-guards');
  deals = await import('../deals');
  serverRate = await import('../index');
  compareSelection = await import('../compare-selection');
  businessClaim = await import('../business-claim');
  placePhotos = await import('../place-photos');
  itemApi = await import('../item-api');
  rewardsHub = await import('../rewards-hub');
});

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
  placePhotos.resetPlacePhotosTestOverrides();
});

const MASTER_ID = '11111111-1111-4111-8111-111111115064';
const ITEM_ID = '22222222-2222-4222-8222-222222225064';
const VARIANT_ID = '33333333-3333-4333-8333-333333335064';
const CATEGORY_ID = '44444444-4444-4444-8444-444444445064';
const MERCHANT_ID = '55555555-5555-4555-8555-555555555064';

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
  if (isrGuards.isSupabaseEnvConfigured()) {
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

function makeThrowingProp(
  key: 'status' | 'error' | 'data' | 'code' | 'message' | 'name',
  base: Record<string, unknown> = { data: [], error: null, status: 200 }
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${key}`);
    },
  });
  return obj;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          revoke();
          return undefined;
        }
        return undefined;
      },
    }
  );
  return proxy;
}

function makeDealMaster(): MasterProduct {
  return {
    id: MASTER_ID,
    slug: 'wave125-phone-128gb',
    name: 'Wave125 Phone 128GB',
    brand: 'Acme',
    category_id: CATEGORY_ID,
    status: 'published',
    min_price: 10_000_000,
    max_price: 13_000_000,
    merchant_count: 2,
    entity_type: 'product',
    metadata: { category_slug: 'smartphones' },
  } as unknown as MasterProduct;
}

function makeItem(): RateItem {
  return {
    id: ITEM_ID,
    item_key: 'acme:wave125-phone',
    slug: 'wave125-phone',
    name: 'Wave125 Phone',
    brand: 'Acme',
    model: 'Wave125',
    category_id: CATEGORY_ID,
    default_variant_id: VARIANT_ID,
    min_price: 10_000_000,
    max_price: 13_000_000,
    price_variant_count: 1,
    merchant_count: 2,
    listing_count: 2,
    unknown_variant_listing_count: 0,
    updated_at: '2026-12-26T00:00:00Z',
  };
}

function makeVariant(): RateItemVariant {
  return {
    id: VARIANT_ID,
    item_id: ITEM_ID,
    slug: 'wave125-phone-128gb',
    name: 'Wave125 Phone 128GB',
    variant_key: '128gb',
    variant_name: '128GB',
    sort_order: 1,
    storage_gb: 128,
    min_price: 10_000_000,
    max_price: 13_000_000,
    merchant_count: 2,
  };
}

interface QueryMeta {
  table: string;
  selectCols: string;
  eqs: Map<string, unknown>;
  isNulls: string[];
  regexes: Map<string, string>;
  rangeFrom?: number;
}

function makeUniversalClient(
  onTable: (meta: QueryMeta) => unknown,
  onRpc?: (fn: string, params?: Record<string, unknown>) => unknown
): RateSchemaClient {
  const buildChain = (table: string) => {
    const meta: QueryMeta = {
      table,
      selectCols: '',
      eqs: new Map(),
      isNulls: [],
      regexes: new Map(),
    };
    const chain: Record<string, unknown> = {
      select(cols: string) {
        meta.selectCols = cols;
        return chain;
      },
      eq(col: string, val: unknown) {
        meta.eqs.set(col, val);
        return chain;
      },
      neq() {
        return chain;
      },
      gt() {
        return chain;
      },
      gte() {
        return chain;
      },
      in() {
        return chain;
      },
      is(col: string) {
        meta.isNulls.push(col);
        return chain;
      },
      not() {
        return chain;
      },
      regexMatch(col: string, pattern: string) {
        meta.regexes.set(col, pattern);
        return chain;
      },
      order() {
        return chain;
      },
      range(from: number) {
        meta.rangeFrom = from;
        return chain;
      },
      limit() {
        return chain;
      },
      maybeSingle() {
        return Promise.resolve(onTable(meta));
      },
      single() {
        return Promise.resolve(onTable(meta));
      },
      then(
        onFulfilled: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) {
        return Promise.resolve()
          .then(() => onFulfilled(onTable(meta)))
          .catch(onRejected);
      },
    };
    return chain;
  };

  return {
    from(table: string) {
      return buildChain(table);
    },
    rpc(fn: string, params?: Record<string, unknown>) {
      return Promise.resolve(
        onRpc ? onRpc(fn, params) : { data: [], error: null, status: 200 }
      );
    },
  } as unknown as RateSchemaClient;
}

function buildPoisoningEnvelopes(): Array<[string, () => unknown]> {
  return [
    [
      'numeric 204 with empty array',
      () => ({ data: [], error: null, status: 204 }),
    ],
    [
      'string "204" with empty array',
      () => ({ data: [], error: null, status: '204' }),
    ],
    [
      'numeric 204 with null data',
      () => ({ data: null, error: null, status: 204 }),
    ],
    ['error-less status 0', () => ({ data: [], error: null, status: 0 })],
    ['status 0 with null data', () => ({ data: null, error: null, status: 0 })],
    ['error-less HTTP 400', () => ({ data: [], error: null, status: 400 })],
    ['error-less HTTP 403', () => ({ data: [], error: null, status: 403 })],
    ['error-less HTTP 404', () => ({ data: [], error: null, status: 404 })],
    ['error-less HTTP 429', () => ({ data: [], error: null, status: 429 })],
    ['error-less HTTP 503', () => ({ data: [], error: null, status: 503 })],
    [
      'string "503" error-less',
      () => ({ data: [], error: null, status: '503' }),
    ],
    ['invalid status 999', () => ({ data: [], error: null, status: 999 })],
    [
      'invalid status NaN',
      () => ({ data: [], error: null, status: Number.NaN }),
    ],
    ['invalid status "bad"', () => ({ data: [], error: null, status: 'bad' })],
    ['invalid status null', () => ({ data: [], error: null, status: null })],
    ['invalid status 200.5', () => ({ data: [], error: null, status: 200.5 })],
    ['empty envelope {}', () => ({})],
    ['missing data property', () => ({ error: null, status: 200 })],
    ['throwing status getter', () => makeThrowingProp('status')],
    ['throwing error getter', () => makeThrowingProp('error')],
    ['throwing data getter', () => makeThrowingProp('data')],
    ['revoked Proxy envelope', () => makeRevokedProxy()],
  ];
}

describe('Wave 125: HTTP 204, status 0, and malformed envelope parity across 6 core rate readers (DOS/Rate#5064)', () => {
  describe('1. deals.ts', () => {
    it('rejects 204, error-less 0, error-less 4xx, invalid statuses, and throwing getters with RateDataUnavailableError', async () => {
      for (const [label, buildEnvelope] of buildPoisoningEnvelopes()) {
        const client = makeUniversalClient(
          () => buildEnvelope(),
          () => buildEnvelope()
        ) as unknown as DealRadarSupabaseClient;
        await assert.rejects(
          () =>
            deals.getCrossPlatformDealRadar(
              { limit: 10 },
              {
                client,
                getCategorySlugById: async () =>
                  new Map([[CATEGORY_ID, 'smartphones']]),
              }
            ),
          rateApi.RateDataUnavailableError,
          `deals.ts must reject ${label}`
        );
      }
    });

    it('never misclassifies 204/0/invalid-status paired with PGRST202/PGRST205/PGRST103 as missing schema or clean pagination end', async () => {
      const maskedFailureEnvelopes: Array<[string, unknown]> = [
        [
          '204 + PGRST202',
          {
            data: null,
            error: { code: 'PGRST202', message: 'gw' },
            status: 204,
          },
        ],
        [
          'string "204" + PGRST202',
          {
            data: null,
            error: { code: 'PGRST202', message: 'gw' },
            status: '204',
          },
        ],
        [
          'status 0 + PGRST202',
          {
            data: null,
            error: { code: 'PGRST202', message: 'net' },
            status: 0,
          },
        ],
        [
          'error.status 204 + PGRST202',
          {
            data: null,
            error: { code: 'PGRST202', status: 204, message: 'gw' },
          },
        ],
        [
          'error.status 0 + PGRST202',
          {
            data: null,
            error: { code: 'PGRST202', status: 0, message: 'net' },
          },
        ],
      ];

      for (const [label, masked] of maskedFailureEnvelopes) {
        let fallbackQueried = false;
        const client = makeUniversalClient(
          (meta) => {
            if (meta.table === 'master_products') fallbackQueried = true;
            return { data: [], error: null, status: 200 };
          },
          () => masked
        ) as unknown as DealRadarSupabaseClient;

        await assert.rejects(
          () =>
            deals.getCrossPlatformDealRadar(
              { limit: 10 },
              {
                client,
                getCategorySlugById: async () =>
                  new Map([[CATEGORY_ID, 'smartphones']]),
              }
            ),
          rateApi.RateDataUnavailableError,
          `deals.ts search_master_products must not fall back on ${label}`
        );
        assert.equal(fallbackQueried, false);
      }

      // Item links returning 204, status 0, or 204 + PGRST205 must set itemLinksDegraded: true
      for (const badLinkEnvelope of [
        { data: [], error: null, status: 204 },
        { data: [], error: null, status: '204' },
        { data: [], error: null, status: 0 },
        {
          data: null,
          error: { code: 'PGRST205', message: 'gateway' },
          status: 204,
        },
        {
          data: null,
          error: { code: 'PGRST205', status: 204, message: 'gateway' },
        },
        {
          data: null,
          error: { code: 'PGRST205', message: 'network' },
          status: 0,
        },
      ]) {
        const client = makeUniversalClient(
          (meta) => {
            if (meta.table === 'master_products') return badLinkEnvelope;
            return { data: [], error: null, status: 200 };
          },
          (fn) =>
            fn === 'search_master_products'
              ? { data: [makeDealMaster()], error: null, status: 200 }
              : { data: [], error: null, status: 200 }
        ) as unknown as DealRadarSupabaseClient;

        const res = await deals.getCrossPlatformDealRadarWithStatus(
          { limit: 10 },
          {
            client,
            getCategorySlugById: async () =>
              new Map([[CATEGORY_ID, 'smartphones']]),
          }
        );
        assert.equal(res.itemLinksDegraded, true);
        assert.equal(res.degraded, true);
      }
    });

    it('never poisons withRateDataCache on HTTP 204 or status 0 and preserves healthy 200/206 responses', async () => {
      await withSupabaseEnvConfigured(async () => {
        await withStubIncrementalCache(async (trace) => {
          for (const outageStatus of [204, 0] as const) {
            rateApi.setRateClientForTests(
              makeUniversalClient(
                () => ({ data: [], error: null, status: outageStatus }),
                () => ({ data: [], error: null, status: outageStatus })
              )
            );
            await assert.rejects(
              () => deals.getCrossPlatformDealRadarWithStatus({ limit: 11 }),
              rateApi.RateDataUnavailableError
            );
            assert.equal(
              trace.sets.length,
              0,
              `deals Data Cache must not be populated on status ${outageStatus}`
            );
          }

          // Healthy 206 response still works cleanly
          const healthyClient = makeUniversalClient(
            () => ({ data: [], error: null, status: 206 }),
            () => ({ data: [], error: null, status: 206 })
          ) as unknown as DealRadarSupabaseClient;
          const okRes = await deals.getCrossPlatformDealRadarWithStatus(
            { limit: 10 },
            {
              client: healthyClient,
              getCategorySlugById: async () =>
                new Map([[CATEGORY_ID, 'smartphones']]),
            }
          );
          assert.equal(okRes.degraded, false);
          assert.equal(okRes.radar.totalClustersAnalyzed, 0);
        });
      });
    });
  });

  describe('2. index.ts', () => {
    it('validateRatePostgrestListEnvelope rejects 204, 0, error-less 4xx, invalid statuses, throwing getters, and 204/0/5xx error.status', () => {
      for (const [label, buildEnvelope] of buildPoisoningEnvelopes()) {
        const res =
          serverRate.validateRatePostgrestListEnvelope(buildEnvelope());
        assert.equal(
          res.ok,
          false,
          `validateRatePostgrestListEnvelope must reject ${label}`
        );
        assert.equal(
          res.isServerStatusFailure,
          true,
          `validateRatePostgrestListEnvelope must mark isServerStatusFailure=true for ${label}`
        );
      }

      // 204 or 0 paired with PGRST205 must keep isServerStatusFailure: true
      for (const masked of [
        {
          data: null,
          error: { code: 'PGRST205', message: 'gw' },
          status: 204,
        },
        {
          data: null,
          error: { code: 'PGRST205', message: 'gw' },
          status: '204',
        },
        {
          data: null,
          error: { code: 'PGRST205', message: 'net' },
          status: 0,
        },
        {
          data: null,
          error: { code: 'PGRST205', status: 204, message: 'gw' },
          status: 404,
        },
        {
          data: null,
          error: { code: 'PGRST205', status: 0, message: 'net' },
          status: 404,
        },
        {
          data: null,
          error: { code: 'PGRST205', status: '503', message: 'gw' },
        },
        {
          data: null,
          error: { code: 'PGRST205', status: 999, message: 'gw' },
        },
        {
          data: null,
          error: makeThrowingProp('status', { code: 'PGRST205' }),
        },
      ]) {
        const res = serverRate.validateRatePostgrestListEnvelope(masked);
        assert.equal(res.ok, false);
        assert.equal(res.isServerStatusFailure, true);
      }

      // Error-less status 0 preserves status: 0
      const zeroRes = serverRate.validateRatePostgrestListEnvelope({
        data: [],
        error: null,
        status: 0,
      });
      assert.equal(zeroRes.ok, false);
      assert.equal(zeroRes.status, 0);
      assert.equal(zeroRes.isServerStatusFailure, true);

      // Healthy 200 / 206 / string "200" and genuine 404 PGRST205 stay intact
      assert.equal(
        serverRate.validateRatePostgrestListEnvelope({
          data: [],
          error: null,
          status: 200,
        }).ok,
        true
      );
      assert.equal(
        serverRate.validateRatePostgrestListEnvelope({
          data: [],
          error: null,
          status: 206,
        }).ok,
        true
      );
      assert.equal(
        serverRate.validateRatePostgrestListEnvelope({
          data: [],
          error: null,
          status: '200',
        }).ok,
        true
      );
      const missingTable = serverRate.validateRatePostgrestListEnvelope({
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 404,
      });
      assert.equal(missingTable.ok, false);
      assert.equal(missingTable.isServerStatusFailure, false);
    });

    it('prevents 204 and status 0 from poisoning Data Cache in getCachedHomeExpertMasterProducts and getCachedPopulatedCategorySlugsStrict', async () => {
      await withSupabaseEnvConfigured(async () => {
        await withStubIncrementalCache(async (trace) => {
          for (const bad of [
            { data: [], error: null, status: 204 },
            { data: [], error: null, status: '204' },
            { data: [], error: null, status: 0 },
            {
              data: null,
              error: { code: 'PGRST205', message: 'gateway' },
              status: 204,
            },
            { data: [], error: null, status: 403 },
            { data: [], error: null, status: 429 },
            { data: [], error: null, status: 999 },
            makeThrowingProp('status'),
          ]) {
            rateApi.setRateClientForTests(makeUniversalClient(() => bad));
            await assert.rejects(
              () => serverRate.getCachedHomeExpertMasterProducts(17),
              rateApi.RateDataUnavailableError
            );
            await assert.rejects(
              () => serverRate.getCachedPopulatedCategorySlugsStrict(),
              rateApi.RateDataUnavailableError
            );
            assert.equal(
              trace.sets.length,
              0,
              'index.ts Data Cache must never cache empty arrays on outage'
            );
          }

          // Genuine 404 PGRST205 still fails open in getCachedPopulatedCategorySlugsStrict
          rateApi.setRateClientForTests(
            makeUniversalClient(() => ({
              data: null,
              error: { code: 'PGRST205', message: 'Could not find the table' },
              status: 404,
            }))
          );
          const missingSlugs =
            await serverRate.getCachedPopulatedCategorySlugsStrict();
          assert.deepEqual(missingSlugs, []);
        });
      });
    });
  });

  describe('3. compare-selection.ts', () => {
    it('rejects 204, status 0, error-less 4xx, invalid statuses, and throwing getters without poisoning rate-compare-bare-alias Data Cache', async () => {
      await withSupabaseEnvConfigured(async () => {
        for (const [label, buildEnvelope] of buildPoisoningEnvelopes()) {
          // Alias query failure
          rateApi.setRateClientForTests(
            makeUniversalClient(() => buildEnvelope())
          );
          await assert.rejects(
            () => compareSelection.readUniqueCompareMaster('wave125-alias'),
            rateApi.RateDataUnavailableError,
            `compare-selection alias query must reject ${label}`
          );

          // Sibling query failure after valid alias hit
          let callIdx = 0;
          rateApi.setRateClientForTests(
            makeUniversalClient(() => {
              callIdx += 1;
              if (callIdx === 1) {
                return {
                  data: [
                    {
                      slug: 'wave125-alias-128gb',
                      model_key: 'acme:wave125:128gb',
                    },
                  ],
                  error: null,
                  count: 1,
                  status: 200,
                };
              }
              return buildEnvelope();
            })
          );
          await assert.rejects(
            () => compareSelection.readUniqueCompareMaster('wave125-alias'),
            rateApi.RateDataUnavailableError,
            `compare-selection sibling query must reject ${label}`
          );
        }

        // Verify 204 never writes null into withRateDataCache and recovers on 200
        await withStubIncrementalCache(async (trace) => {
          rateApi.setRateClientForTests(
            makeUniversalClient((meta) => {
              if (meta.table === 'categories') {
                return { data: [], error: null, status: 200 };
              }
              if (meta.regexes.has('slug')) {
                return { data: [], error: null, count: 0, status: 204 };
              }
              return { data: [], error: null, status: 200 };
            })
          );

          await withQuietConsole(async () => {
            await compareSelection.getRequestedComparison(
              ['wave125-recover'],
              {}
            );
          });
          assert.equal(
            trace.sets.some((entry) =>
              entry.cacheKey.includes('rate-compare-bare-alias')
            ),
            false,
            'rate-compare-bare-alias cache must not store null on HTTP 204'
          );

          // Subsequent healthy 200/206 recovers cleanly
          let healthyCalls = 0;
          rateApi.setRateClientForTests(
            makeUniversalClient(() => {
              healthyCalls += 1;
              if (healthyCalls === 1) {
                return {
                  data: [
                    {
                      slug: 'wave125-recover-128gb',
                      model_key: 'acme:recover:128gb',
                    },
                  ],
                  error: null,
                  count: 1,
                  status: 206,
                };
              }
              return { data: [], error: null, status: 200 };
            })
          );
          const recovered =
            await compareSelection.readUniqueCompareMaster('wave125-recover');
          assert.equal(recovered, 'wave125-recover-128gb');
        });
      });
    });
  });

  describe('4. business-claim.ts', () => {
    it('throws RateDataUnavailableError on 204, 0, error-less 4xx, invalid statuses, and throwing getters without caching null', async () => {
      const claimId = '71487148-7148-4148-8148-714871487148';
      const validAdmin = makeUniversalClient(() => ({
        data: [
          {
            id: claimId,
            status: 'verified',
            verified_at: '2026-12-25T00:00:00Z',
            updated_at: '2026-12-26T00:00:00Z',
          },
        ],
        error: null,
        status: 200,
      }));
      for (const [label, buildEnvelope] of buildPoisoningEnvelopes()) {
        const client = makeUniversalClient(() => buildEnvelope());
        await assert.rejects(
          () =>
            businessClaim.readMerchantBusinessClaimUncached(MERCHANT_ID, {
              adminClient: validAdmin,
              client,
            }),
          rateApi.RateDataUnavailableError,
          `business-claim must reject ${label}`
        );
      }

      // Data Cache integration: getMerchantBusinessClaimStatus fails open (returns null)
      // WITHOUT populating withRateDataCache on 204 or 0, then recovers on 200.
      await withSupabaseEnvConfigured(async () => {
        await withStubIncrementalCache(async (trace) => {
          placePhotos.setPlacePhotosTestOverrides({
            adminClient: {
              schema(name: string) {
                assert.equal(name, 'rate');
                return validAdmin;
              },
            } as unknown as import('../place-photos').PlacePhotosAdminClient,
          });
          await withQuietConsole(async () => {
            for (const outage of [
              { data: [], error: null, status: 204 },
              { data: [], error: null, status: '204' },
              { data: [], error: null, status: 0 },
              { data: [], error: null, status: 429 },
              { data: [], error: null, status: 999 },
              makeThrowingProp('status'),
            ]) {
              rateApi.setRateClientForTests(makeUniversalClient(() => outage));
              const status =
                await businessClaim.getMerchantBusinessClaimStatus(MERCHANT_ID);
              assert.equal(status, null);
              assert.equal(
                trace.sets.length,
                0,
                'business-claim Data Cache must not cache null on outage'
              );
            }
          });

          rateApi.setRateClientForTests(
            makeUniversalClient(() => ({
              data: [
                {
                  claim_id: claimId,
                  status: 'active',
                  tier: 'pro',
                  verified_badge: true,
                  updated_at: '2026-12-26T00:00:00Z',
                },
              ],
              error: null,
              status: 206,
            }))
          );
          const recovered =
            await businessClaim.getMerchantBusinessClaimStatus(MERCHANT_ID);
          assert.deepEqual(recovered, {
            claimed: true,
            tier: 'pro',
            updatedAt: '2026-12-26T00:00:00Z',
          });
          assert.equal(trace.sets.length, 1);
        });
      });
    });
  });

  describe('5. item-api.ts', () => {
    it('rejects 204, 0, error-less 4xx, invalid statuses, empty/missing-data envelopes, and throwing getters in both resolveListingItemContext and listApiItems', async () => {
      await withQuietConsole(async () => {
        for (const [label, buildEnvelope] of buildPoisoningEnvelopes()) {
          const client = makeUniversalClient(() =>
            buildEnvelope()
          ) as unknown as NonNullable<ItemApiDeps['client']>;

          await assert.rejects(
            () =>
              itemApi.resolveListingItemContext(['p-1'], 'shopee', {
                client,
                getItemById: async () => makeItem(),
                getItemVariants: async () => [makeVariant()],
              }),
            rateApi.RateDataUnavailableError,
            `resolveListingItemContext must reject ${label}`
          );

          await assert.rejects(
            () =>
              itemApi.listApiItems(
                'smartphones',
                { limit: 10, offset: 0 },
                {
                  client,
                  listItems: async () => [],
                  getItemVariantsBatch: async () => new Map(),
                }
              ),
            rateApi.RateDataUnavailableError,
            `listApiItems must reject ${label}`
          );
        }
      });
    });

    it('never misclassifies 204/0/5xx/invalid-status paired with missing-schema codes as missing schema while keeping genuine < 500 PGRST205/42P01 intact', async () => {
      const maskedSchemaErrors: Array<[string, unknown]> = [
        [
          'envelope 204 + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', message: 'table missing' },
            status: 204,
          },
        ],
        [
          'envelope "204" + 42P01',
          {
            data: null,
            error: { code: '42P01', message: 'relation missing' },
            status: '204',
          },
        ],
        [
          'envelope 0 + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', message: 'network' },
            status: 0,
          },
        ],
        [
          'envelope "503" + 42703',
          {
            data: null,
            error: { code: '42703', message: 'outage' },
            status: '503',
          },
        ],
        [
          'envelope 999 + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', message: 'bad status' },
            status: 999,
          },
        ],
        [
          'envelope NaN + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', message: 'nan status' },
            status: Number.NaN,
          },
        ],
        [
          'envelope "bad" + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', message: 'bad status' },
            status: 'bad',
          },
        ],
        [
          'error.status 204 + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', status: 204, message: 'gw' },
          },
        ],
        [
          'error.status 0 + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', status: 0, message: 'net' },
          },
        ],
        [
          'error.status "503" + 42P01',
          {
            data: null,
            error: { code: '42P01', status: '503', message: 'gw' },
          },
        ],
        [
          'error.status 999 + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', status: 999, message: 'gw' },
          },
        ],
        [
          'error.status NaN + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', status: Number.NaN, message: 'gw' },
          },
        ],
        [
          'error.status "bad" + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', status: 'bad', message: 'gw' },
          },
        ],
        [
          'throwing error.status getter + PGRST205',
          {
            data: null,
            error: makeThrowingProp('status', {
              code: 'PGRST205',
              message: 'boom',
            }),
          },
        ],
      ];

      await withQuietConsole(async () => {
        for (const [label, envelope] of maskedSchemaErrors) {
          const client = makeUniversalClient(
            () => envelope
          ) as unknown as NonNullable<ItemApiDeps['client']>;
          await assert.rejects(
            () =>
              itemApi.resolveListingItemContext(['p-1'], 'shopee', {
                client,
              }),
            rateApi.RateDataUnavailableError,
            `resolveListingItemContext must not treat ${label} as missing schema`
          );
        }

        // Genuine < 500 missing-schema error returns null cleanly
        for (const genuine of [
          {
            data: null,
            error: { code: 'PGRST205', message: 'table missing' },
            status: 404,
          },
          {
            data: null,
            error: { code: '42P01', message: 'relation missing' },
            status: '400',
          },
        ]) {
          const client = makeUniversalClient(
            () => genuine
          ) as unknown as NonNullable<ItemApiDeps['client']>;
          const res = await itemApi.resolveListingItemContext(
            ['p-1'],
            'shopee',
            { client }
          );
          assert.equal(res, null);
        }

        // Healthy 200/206 responses still resolve cleanly
        const okClient = makeUniversalClient((meta) => {
          if (meta.table === 'categories') {
            return { data: { id: CATEGORY_ID }, error: null, status: '200' };
          }
          return {
            data: [
              {
                item_id: ITEM_ID,
                platform: 'shopee',
                platform_item_id: 'p-1',
              },
            ],
            error: null,
            status: 206,
          };
        }) as unknown as NonNullable<ItemApiDeps['client']>;

        const ctx = await itemApi.resolveListingItemContext(['p-1'], 'shopee', {
          client: okClient,
          getItemById: async () => makeItem(),
          getItemVariants: async () => [makeVariant()],
        });
        assert.ok(ctx && ctx !== 'no_variant');
        assert.equal(ctx.item.id, ITEM_ID);

        const listed = await itemApi.listApiItems(
          'smartphones',
          { limit: 10, offset: 0 },
          {
            client: okClient,
            listItems: async () => [makeItem()],
            getItemVariantsBatch: async () =>
              new Map([[ITEM_ID, [makeVariant()]]]),
          }
        );
        assert.equal(listed?.length, 1);
      });
    });
  });

  describe('6. rewards-hub.ts', () => {
    function makeRewardsReader(
      handler: (table: string) => unknown
    ): RewardsSchemaReader {
      return {
        from(table: string): RewardsQueryBuilder {
          const builder: RewardsQueryBuilder = {
            select: () => builder,
            eq: () => builder,
            order: () => builder,
            limit: () => Promise.resolve(handler(table) as RewardsQueryResult),
          };
          return builder;
        },
      };
    }

    it('isMissingRelationError rejects 204, 0, 5xx, invalid statuses, and throwing getters', () => {
      const forbiddenStatuses: unknown[] = [
        204,
        '204',
        0,
        500,
        502,
        503,
        '503',
        999,
        Number.NaN,
        'bad',
        null,
        200.5,
      ];
      for (const badStatus of forbiddenStatuses) {
        assert.equal(
          rewardsHub.isMissingRelationError(
            { code: 'PGRST205', message: 'Could not find the table' },
            badStatus
          ),
          false,
          `responseStatus=${String(badStatus)} must not classify as missing relation`
        );
        assert.equal(
          rewardsHub.isMissingRelationError({
            code: '42P01',
            status: badStatus,
            message: 'relation does not exist',
          }),
          false,
          `error.status=${String(badStatus)} must not classify as missing relation`
        );
      }

      // Throwing getters on error object must return false
      for (const key of ['name', 'status', 'code', 'message'] as const) {
        assert.equal(
          rewardsHub.isMissingRelationError(
            makeThrowingProp(key, {
              code: 'PGRST205',
              message: 'relation does not exist',
            })
          ),
          false
        );
      }

      // Genuine < 500 pre-rollout missing-schema errors remain true
      assert.equal(
        rewardsHub.isMissingRelationError({ code: 'PGRST205' }, 404),
        true
      );
      assert.equal(
        rewardsHub.isMissingRelationError({ code: '42P01' }, '400'),
        true
      );
      assert.equal(rewardsHub.isMissingRelationError({ status: 404 }), true);
    });

    it('getRewardsHubSummary marks degraded: true on 204, 0, error-less 4xx, invalid statuses, throwing getters, and 204/0/5xx+PGRST205 without setting liveSchema', async () => {
      await withQuietConsole(async () => {
        for (const [label, buildEnvelope] of buildPoisoningEnvelopes()) {
          const reader = makeRewardsReader(() => buildEnvelope());
          const summary = await rewardsHub.getRewardsHubSummary({
            publicClient: reader,
            rateClient: reader,
            userId: 'user-wave125',
          });
          assert.equal(
            summary.degraded,
            true,
            `rewards-hub must set degraded=true for ${label}`
          );
          assert.equal(
            summary.epochDegraded,
            true,
            `rewards-hub must set epochDegraded=true for ${label}`
          );
          assert.equal(
            summary.questsDegraded,
            true,
            `rewards-hub must set questsDegraded=true for ${label}`
          );
          assert.equal(
            summary.liveSchema,
            false,
            `rewards-hub must keep liveSchema=false for ${label}`
          );
        }

        // Masked missing-schema errors paired with 204 / 0 / 503 / invalid status / throwing error getters
        for (const masked of [
          {
            data: null,
            error: { code: 'PGRST205', message: 'table missing' },
            status: 204,
          },
          {
            data: null,
            error: { code: '42P01', message: 'relation missing' },
            status: 0,
          },
          {
            data: null,
            error: { code: 'PGRST205', message: 'table missing' },
            status: '503',
          },
          {
            data: null,
            error: { code: 'PGRST205', message: 'table missing' },
            status: 999,
          },
          {
            data: null,
            error: { code: 'PGRST205', status: 204, message: 'table missing' },
          },
          {
            data: null,
            error: makeThrowingProp('status', { code: 'PGRST205' }),
          },
          {
            data: null,
            error: makeThrowingProp('code', { message: 'boom' }),
          },
          {
            data: null,
            error: makeThrowingProp('message', { code: '57014' }),
          },
        ]) {
          const reader = makeRewardsReader(() => masked);
          const summary = await rewardsHub.getRewardsHubSummary({
            publicClient: reader,
            userId: null,
          });
          assert.equal(summary.degraded, true);
          assert.equal(summary.liveSchema, false);
        }

        // Authed table 204/0 outage degrades summary even when public tables return 200
        for (const authedTable of [
          'reviewer_profile_bindings',
          'reviewer_profiles',
          'reward_accounts',
          'profile_quests',
          'reward_ledger',
        ] as const) {
          const publicReader = makeRewardsReader(() => ({
            data: [],
            error: null,
            status: 200,
          }));
          const authedReader = makeRewardsReader((table) => {
            if (table === authedTable) {
              return { data: [], error: null, status: 204 };
            }
            if (table === 'reviewer_profile_bindings') {
              return {
                data: [{ profile_id: 'prof-wave125' }],
                error: null,
                status: 200,
              };
            }
            return { data: [], error: null, status: 206 };
          });
          const summary = await rewardsHub.getRewardsHubSummary({
            publicClient: publicReader,
            rateClient: authedReader,
            userId: 'user-wave125',
          });
          assert.equal(
            summary.degraded,
            true,
            `authed ${authedTable} HTTP 204 must set degraded=true`
          );
        }

        // Healthy 200/206 still sets liveSchema=true and degraded=false
        const healthyReader = makeRewardsReader(() => ({
          data: [],
          error: null,
          status: 206,
        }));
        const healthy = await rewardsHub.getRewardsHubSummary({
          publicClient: healthyReader,
          userId: null,
        });
        assert.equal(healthy.liveSchema, true);
        assert.equal(healthy.degraded, false);
      });
    });
  });
});
