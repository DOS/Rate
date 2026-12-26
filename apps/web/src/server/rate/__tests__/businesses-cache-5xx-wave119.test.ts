import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import type { BusinessesClient } from '@/server/rate/businesses';

Object.assign(globalThis, { AsyncLocalStorage });

let isRateDataUnavailableError: typeof import('@/lib/isr-guards').isRateDataUnavailableError;
let NextRequest: typeof import('next/server').NextRequest;
let getPublicBusinessesRoute: typeof import('@/app/api/v1/rate/businesses/route').GET;
let getPublicBusinessDetailRoute: typeof import('@/app/api/v1/rate/businesses/[slug]/route').GET;
let fetchEnrichedItemMetaMap: typeof import('@/server/rate/businesses').fetchEnrichedItemMetaMap;
let getOwnerBusinessWorkspace: typeof import('@/server/rate/businesses').getOwnerBusinessWorkspace;
let getPublicBusinessDetailResult: typeof import('@/server/rate/businesses').getPublicBusinessDetailResult;
let getPublicBusinessOrganizationRatingResult: typeof import('@/server/rate/businesses').getPublicBusinessOrganizationRatingResult;
let listPublicBusinesses: typeof import('@/server/rate/businesses').listPublicBusinesses;
let listPublicBusinessSitemapRows: typeof import('@/server/rate/businesses').listPublicBusinessSitemapRows;
let resetBusinessesTestOverrides: typeof import('@/server/rate/businesses').resetBusinessesTestOverrides;
let setBusinessesTestOverrides: typeof import('@/server/rate/businesses').setBusinessesTestOverrides;
let validateBusinessPostgrestEnvelope: typeof import('@/server/rate/businesses').validateBusinessPostgrestEnvelope;
let isSchemaUnavailableError: typeof import('@/server/rate/place-photos').isSchemaUnavailableError;
let resetPlacePhotosTestOverrides: typeof import('@/server/rate/place-photos').resetPlacePhotosTestOverrides;
let setPlacePhotosTestOverrides: typeof import('@/server/rate/place-photos').setPlacePhotosTestOverrides;

before(async () => {
  ({ isRateDataUnavailableError } = await import('@/lib/isr-guards'));
  ({ NextRequest } = await import('next/server'));
  ({ GET: getPublicBusinessesRoute } =
    await import('@/app/api/v1/rate/businesses/route'));
  ({ GET: getPublicBusinessDetailRoute } =
    await import('@/app/api/v1/rate/businesses/[slug]/route'));
  ({
    fetchEnrichedItemMetaMap,
    getOwnerBusinessWorkspace,
    getPublicBusinessDetailResult,
    getPublicBusinessOrganizationRatingResult,
    listPublicBusinesses,
    listPublicBusinessSitemapRows,
    resetBusinessesTestOverrides,
    setBusinessesTestOverrides,
    validateBusinessPostgrestEnvelope,
  } = await import('@/server/rate/businesses'));
  ({
    isSchemaUnavailableError,
    resetPlacePhotosTestOverrides,
    setPlacePhotosTestOverrides,
  } = await import('@/server/rate/place-photos'));
});

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa4985';
const BIZ_ID_A = '11111111-1111-4111-8111-111111114985';
const BIZ_ID_B = '22222222-2222-4222-8222-222222224985';
const LISTING_ID_A = '33333333-3333-4333-8333-333333334985';
const ITEM_ID_A = '44444444-4444-4444-8444-444444444985';
const MASTER_ID_A = '55555555-5555-4555-8555-555555554985';
const CAT_ID_A = '66666666-6666-4666-8666-666666664985';

const FIXED_ISO = '2026-12-26T00:00:00.000Z';

const SAMPLE_BUSINESS_ROW = {
  id: BIZ_ID_A,
  slug: 'cellphones-wave119',
  name: 'CellphoneS Wave 119',
  legal_name: 'Cong ty TNHH CellphoneS Wave 119',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor'],
  country_code: 'VN',
  website_url: 'https://cellphones-wave119.vn',
  primary_domain: 'cellphones-wave119.vn',
  additional_domains: [],
  contact_email: 'biz@cellphones-wave119.vn',
  contact_phone: null,
  tax_id: null,
  logo_url: null,
  description: 'Verified electronics retailer.',
  verification_status: 'verified',
  domain_verified_at: FIXED_ISO,
  verified_at: FIXED_ISO,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

const SAMPLE_ORG_LISTING_ROW = {
  id: LISTING_ID_A,
  business_id: BIZ_ID_A,
  item_id: ITEM_ID_A,
  master_product_id: MASTER_ID_A,
  merchant_id: null,
  listing_kind: 'organization',
  relationship_role: 'owner',
  title: 'CellphoneS Wave 119',
  category_slug: 'chains',
  summary: 'Official verified organization listing.',
  website_url: 'https://cellphones-wave119.vn',
  address: null,
  province: null,
  price_vnd: null,
  status: 'approved',
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

const SAMPLE_ITEM_ROW = {
  id: ITEM_ID_A,
  slug: 'cellphones-wave119',
  name: 'CellphoneS Wave 119',
  entity_type: 'organization',
  category_id: CAT_ID_A,
  thumbnail: null,
  average_rating: 4.6,
  user_rating_weighted: 4.6,
  authentic_review_count: 140,
  total_reviews: 150,
  min_price: null,
};

const SAMPLE_MASTER_ROW = {
  id: MASTER_ID_A,
  item_id: ITEM_ID_A,
  slug: 'cellphones-wave119',
  name: 'CellphoneS Wave 119',
  entity_type: 'organization',
  category_id: CAT_ID_A,
  thumbnail: null,
  average_rating: 4.6,
  user_rating_weighted: 4.6,
  authentic_review_count: 140,
  total_reviews: 150,
  min_price: null,
};

const SAMPLE_CATEGORY_ROW = {
  id: CAT_ID_A,
  slug: 'chains',
};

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

interface QueryContext {
  readonly table: string;
  readonly callIndex: number;
  readonly eqFilters: ReadonlyMap<string, unknown>;
  readonly inFilters: ReadonlyMap<string, readonly unknown[]>;
  readonly isMaybeSingle: boolean;
}

function makeFlexibleBusinessClient(
  handler: (ctx: QueryContext) => unknown
): BusinessesClient {
  const tableCalls = new Map<string, number>();

  return {
    schema() {
      return {
        from(table: string) {
          const eqFilters = new Map<string, unknown>();
          const inFilters = new Map<string, readonly unknown[]>();

          const run = (isMaybeSingle: boolean) => {
            const callIndex = (tableCalls.get(table) ?? 0) + 1;
            tableCalls.set(table, callIndex);
            return Promise.resolve(
              handler({
                table,
                callIndex,
                eqFilters,
                inFilters,
                isMaybeSingle,
              })
            );
          };

          const builder: Record<string, unknown> = {
            select: () => builder,
            eq: (col: string, val: unknown) => {
              eqFilters.set(col, val);
              return builder;
            },
            in: (col: string, vals: readonly unknown[]) => {
              inFilters.set(col, vals);
              return builder;
            },
            gt: () => builder,
            overlaps: () => builder,
            or: () => builder,
            order: () => builder,
            range: () => run(false),
            limit: () => run(false),
            maybeSingle: () => run(true),
            then: (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown
            ) => run(false).then(onFulfilled, onRejected),
          };
          return builder;
        },
      };
    },
  } as unknown as BusinessesClient;
}

afterEach(() => {
  resetBusinessesTestOverrides();
  resetPlacePhotosTestOverrides();
});

describe('validateBusinessPostgrestEnvelope (DOS/Rate#4985)', () => {
  it('rejects non-object envelopes, throwing getters, revoked proxies, invalid status, error-less 5xx, and wrong data shapes', () => {
    const invalidEnvelopes: Array<{ label: string; value: unknown }> = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'string', value: '<html>503</html>' },
      { label: 'number', value: 503 },
      { label: 'boolean', value: false },
      { label: 'array', value: [] },
      { label: 'empty object', value: {} },
      {
        label: 'prototype-inherited only',
        value: Object.create({ data: [], error: null, status: 200 }),
      },
      { label: 'revoked proxy', value: makeRevokedProxy() },
      {
        label: 'throwing status getter',
        value: makeThrowingGetterEnvelope('status'),
      },
      {
        label: 'throwing error getter',
        value: makeThrowingGetterEnvelope('error'),
      },
      {
        label: 'throwing data getter',
        value: makeThrowingGetterEnvelope('data'),
      },
      {
        label: 'throwing count getter',
        value: makeThrowingGetterEnvelope('count'),
      },
      {
        label: 'error-less 500 with []',
        value: { data: [], error: null, status: 500 },
      },
      {
        label: 'error-less 502 with []',
        value: { data: [], error: null, status: 502 },
      },
      {
        label: 'error-less 503 with []',
        value: { data: [], error: null, status: 503 },
      },
      {
        label: 'error-less 504 with null',
        value: { data: null, error: null, status: 504 },
      },
      {
        label: 'error-less string 503',
        value: { data: [], error: null, status: '503' },
      },
      {
        label: 'error-less 429 rate limit with null data',
        value: { data: null, error: null, status: 429 },
      },
      {
        label: 'error-less 403 with empty array',
        value: { data: [], error: null, status: 403 },
      },
      {
        label: 'NaN status',
        value: { data: [], error: null, status: Number.NaN },
      },
      {
        label: 'Infinity status',
        value: { data: [], error: null, status: Number.POSITIVE_INFINITY },
      },
      {
        label: 'negative Infinity status',
        value: { data: [], error: null, status: Number.NEGATIVE_INFINITY },
      },
      {
        label: 'zero status',
        value: { data: [], error: null, status: 0 },
      },
      {
        label: 'non-integer status',
        value: { data: [], error: null, status: 200.5 },
      },
      {
        label: 'out-of-range status 600',
        value: { data: [], error: null, status: 600 },
      },
      {
        label: 'null status',
        value: { data: [], error: null, status: null },
      },
      {
        label: 'non-numeric string status',
        value: { data: [], error: null, status: 'Service Unavailable' },
      },
      {
        label: 'non-null error on 200',
        value: { data: [], error: { message: 'db error' }, status: 200 },
      },
      {
        label: 'missing data with null error',
        value: { error: null, status: 200 },
      },
    ];

    for (const tc of invalidEnvelopes) {
      const arrRes = validateBusinessPostgrestEnvelope(tc.value, {
        expectArray: true,
      });
      assert.equal(
        arrRes.ok,
        false,
        `expectArray:true must reject ${tc.label}`
      );

      const singleRes = validateBusinessPostgrestEnvelope(tc.value, {
        expectArray: false,
      });
      assert.equal(
        singleRes.ok,
        false,
        `expectArray:false must reject ${tc.label}`
      );
    }

    for (const badArrayData of [
      null,
      undefined,
      {},
      '<html>502</html>',
      42,
      makeRevokedProxy(),
    ]) {
      const res = validateBusinessPostgrestEnvelope(
        { data: badArrayData, error: null, status: 200 },
        { expectArray: true }
      );
      assert.equal(res.ok, false);
    }

    for (const badSingleData of [
      undefined,
      [],
      '<html>502</html>',
      42,
      true,
      makeRevokedProxy(),
    ]) {
      const res = validateBusinessPostgrestEnvelope(
        { data: badSingleData, error: null, status: 200 },
        { expectArray: false }
      );
      assert.equal(res.ok, false);
    }
  });

  it('prevents 503 with PGRST205/42P01 from being misclassified as schema_unavailable', () => {
    const res = validateBusinessPostgrestEnvelope(
      {
        data: null,
        error: { code: 'PGRST205', message: 'schema cache unavailable' },
        status: 503,
      },
      { expectArray: true }
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 503);
      assert.equal(isSchemaUnavailableError(res.error), false);
    }
  });

  it('preserves legitimate HTTP 200/206/omitted-status envelopes for empty array, null not-found, and object rows', () => {
    const emptyArr = validateBusinessPostgrestEnvelope(
      { data: [], error: null, status: 200, count: 0 },
      { expectArray: true }
    );
    assert.equal(emptyArr.ok, true);
    if (emptyArr.ok) {
      assert.deepEqual(emptyArr.data, []);
      assert.equal(emptyArr.count, 0);
      assert.equal(emptyArr.status, 200);
    }

    const partialArr = validateBusinessPostgrestEnvelope(
      { data: [{ id: '1' }], error: null, status: 206, count: 10 },
      { expectArray: true }
    );
    assert.equal(partialArr.ok, true);
    if (partialArr.ok) {
      assert.equal(partialArr.data.length, 1);
      assert.equal(partialArr.count, 10);
      assert.equal(partialArr.status, 206);
    }

    const nullSingle = validateBusinessPostgrestEnvelope(
      { data: null, error: null, status: 200 },
      { expectArray: false }
    );
    assert.equal(nullSingle.ok, true);
    if (nullSingle.ok) {
      assert.equal(nullSingle.data, null);
    }

    const rowSingle = validateBusinessPostgrestEnvelope(
      { data: { id: BIZ_ID_A }, error: null, status: 200 },
      { expectArray: false }
    );
    assert.equal(rowSingle.ok, true);
    if (rowSingle.ok) {
      assert.deepEqual(rowSingle.data, { id: BIZ_ID_A });
    }

    const legacyMockNoStatus = validateBusinessPostgrestEnvelope(
      { data: [], error: null },
      { expectArray: true }
    );
    assert.equal(legacyMockNoStatus.ok, true);
  });
});

describe('Public business directory 5xx cache guard (DOS/Rate#4985)', () => {
  it('marks error-less 5xx on businesses query degraded, bypasses withRateDataCache, and emits Cache-Control: no-store', async () => {
    for (const [idx, outageEnvelope] of [
      { data: [], error: null, status: 503 },
      { data: null, error: null, status: 503 },
      { data: [], error: null, status: 502 },
      { data: [], error: null, status: Number.NaN },
      null,
    ].entries()) {
      await withStubIncrementalCache(async (trace) => {
        setPlacePhotosTestOverrides({
          readClient: makeFlexibleBusinessClient(({ table }) => {
            if (table === 'businesses') return outageEnvelope;
            return { data: [], error: null, status: 200 };
          }),
        });

        const result = await listPublicBusinesses({
          limit: 12,
          offset: idx * 12,
        });
        assert.equal(result.degraded, true);
        assert.deepEqual(result.businesses, []);
        assert.equal(result.total, 0);
        assert.equal(
          trace.sets.length,
          0,
          'error-less 5xx must bypass withRateDataCache'
        );

        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/businesses?limit=12&offset=${idx * 12}`
        );
        const httpRes = await getPublicBusinessesRoute(req);
        assert.equal(httpRes.status, 200);
        assert.equal(httpRes.headers.get('cache-control'), 'no-store');
        assert.equal(trace.sets.length, 0);
      });
    }
  });

  it('marks error-less 5xx on business_listings paged counts degraded and bypasses withRateDataCache', async () => {
    await withStubIncrementalCache(async (trace) => {
      setPlacePhotosTestOverrides({
        readClient: makeFlexibleBusinessClient(({ table }) => {
          if (table === 'businesses') {
            return {
              data: [SAMPLE_BUSINESS_ROW],
              count: 1,
              error: null,
              status: 200,
            };
          }
          if (table === 'business_listings') {
            return { data: [], error: null, status: 503 };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const result = await listPublicBusinesses({ limit: 10, offset: 0 });
      assert.equal(result.degraded, true);
      assert.equal(result.businesses.length, 1);
      assert.equal(trace.sets.length, 0);

      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/businesses?limit=10&offset=0'
      );
      const httpRes = await getPublicBusinessesRoute(req);
      assert.equal(httpRes.status, 200);
      assert.equal(httpRes.headers.get('cache-control'), 'no-store');
      assert.equal(trace.sets.length, 0);
    });
  });

  it('preserves legitimate HTTP 200 empty directory caching and public s-maxage headers', async () => {
    await withStubIncrementalCache(async (trace) => {
      setPlacePhotosTestOverrides({
        readClient: makeFlexibleBusinessClient(() => ({
          data: [],
          count: 0,
          error: null,
          status: 200,
        })),
      });

      const result = await listPublicBusinesses({ limit: 8, offset: 0 });
      assert.equal(result.degraded, undefined);
      assert.deepEqual(result.businesses, []);
      assert.equal(result.total, 0);
      assert.equal(
        trace.sets.length,
        1,
        'legitimate HTTP 200 empty directory must populate Data Cache'
      );

      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/businesses?limit=8&offset=0'
      );
      const httpRes = await getPublicBusinessesRoute(req);
      assert.equal(httpRes.status, 200);
      assert.equal(
        httpRes.headers.get('cache-control'),
        'public, s-maxage=120, stale-while-revalidate=300'
      );
    });
  });
});

describe('Public business detail 5xx cache & false-404 guards (DOS/Rate#4985)', () => {
  it('turns error-less 5xx on slug lookup into status: degraded, bypasses Data Cache, and serves HTTP 503 no-store', async () => {
    for (const [idx, outageEnvelope] of [
      { data: null, error: null, status: 503 },
      { data: [], error: null, status: 503 },
      { data: null, error: null, status: 502 },
      { data: '<html>502 Bad Gateway</html>', error: null, status: 200 },
      { data: [], error: null, status: 200 },
    ].entries()) {
      await withStubIncrementalCache(async (trace) => {
        setPlacePhotosTestOverrides({
          readClient: makeFlexibleBusinessClient(({ table }) => {
            if (table === 'businesses') return outageEnvelope;
            return { data: [], error: null, status: 200 };
          }),
        });

        const slug = `cellphones-slug-5xx-${idx}`;
        const result = await getPublicBusinessDetailResult(slug);
        assert.equal(result.status, 'degraded');
        assert.equal(trace.sets.length, 0);

        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/businesses/${slug}`
        );
        const httpRes = await getPublicBusinessDetailRoute(req, {
          params: Promise.resolve({ slug }),
        });
        assert.equal(httpRes.status, 503);
        assert.equal(httpRes.headers.get('cache-control'), 'no-store');
        assert.equal(trace.sets.length, 0);
      });
    }
  });

  it('turns error-less 5xx on domain lookup into status: degraded, bypasses Data Cache, and serves HTTP 503 no-store', async () => {
    await withStubIncrementalCache(async (trace) => {
      setPlacePhotosTestOverrides({
        readClient: makeFlexibleBusinessClient(({ table, eqFilters }) => {
          if (table === 'businesses' && eqFilters.has('primary_domain')) {
            return { data: null, error: null, status: 503 };
          }
          return { data: null, error: null, status: 200 };
        }),
      });

      const domain = 'cellphones-domain-5xx.vn';
      const result = await getPublicBusinessDetailResult(domain);
      assert.equal(result.status, 'degraded');
      assert.equal(trace.sets.length, 0);

      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/businesses/${domain}`
      );
      const httpRes = await getPublicBusinessDetailRoute(req, {
        params: Promise.resolve({ slug: domain }),
      });
      assert.equal(httpRes.status, 503);
      assert.equal(httpRes.headers.get('cache-control'), 'no-store');
      assert.equal(trace.sets.length, 0);
    });
  });

  it('turns error-less 5xx on business_listings or enrichment (items/master_products/categories) into degraded: true and bypasses Data Cache', async () => {
    const failingTables = [
      'business_listings',
      'items',
      'master_products',
      'categories',
    ] as const;

    for (const failingTable of failingTables) {
      await withStubIncrementalCache(async (trace) => {
        setPlacePhotosTestOverrides({
          readClient: makeFlexibleBusinessClient(({ table }) => {
            if (table === failingTable) {
              return { data: [], error: null, status: 503 };
            }
            if (table === 'businesses') {
              return { data: SAMPLE_BUSINESS_ROW, error: null, status: 200 };
            }
            if (table === 'business_listings') {
              return {
                data: [SAMPLE_ORG_LISTING_ROW],
                count: 1,
                error: null,
                status: 200,
              };
            }
            if (table === 'items') {
              return { data: [SAMPLE_ITEM_ROW], error: null, status: 200 };
            }
            if (table === 'master_products') {
              return { data: [SAMPLE_MASTER_ROW], error: null, status: 200 };
            }
            if (table === 'categories') {
              return { data: [SAMPLE_CATEGORY_ROW], error: null, status: 200 };
            }
            return { data: [], error: null, status: 200 };
          }),
        });

        const slug = `cellphones-detail-fail-${failingTable.replace(/_/g, '-')}`;
        const result = await getPublicBusinessDetailResult(slug);
        assert.equal(result.status, 'ok');
        if (result.status === 'ok') {
          assert.equal(
            result.degraded,
            true,
            `${failingTable} error-less 503 must set degraded: true`
          );
        }
        assert.equal(
          trace.sets.length,
          0,
          `${failingTable} error-less 503 must bypass Data Cache`
        );

        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/businesses/${slug}`
        );
        const httpRes = await getPublicBusinessDetailRoute(req, {
          params: Promise.resolve({ slug }),
        });
        assert.equal(httpRes.status, 200);
        assert.equal(httpRes.headers.get('cache-control'), 'no-store');
        assert.equal(trace.sets.length, 0);
      });
    }
  });

  it('preserves legitimate HTTP 200 null not-found (404) and HTTP 200 empty listings caching', async () => {
    await withStubIncrementalCache(async (trace) => {
      setPlacePhotosTestOverrides({
        readClient: makeFlexibleBusinessClient(({ table }) => {
          if (table === 'businesses') {
            return { data: null, error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const missingSlug = 'nonexistent-business-wave119';
      const missingRes = await getPublicBusinessDetailResult(missingSlug);
      assert.equal(missingRes.status, 'not_found');
      assert.equal(trace.sets.length, 0);

      const missingReq = new NextRequest(
        `https://rate.vn/api/v1/rate/businesses/${missingSlug}`
      );
      const missingHttp = await getPublicBusinessDetailRoute(missingReq, {
        params: Promise.resolve({ slug: missingSlug }),
      });
      assert.equal(missingHttp.status, 404);
      assert.equal(missingHttp.headers.get('cache-control'), 'no-store');
    });

    await withStubIncrementalCache(async (trace) => {
      setPlacePhotosTestOverrides({
        readClient: makeFlexibleBusinessClient(({ table }) => {
          if (table === 'businesses') {
            return { data: SAMPLE_BUSINESS_ROW, error: null, status: 200 };
          }
          return { data: [], count: 0, error: null, status: 200 };
        }),
      });

      const okSlug = 'cellphones-wave119';
      const okRes = await getPublicBusinessDetailResult(okSlug);
      assert.equal(okRes.status, 'ok');
      if (okRes.status === 'ok') {
        assert.equal(okRes.degraded, undefined);
        assert.deepEqual(okRes.detail.listings, []);
      }
      assert.equal(
        trace.sets.length,
        1,
        'legitimate HTTP 200 detail with empty listings must populate Data Cache'
      );

      const okReq = new NextRequest(
        `https://rate.vn/api/v1/rate/businesses/${okSlug}`
      );
      const okHttp = await getPublicBusinessDetailRoute(okReq, {
        params: Promise.resolve({ slug: okSlug }),
      });
      assert.equal(okHttp.status, 200);
      assert.equal(
        okHttp.headers.get('cache-control'),
        'public, s-maxage=120, stale-while-revalidate=300'
      );
    });
  });
});

describe('Public organization aggregate rating 5xx cache guard (DOS/Rate#4985)', () => {
  it('marks error-less 5xx on business_listings or enrichment degraded and bypasses withRateDataCache', async () => {
    for (const [idx, scenario] of [
      {
        label: 'business_listings error-less 503 with []',
        failingTable: 'business_listings',
        envelope: { data: [], error: null, status: 503 },
      },
      {
        label: 'business_listings error-less 503 with null',
        failingTable: 'business_listings',
        envelope: { data: null, error: null, status: 503 },
      },
      {
        label: 'items enrichment error-less 503',
        failingTable: 'items',
        envelope: { data: [], error: null, status: 503 },
      },
      {
        label: 'master_products enrichment error-less 503',
        failingTable: 'master_products',
        envelope: { data: [], error: null, status: 503 },
      },
      {
        label: 'categories enrichment error-less 503',
        failingTable: 'categories',
        envelope: { data: [], error: null, status: 503 },
      },
    ].entries()) {
      await withStubIncrementalCache(async (trace) => {
        setPlacePhotosTestOverrides({
          readClient: makeFlexibleBusinessClient(({ table }) => {
            if (table === scenario.failingTable) return scenario.envelope;
            if (table === 'business_listings') {
              return {
                data: [SAMPLE_ORG_LISTING_ROW],
                error: null,
                status: 200,
              };
            }
            if (table === 'items') {
              return { data: [SAMPLE_ITEM_ROW], error: null, status: 200 };
            }
            if (table === 'master_products') {
              return { data: [SAMPLE_MASTER_ROW], error: null, status: 200 };
            }
            if (table === 'categories') {
              return { data: [SAMPLE_CATEGORY_ROW], error: null, status: 200 };
            }
            return { data: [], error: null, status: 200 };
          }),
        });

        const bizId = `77777777-7777-4777-8777-77777777498${idx}`;
        const res = await getPublicBusinessOrganizationRatingResult({
          id: bizId,
          slug: `cellphones-org-5xx-${idx}`,
          name: 'CellphoneS Wave 119',
          legal_name: 'Cong ty TNHH CellphoneS Wave 119',
        });
        assert.equal(
          res.degraded,
          true,
          `${scenario.label} must return degraded: true`
        );
        assert.equal(
          trace.sets.length,
          0,
          `${scenario.label} must bypass withRateDataCache`
        );
      });
    }
  });

  it('preserves legitimate HTTP 200 empty and populated org ratings with Data Cache writes', async () => {
    await withStubIncrementalCache(async (trace) => {
      setPlacePhotosTestOverrides({
        readClient: makeFlexibleBusinessClient(() => ({
          data: [],
          error: null,
          status: 200,
        })),
      });

      const emptyRes = await getPublicBusinessOrganizationRatingResult({
        id: BIZ_ID_B,
        slug: 'cellphones-org-empty-wave119',
        name: 'CellphoneS Empty',
        legal_name: null,
      });
      assert.equal(emptyRes.degraded, false);
      assert.equal(emptyRes.rating, null);
      assert.equal(trace.sets.length, 1);
    });

    await withStubIncrementalCache(async (trace) => {
      setPlacePhotosTestOverrides({
        readClient: makeFlexibleBusinessClient(({ table }) => {
          if (table === 'business_listings') {
            return {
              data: [SAMPLE_ORG_LISTING_ROW],
              error: null,
              status: 200,
            };
          }
          if (table === 'items') {
            return { data: [SAMPLE_ITEM_ROW], error: null, status: 200 };
          }
          if (table === 'master_products') {
            return { data: [SAMPLE_MASTER_ROW], error: null, status: 200 };
          }
          if (table === 'categories') {
            return { data: [SAMPLE_CATEGORY_ROW], error: null, status: 200 };
          }
          return { data: [], error: null, status: 200 };
        }),
      });

      const okRes = await getPublicBusinessOrganizationRatingResult({
        id: BIZ_ID_A,
        slug: 'cellphones-wave119',
        name: 'CellphoneS Wave 119',
        legal_name: 'Cong ty TNHH CellphoneS Wave 119',
      });
      assert.equal(okRes.degraded, false);
      assert.ok(okRes.rating !== null);
      assert.equal(trace.sets.length, 1);
    });
  });
});

describe('fetchEnrichedItemMetaMap, owner helpers, and sitemap 5xx guards (DOS/Rate#4985)', () => {
  it('fetchEnrichedItemMetaMap flags degraded on error-less 5xx across items, master_products, and categories', async () => {
    for (const failingTable of [
      'items',
      'master_products',
      'categories',
    ] as const) {
      const client = makeFlexibleBusinessClient(({ table }) => {
        if (table === failingTable) {
          return { data: [], error: null, status: 503 };
        }
        if (table === 'items') {
          return { data: [SAMPLE_ITEM_ROW], error: null, status: 200 };
        }
        if (table === 'master_products') {
          return { data: [SAMPLE_MASTER_ROW], error: null, status: 200 };
        }
        if (table === 'categories') {
          return { data: [SAMPLE_CATEGORY_ROW], error: null, status: 200 };
        }
        return { data: [], error: null, status: 200 };
      });

      const res = await fetchEnrichedItemMetaMap(
        client,
        [ITEM_ID_A],
        [MASTER_ID_A]
      );
      assert.equal(
        res.degraded,
        true,
        `${failingTable} error-less 503 must mark enrichment degraded`
      );
    }

    const healthyClient = makeFlexibleBusinessClient(({ table }) => {
      if (table === 'items') {
        return { data: [SAMPLE_ITEM_ROW], error: null, status: 200 };
      }
      if (table === 'master_products') {
        return { data: [SAMPLE_MASTER_ROW], error: null, status: 200 };
      }
      if (table === 'categories') {
        return { data: [SAMPLE_CATEGORY_ROW], error: null, status: 200 };
      }
      return { data: [], error: null, status: 200 };
    });

    const healthyRes = await fetchEnrichedItemMetaMap(
      healthyClient,
      [ITEM_ID_A],
      [MASTER_ID_A]
    );
    assert.equal(healthyRes.degraded, false);
    assert.equal(healthyRes.byItemId.get(ITEM_ID_A)?.category_slug, 'chains');
    assert.equal(
      healthyRes.byMasterId.get(MASTER_ID_A)?.category_slug,
      'chains'
    );
  });

  it('getOwnerBusinessWorkspace fails closed on error-less 5xx in fetchOwnerBusinessesByIds, fetchAllOwnerWorkspaceListings, and fetchAllOwnerBusinessMembers', async () => {
    const biz5xxClient = makeFlexibleBusinessClient(({ table }) => {
      if (table === 'business_members') {
        return {
          data: [{ business_id: BIZ_ID_A, role: 'owner', status: 'active' }],
          error: null,
          status: 200,
        };
      }
      if (table === 'businesses') {
        return { data: [], error: null, status: 503 };
      }
      return { data: [], error: null, status: 200 };
    });
    const biz5xxRes = await getOwnerBusinessWorkspace(biz5xxClient, USER_ID);
    assert.equal(biz5xxRes.ok, false);
    if (!biz5xxRes.ok) {
      assert.equal(biz5xxRes.status, 500);
      assert.equal(biz5xxRes.code, 'BUSINESS_QUERY_FAILED');
    }

    const listings5xxClient = makeFlexibleBusinessClient(({ table }) => {
      if (table === 'business_members') {
        return {
          data: [{ business_id: BIZ_ID_A, role: 'owner', status: 'active' }],
          error: null,
          status: 200,
        };
      }
      if (table === 'businesses') {
        return { data: [SAMPLE_BUSINESS_ROW], error: null, status: 200 };
      }
      if (table === 'business_listings') {
        return { data: [], error: null, status: 503 };
      }
      return { data: [], error: null, status: 200 };
    });
    const listings5xxRes = await getOwnerBusinessWorkspace(
      listings5xxClient,
      USER_ID
    );
    assert.equal(listings5xxRes.ok, false);
    if (!listings5xxRes.ok) {
      assert.equal(listings5xxRes.status, 500);
      assert.equal(listings5xxRes.code, 'BUSINESS_LISTINGS_QUERY_FAILED');
    }

    const members5xxClient = makeFlexibleBusinessClient(({ table }) => {
      if (table === 'business_members') {
        return { data: [], error: null, status: 503 };
      }
      return { data: [], error: null, status: 200 };
    });
    const members5xxRes = await getOwnerBusinessWorkspace(
      members5xxClient,
      USER_ID
    );
    assert.equal(members5xxRes.ok, false);
    if (!members5xxRes.ok) {
      assert.equal(members5xxRes.status, 500);
      assert.equal(members5xxRes.code, 'WORKSPACE_QUERY_FAILED');
    }

    const pgrst205On503Client = makeFlexibleBusinessClient(({ table }) => {
      if (table === 'business_members') {
        return {
          data: [{ business_id: BIZ_ID_A, role: 'owner', status: 'active' }],
          error: null,
          status: 200,
        };
      }
      if (table === 'businesses') {
        return {
          data: null,
          error: { code: 'PGRST205', message: 'Could not find the table' },
          status: 503,
        };
      }
      return { data: [], error: null, status: 200 };
    });
    const pgrst205Res = await getOwnerBusinessWorkspace(
      pgrst205On503Client,
      USER_ID
    );
    assert.equal(pgrst205Res.ok, false);
    if (!pgrst205Res.ok) {
      assert.equal(pgrst205Res.status, 500);
      assert.equal(pgrst205Res.code, 'BUSINESS_QUERY_FAILED');
    }

    const healthyOwnerClient = makeFlexibleBusinessClient(({ table }) => {
      if (table === 'business_members') {
        return {
          data: [{ business_id: BIZ_ID_A, role: 'owner', status: 'active' }],
          error: null,
          status: 200,
        };
      }
      if (table === 'businesses') {
        return { data: [SAMPLE_BUSINESS_ROW], error: null, status: 200 };
      }
      return { data: [], error: null, status: 200 };
    });
    const healthyOwnerRes = await getOwnerBusinessWorkspace(
      healthyOwnerClient,
      USER_ID
    );
    assert.equal(healthyOwnerRes.ok, true);
    if (healthyOwnerRes.ok) {
      assert.equal(healthyOwnerRes.businesses.length, 1);
      assert.equal(healthyOwnerRes.businesses[0]?.listing_counts.total, 0);
    }

    let reviewAttempts = 0;
    const reviews503Client = makeFlexibleBusinessClient(({ table }) => {
      if (table === 'business_members') {
        return {
          data: [{ business_id: BIZ_ID_A, role: 'owner', status: 'active' }],
          error: null,
          status: 200,
        };
      }
      if (table === 'businesses') {
        return { data: [SAMPLE_BUSINESS_ROW], error: null, status: 200 };
      }
      if (table === 'business_listings') {
        return { data: [SAMPLE_ORG_LISTING_ROW], error: null, status: 200 };
      }
      if (table === 'reviews') {
        reviewAttempts += 1;
        return { data: [], error: null, status: 503 };
      }
      return { data: [], error: null, status: 200 };
    });
    const reviews503Res = await getOwnerBusinessWorkspace(
      reviews503Client,
      USER_ID
    );
    assert.equal(reviews503Res.ok, true);
    if (reviews503Res.ok) {
      assert.equal(reviews503Res.reviews_degraded, true);
      assert.equal(reviewAttempts, 2);
    }
  });

  it('listPublicBusinessSitemapRows fails closed on error-less 5xx and preserves HTTP 200 empty list', async () => {
    setBusinessesTestOverrides({
      readClient: makeFlexibleBusinessClient(() => ({
        data: [],
        error: null,
        status: 503,
      })),
    });

    await assert.rejects(
      () => listPublicBusinessSitemapRows(50, { throwOnRuntimeError: true }),
      (err: unknown) => isRateDataUnavailableError(err)
    );

    setBusinessesTestOverrides({
      readClient: makeFlexibleBusinessClient(() => ({
        data: [],
        error: null,
        status: 200,
      })),
    });
    assert.deepEqual(
      await listPublicBusinessSitemapRows(50, { throwOnRuntimeError: true }),
      []
    );
  });
});
