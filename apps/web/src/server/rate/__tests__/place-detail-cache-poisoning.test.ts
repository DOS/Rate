import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

Object.assign(globalThis, { AsyncLocalStorage });

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

type FetchHandler = (url: string) => Response | Promise<Response>;

let fetchHandler: FetchHandler = () =>
  new Response(JSON.stringify([]), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'content-range': '0-0/*',
    },
  });

const capturedFetchUrls: string[] = [];

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  capturedFetchUrls.push(url);
  return fetchHandler(url);
}) as typeof fetch;

interface CacheTrace {
  gets: Array<{ cacheKey: string; revalidate: unknown; tags: unknown }>;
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
    gets: [],
    sets: [],
    store: new Map<string, unknown>(),
  };

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(
      cacheKey: string,
      ctx: { revalidate?: unknown; tags?: unknown }
    ): Promise<unknown> {
      trace.gets.push({
        cacheKey,
        revalidate: ctx?.revalidate,
        tags: ctx?.tags,
      });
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(status === 200 ? { 'content-range': '0-0/*' } : {}),
    },
  });
}

const VALID_PLACE_DETAIL_ROW = {
  master_id: '11111111-1111-4111-8111-111111111111',
  place_key: 'vn:hcm:katinat-dong-khoi',
  branch_group_key: 'katinat-chain',
  geo_lat: 10.7769,
  geo_lng: 106.7009,
  geohash7: 'w3gv123',
  address: '101 Dong Khoi',
  province_code: 'ho-chi-minh',
  district_code: 'quan-1',
  price_min: 55000,
  price_max: 89000,
  price_tier: '$$',
  price_unit: 'vnd_per_person',
  opening_hours: '07:00-22:30',
  phone: '+84 28 3823 6688',
  website: 'https://katinat.vn',
  cuisine: 'Coffee & Tea',
  star_rating: 4.5,
  overture_confidence: 0.91,
  created_at: '2026-11-24T00:00:00Z',
  updated_at: '2026-11-24T00:00:00Z',
};

const VALID_SIBLING_ROW = {
  master_id: '22222222-2222-4222-8222-222222222222',
  address: '42 Tran Quoc Thao',
  province_code: 'ho-chi-minh',
  district_code: 'quan-3',
  price_min: 45000,
  price_max: 75000,
  price_tier: '$',
  price_unit: 'vnd_per_person',
  master_products: {
    id: '22222222-2222-4222-8222-222222222222',
    slug: 'katinat-tran-quoc-thao',
    name: 'Katinat Tran Quoc Thao',
    model: 'Katinat',
    category_id: null,
    metadata: { category_slug: 'cafes' },
    specifications: null,
    status: 'published',
    entity_type: 'place',
    rating_score: 4.5,
    total_reviews: 12,
  },
};

const VALID_BATCH_ROW = {
  master_id: '11111111-1111-4111-8111-111111111111',
  province_code: 'ho-chi-minh',
  district_code: 'quan-1',
  price_min: 55000,
  price_max: 89000,
  price_tier: '$$',
  price_unit: 'vnd_per_person',
  cuisine: 'Coffee & Tea',
  star_rating: 4.5,
};

describe('place detail readers cache poisoning guards (#4615)', () => {
  it('getCachedMasterPlaceDetail rejects DB errors without poisoning 1800s cache, degrades for fail-open callers, and caches normal not-found', async () => {
    const serverRate = await import('../index');
    const { RateDataUnavailableError } = await import('@/lib/rate-api');
    const masterId = '11111111-1111-4111-8111-111111111111';
    const missingId = '99999999-9999-4999-8999-999999999999';

    await withStubIncrementalCache(async (trace) => {
      capturedFetchUrls.length = 0;

      // 1. Transient DB timeout/500 rejects inside withRateDataCache and never writes to cache.
      fetchHandler = () =>
        jsonResponse(
          { message: 'canceling statement due to statement timeout' },
          500
        );

      await assert.rejects(
        () => serverRate.getCachedMasterPlaceDetail(masterId),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      assert.equal(
        trace.sets.length,
        0,
        'DB error must not write to incrementalCache'
      );

      // Fail-open caller still degrades gracefully without poisoning cache.
      const degraded = await serverRate
        .getCachedMasterPlaceDetail(masterId)
        .catch(() => null);
      assert.equal(degraded, null);
      assert.equal(
        trace.sets.length,
        0,
        'fail-open catch must not poison incrementalCache'
      );

      // 2. Once DB recovers, next read misses cache, fetches fresh data, and caches it.
      fetchHandler = () => jsonResponse(VALID_PLACE_DETAIL_ROW, 200);
      const recovered = await serverRate.getCachedMasterPlaceDetail(masterId);
      assert.ok(recovered);
      assert.equal(recovered.master_id, masterId);
      assert.equal(recovered.address, '101 Dong Khoi');
      assert.equal(trace.sets.length, 1);

      // 3. Subsequent read is served from cache even if DB fails again.
      const fetchesBeforeHit = capturedFetchUrls.length;
      fetchHandler = () => jsonResponse({ message: 'db down' }, 500);
      const cached = await serverRate.getCachedMasterPlaceDetail(masterId);
      assert.ok(cached);
      assert.equal(cached.address, '101 Dong Khoi');
      assert.equal(capturedFetchUrls.length, fetchesBeforeHit);

      // 4. Normal row-not-found (error == null, data == null) IS cached normally.
      fetchHandler = () =>
        new Response('null', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const setsBeforeNotFound = trace.sets.length;
      const notFoundFirst =
        await serverRate.getCachedMasterPlaceDetail(missingId);
      assert.equal(notFoundFirst, null);
      assert.equal(
        trace.sets.length,
        setsBeforeNotFound + 1,
        'normal row-not-found must be cached'
      );

      const fetchesBeforeNotFoundHit = capturedFetchUrls.length;
      const notFoundSecond =
        await serverRate.getCachedMasterPlaceDetail(missingId);
      assert.equal(notFoundSecond, null);
      assert.equal(capturedFetchUrls.length, fetchesBeforeNotFoundHit);
    });
  });

  it('getCachedPlaceBranchSiblings rejects DB errors without poisoning 1800s cache, degrades for fail-open callers, and caches normal empty results', async () => {
    const serverRate = await import('../index');
    const { RateDataUnavailableError } = await import('@/lib/rate-api');
    const groupKey = 'katinat-chain';
    const emptyGroupKey = 'solo-cafe-chain';
    const excludeId = '11111111-1111-4111-8111-111111111111';

    await withStubIncrementalCache(async (trace) => {
      capturedFetchUrls.length = 0;

      // 1. Transient DB error on place_details rejects inside withRateDataCache.
      fetchHandler = (url) => {
        if (url.includes('/place_details')) {
          return jsonResponse({ message: 'upstream connection timeout' }, 504);
        }
        return jsonResponse([], 200);
      };

      await assert.rejects(
        () => serverRate.getCachedPlaceBranchSiblings(groupKey, excludeId),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      assert.equal(trace.sets.length, 0, 'DB error must not cache []');

      // Fail-open caller degrades gracefully without poisoning cache.
      const degraded = await serverRate
        .getCachedPlaceBranchSiblings(groupKey, excludeId)
        .catch(() => []);
      assert.deepEqual(degraded, []);
      assert.equal(trace.sets.length, 0);

      // 2. Once DB recovers, next read fetches fresh siblings and caches them.
      fetchHandler = (url) => {
        if (url.includes('/place_details')) {
          return jsonResponse([VALID_SIBLING_ROW], 200);
        }
        return jsonResponse([], 200);
      };
      const recovered = await serverRate.getCachedPlaceBranchSiblings(
        groupKey,
        excludeId
      );
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0]?.slug, 'katinat-tran-quoc-thao');
      assert.ok(
        trace.sets.some((entry) =>
          entry.cacheKey.includes('rate-place-branch-siblings-v2')
        )
      );

      // 3. Subsequent read hits cache without another place_details fetch.
      const placeFetchesBeforeHit = capturedFetchUrls.filter((u) =>
        u.includes('/place_details')
      ).length;
      fetchHandler = () => jsonResponse({ message: 'db down' }, 500);
      const cached = await serverRate.getCachedPlaceBranchSiblings(
        groupKey,
        excludeId
      );
      assert.equal(cached.length, 1);
      assert.equal(
        capturedFetchUrls.filter((u) => u.includes('/place_details')).length,
        placeFetchesBeforeHit
      );

      // 4. Normal empty result (error == null, data == []) IS cached normally.
      fetchHandler = () => jsonResponse([], 200);
      const setsBeforeEmpty = trace.sets.length;
      const emptyFirst = await serverRate.getCachedPlaceBranchSiblings(
        emptyGroupKey,
        excludeId
      );
      assert.deepEqual(emptyFirst, []);
      assert.equal(
        trace.sets.length,
        setsBeforeEmpty + 1,
        'normal empty siblings list must be cached'
      );

      const placeFetchesBeforeEmptyHit = capturedFetchUrls.filter((u) =>
        u.includes('/place_details')
      ).length;
      const emptySecond = await serverRate.getCachedPlaceBranchSiblings(
        emptyGroupKey,
        excludeId
      );
      assert.deepEqual(emptySecond, []);
      assert.equal(
        capturedFetchUrls.filter((u) => u.includes('/place_details')).length,
        placeFetchesBeforeEmptyHit
      );
    });
  });

  it('getCachedMasterPlaceDetailsBatch rejects DB errors without poisoning 1800s cache, degrades for fail-open callers, and caches normal empty batches', async () => {
    const serverRate = await import('../index');
    const { RateDataUnavailableError } = await import('@/lib/rate-api');
    const batchId = '11111111-1111-4111-8111-111111111111';
    const batchIds = [batchId];
    const emptyBatchIds = ['88888888-8888-4888-8888-888888888888'];

    await withStubIncrementalCache(async (trace) => {
      capturedFetchUrls.length = 0;

      // 1. Transient DB error rejects inside withRateDataCache and never caches empty map.
      fetchHandler = () => jsonResponse({ message: 'pool exhausted' }, 500);

      await assert.rejects(
        () => serverRate.getCachedMasterPlaceDetailsBatch(batchIds),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      assert.equal(trace.sets.length, 0, 'DB error must not cache empty batch');

      // Fail-open caller (e.g. home/catalog cards) degrades gracefully to empty Map.
      const degraded = await serverRate
        .getCachedMasterPlaceDetailsBatch(batchIds)
        .catch(() => new Map());
      assert.equal(degraded instanceof Map, true);
      assert.equal(degraded.size, 0);
      assert.equal(trace.sets.length, 0);

      // 2. Once DB recovers, next read fetches fresh batch and caches it.
      fetchHandler = () => jsonResponse([VALID_BATCH_ROW], 200);
      const recovered =
        await serverRate.getCachedMasterPlaceDetailsBatch(batchIds);
      assert.equal(recovered.size, 1);
      assert.equal(recovered.get(batchId)?.province_code, 'ho-chi-minh');
      assert.equal(trace.sets.length, 1);

      // 3. Subsequent read hits cache without another DB fetch.
      const fetchesBeforeHit = capturedFetchUrls.length;
      fetchHandler = () => jsonResponse({ message: 'db down' }, 500);
      const cached =
        await serverRate.getCachedMasterPlaceDetailsBatch(batchIds);
      assert.equal(cached.size, 1);
      assert.equal(capturedFetchUrls.length, fetchesBeforeHit);

      // 4. Normal empty batch (error == null, data == []) IS cached normally.
      fetchHandler = () => jsonResponse([], 200);
      const setsBeforeEmpty = trace.sets.length;
      const emptyFirst =
        await serverRate.getCachedMasterPlaceDetailsBatch(emptyBatchIds);
      assert.equal(emptyFirst.size, 0);
      assert.equal(
        trace.sets.length,
        setsBeforeEmpty + 1,
        'normal empty batch must be cached'
      );

      const fetchesBeforeEmptyHit = capturedFetchUrls.length;
      const emptySecond =
        await serverRate.getCachedMasterPlaceDetailsBatch(emptyBatchIds);
      assert.equal(emptySecond.size, 0);
      assert.equal(capturedFetchUrls.length, fetchesBeforeEmptyHit);
    });
  });

  it('uncached place readers throw RateDataUnavailableError even on hostile error objects', async () => {
    const {
      getMasterPlaceDetail,
      getPlaceBranchSiblings,
      getMasterPlaceDetailsBatch,
      RateDataUnavailableError,
    } = await import('@/lib/rate-api');
    type RateSchemaClient = import('@/lib/rate-api').RateSchemaClient;

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    const makeErrorClient = (errObj: unknown): RateSchemaClient => {
      const builder = {
        select: () => builder,
        eq: () => builder,
        neq: () => builder,
        in: () => Promise.resolve({ data: null, error: errObj }),
        limit: () => Promise.resolve({ data: null, error: errObj }),
        maybeSingle: () => Promise.resolve({ data: null, error: errObj }),
      };
      return { from: () => builder } as unknown as RateSchemaClient;
    };

    const throwingGetterError = Object.defineProperty({}, 'message', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });

    for (const errObj of [
      { message: 'connection reset' },
      throwingGetterError,
      revoked.proxy,
    ]) {
      const client = makeErrorClient(errObj);
      await assert.rejects(
        () =>
          getMasterPlaceDetail('11111111-1111-4111-8111-111111111111', {
            client,
          }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      await assert.rejects(
        () =>
          getPlaceBranchSiblings(
            'katinat-chain',
            '11111111-1111-4111-8111-111111111111',
            { client, categorySlugById: new Map() }
          ),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      await assert.rejects(
        () =>
          getMasterPlaceDetailsBatch(['11111111-1111-4111-8111-111111111111'], {
            client,
          }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    }
  });
});
