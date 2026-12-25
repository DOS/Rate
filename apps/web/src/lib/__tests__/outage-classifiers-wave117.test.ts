import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isMissingSchemaTableError } from '@/lib/isr-guards';
import {
  EXPERT_CITATIONS_MISSING_SCHEMA_CODES,
  isExpertCitationsMissingSchemaError,
} from '@/lib/expert-citations';
import {
  getProductOriginProfileResult,
  isOriginSchemaMissingError,
  lookupMasterProductByGtin,
  resetOriginSchemaCacheForTests,
} from '@/lib/product-origin-profile';
import {
  EMPTY_PLACE_PHOTOS_SUMMARY,
  ItemModelUnavailableError,
  RateDataUnavailableError,
  countPublishedItems,
  fetchProductSocialSummaryResult,
  getItemByPreviousSlug,
  getItemBySlug,
  getItemVariants,
  getMasterProductExpertCitations,
  getMasterProductReviewStarCounts,
  getPlacePhotosSummaryResult,
  isItemDirectReviewMissingSchemaError,
  isMissingPlacePhotosSchemaError,
  isMissingProductSocialRpcError,
  listItems,
  resetRateClientForTests,
  resolveCatalogSlug,
  resolveExpertScoreOriginsBatch,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';

const UUID_A = '11111111-1111-4111-8111-111111114953';
const UUID_B = '22222222-2222-4222-8222-222222224953';

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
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

function createEnvelopeMockClient(handlers: {
  readonly tables?: Record<string, () => unknown>;
  readonly rpc?: (name: string) => unknown;
}): RateSchemaClient {
  const makeQuery = (table: string) => {
    const resolve = () => {
      const fn = handlers.tables?.[table];
      return fn ? fn() : { data: [], error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      in: () => builder,
      is: () => builder,
      or: () => builder,
      contains: () => builder,
      filter: () => builder,
      gte: () => builder,
      lte: () => builder,
      ilike: () => builder,
      order: () => builder,
      limit: () => builder,
      range: () => builder,
      maybeSingle: () => Promise.resolve().then(() => resolve()),
      then: (
        onFulfilled: (val: unknown) => unknown,
        onRejected?: (err: unknown) => unknown
      ) =>
        Promise.resolve()
          .then(() => resolve())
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
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub-wave117.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-wave117-key';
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

async function withProtoPollution<T>(
  key: string,
  value: unknown,
  fn: () => T | Promise<T>
): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  const prev = Object.getOwnPropertyDescriptor(proto, key);
  Object.defineProperty(proto, key, {
    configurable: true,
    writable: true,
    enumerable: true,
    value,
  });
  try {
    return await fn();
  } finally {
    if (prev) {
      Object.defineProperty(proto, key, prev);
    } else {
      delete proto[key];
    }
  }
}

describe('isr-guards.isMissingSchemaTableError (DOS/Rate#4953)', () => {
  it('rejects RateDataUnavailableError and HTTP >= 500 before missing-schema codes', () => {
    const unavailableWithMissingMsg = new RateDataUnavailableError('table', {
      message: 'relation "rate.businesses" does not exist',
    });
    assert.equal(isMissingSchemaTableError(unavailableWithMissingMsg), false);

    const unavailableWithCode = Object.assign(
      new RateDataUnavailableError('table', { message: 'outage' }),
      { code: 'PGRST205' }
    );
    assert.equal(isMissingSchemaTableError(unavailableWithCode), false);

    assert.equal(
      isMissingSchemaTableError({
        name: 'RateDataUnavailableError',
        code: 'PGRST205',
      }),
      false
    );

    for (const status of [500, 502, 503, 504, '503']) {
      for (const code of ['PGRST205', ' pgrst205 ', '42P01', '42p01', '404']) {
        assert.equal(
          isMissingSchemaTableError({
            status,
            code,
            message: 'Could not find the table in schema cache',
          }),
          false,
          `status=${String(status)} code=${code} must return false`
        );
      }
    }
  });

  it('preserves legitimate missing-table behavior and guards hostile objects', async () => {
    assert.equal(isMissingSchemaTableError({ code: ' pgrst205 ' }), true);
    assert.equal(
      isMissingSchemaTableError({ code: '42p01', status: 404 }),
      true
    );
    assert.equal(isMissingSchemaTableError({ code: '404' }), true);
    assert.equal(isMissingSchemaTableError({ status: 404 }), true);
    assert.equal(
      isMissingSchemaTableError({
        message: 'relation "rate.foo" does not exist',
      }),
      true
    );

    // Non-missing codes fail closed even with status 404
    assert.equal(
      isMissingSchemaTableError({ code: 'PGRST002', status: 404 }),
      false
    );
    assert.equal(isMissingSchemaTableError(makeRevokedProxy()), false);
    assert.equal(
      isMissingSchemaTableError(
        makeThrowingGetterObject('status', { code: 'PGRST205' })
      ),
      false
    );
    assert.equal(
      isMissingSchemaTableError(
        makeThrowingGetterObject('name', { code: 'PGRST205' })
      ),
      false
    );
    assert.equal(
      isMissingSchemaTableError(Object.assign([], { code: 'PGRST205' })),
      false
    );

    await withProtoPollution('code', 'PGRST205', () => {
      assert.equal(isMissingSchemaTableError({}), false);
    });
    await withProtoPollution('name', 'RateDataUnavailableError', () => {
      assert.equal(isMissingSchemaTableError({ code: 'PGRST205' }), true);
    });
  });
});

describe('expert-citations.isExpertCitationsMissingSchemaError (DOS/Rate#4953)', () => {
  it('enforces RateDataUnavailableError, 5xx precedence, and code normalization', async () => {
    for (const code of EXPERT_CITATIONS_MISSING_SCHEMA_CODES) {
      assert.equal(
        isExpertCitationsMissingSchemaError({
          code: `  ${code.toLowerCase()}  `,
        }),
        true,
        `normalized ${code}`
      );
      assert.equal(
        isExpertCitationsMissingSchemaError({ code, status: 503 }),
        false,
        `error.status=503 overrides ${code}`
      );
      assert.equal(
        isExpertCitationsMissingSchemaError({ code }, 502),
        false,
        `responseStatus=502 overrides ${code}`
      );
      assert.equal(
        isExpertCitationsMissingSchemaError({ code, status: 0 }, 504),
        false,
        `status=0 cannot shadow responseStatus=504 for ${code}`
      );
    }

    const unavailable = Object.assign(
      new RateDataUnavailableError('expert citations', { message: 'outage' }),
      { code: 'PGRST205' }
    );
    assert.equal(isExpertCitationsMissingSchemaError(unavailable), false);
    assert.equal(
      isExpertCitationsMissingSchemaError({
        name: 'RateDataUnavailableError',
        code: '42P01',
      }),
      false
    );
    assert.equal(
      isExpertCitationsMissingSchemaError(makeRevokedProxy()),
      false
    );
    assert.equal(
      isExpertCitationsMissingSchemaError(
        makeThrowingGetterObject('status', { code: 'PGRST205' })
      ),
      false
    );
    assert.equal(
      isExpertCitationsMissingSchemaError(
        makeThrowingGetterObject('name', { code: 'PGRST205' })
      ),
      false
    );

    await withProtoPollution('code', 'PGRST205', () => {
      assert.equal(isExpertCitationsMissingSchemaError({}), false);
    });
  });

  it('fails closed in getMasterProductExpertCitations and resolveExpertScoreOriginsBatch on 5xx and malformed envelopes', async () => {
    const outageEnvelopes: Array<{ label: string; value: () => unknown }> = [
      {
        label: 'error-less 503',
        value: () => ({ data: [], error: null, status: 503 }),
      },
      {
        label: '503 with PGRST205',
        value: () => ({
          data: null,
          error: { code: 'pgrst205', message: 'table missing' },
          status: 503,
        }),
      },
      {
        label: 'null envelope',
        value: () => null,
      },
      {
        label: 'empty object envelope',
        value: () => ({}),
      },
      {
        label: 'throwing status getter envelope',
        value: () =>
          makeThrowingGetterObject('status', { data: [], error: null }),
      },
    ];

    for (const tc of outageEnvelopes) {
      const client = createEnvelopeMockClient({
        tables: { expert_citations: tc.value },
      });
      await withMockRateClient(client, async () => {
        await assert.rejects(
          () => getMasterProductExpertCitations({ masterProductId: UUID_A }),
          RateDataUnavailableError,
          `getMasterProductExpertCitations must reject on ${tc.label}`
        );
        await assert.rejects(
          () => resolveExpertScoreOriginsBatch({ masterProductIds: [UUID_A] }),
          RateDataUnavailableError,
          `resolveExpertScoreOriginsBatch must reject on ${tc.label}`
        );
      });
    }

    // Legitimate missing-schema code without 5xx degrades cleanly
    const missingClient = createEnvelopeMockClient({
      tables: {
        expert_citations: () => ({
          data: null,
          error: { code: ' pgrst205 ', message: 'table missing' },
        }),
      },
    });
    await withMockRateClient(missingClient, async () => {
      assert.deepEqual(
        await getMasterProductExpertCitations({ masterProductId: UUID_A }),
        []
      );
      const batch = await resolveExpertScoreOriginsBatch({
        masterProductIds: [UUID_A],
      });
      assert.equal(batch.byMasterProductId.size, 0);
    });
  });
});

describe('rate-api social, place photos, direct reviews, and item model outage classifiers (DOS/Rate#4953)', () => {
  it('hardens isMissingProductSocialRpcError and fetchProductSocialSummaryResult', async () => {
    assert.equal(
      isMissingProductSocialRpcError(
        Object.assign(
          new RateDataUnavailableError('social', { message: 'x' }),
          {
            code: 'PGRST202',
          }
        )
      ),
      false
    );
    for (const code of [
      '42883',
      'PGRST202',
      'PGRST205',
      '42P01',
      '42501',
      '404',
    ]) {
      assert.equal(
        isMissingProductSocialRpcError({ code: ` ${code.toLowerCase()} ` }),
        true
      );
      assert.equal(
        isMissingProductSocialRpcError({ code, status: 503 }),
        false
      );
      assert.equal(
        isMissingProductSocialRpcError({ code, status: 0 }, 503),
        false
      );
    }
    assert.equal(
      isMissingProductSocialRpcError(
        makeThrowingGetterObject('status', { code: 'PGRST202' })
      ),
      false
    );
    assert.equal(isMissingProductSocialRpcError(makeRevokedProxy()), false);

    await withProtoPollution('code', 'PGRST202', () => {
      assert.equal(isMissingProductSocialRpcError({}), false);
    });

    const degradedCases: Array<{ label: string; rpc: () => unknown }> = [
      {
        label: 'error-less 503 envelope',
        rpc: () => ({ data: [], error: null, status: 503 }),
      },
      {
        label: '503 with PGRST202',
        rpc: () => ({
          data: null,
          error: { code: 'PGRST202', message: 'missing fn' },
          status: 503,
        }),
      },
      {
        label: '503 with 42501',
        rpc: () => ({
          data: null,
          error: { code: '42501', message: 'denied' },
          status: 503,
        }),
      },
      {
        label: 'null envelope',
        rpc: () => null,
      },
      {
        label: 'empty object envelope',
        rpc: () => ({}),
      },
      {
        label: 'array envelope',
        rpc: () => [],
      },
      {
        label: 'revoked proxy envelope',
        rpc: () => makeRevokedProxy(),
      },
      {
        label: 'throwing status getter envelope',
        rpc: () =>
          makeThrowingGetterObject('status', { data: [], error: null }),
      },
      {
        label: 'thrown RateDataUnavailableError with PGRST202',
        rpc: () => {
          throw Object.assign(
            new RateDataUnavailableError('social', { message: 'outage' }),
            { code: 'PGRST202' }
          );
        },
      },
    ];

    for (const tc of degradedCases) {
      const client = createEnvelopeMockClient({ rpc: tc.rpc });
      await withMockRateClient(client, async () => {
        const res = await fetchProductSocialSummaryResult(UUID_A);
        assert.deepEqual(
          res,
          { summary: null, degraded: true },
          `fetchProductSocialSummaryResult must degrade on ${tc.label}`
        );
      });
    }

    // Offline mock without status field passes cleanly
    await withMockRateClient(
      createEnvelopeMockClient({ rpc: () => ({ data: [], error: null }) }),
      async () => {
        assert.deepEqual(await fetchProductSocialSummaryResult(UUID_A), {
          summary: null,
          degraded: false,
        });
      }
    );

    // Legitimate missing RPC / 42501 fails open cleanly
    for (const code of [' pgrst202 ', ' 42501 ']) {
      await withMockRateClient(
        createEnvelopeMockClient({
          rpc: () => ({ data: null, error: { code, message: 'missing' } }),
        }),
        async () => {
          assert.deepEqual(await fetchProductSocialSummaryResult(UUID_A), {
            summary: null,
            degraded: false,
          });
        }
      );
    }
  });

  it('hardens isMissingPlacePhotosSchemaError and getPlacePhotosSummaryResult', async () => {
    assert.equal(
      isMissingPlacePhotosSchemaError(
        Object.assign(
          new RateDataUnavailableError('place_photos', { message: 'x' }),
          { code: 'PGRST205' }
        )
      ),
      false
    );
    for (const code of ['PGRST205', '42P01', '42501', '404']) {
      assert.equal(
        isMissingPlacePhotosSchemaError({ code: ` ${code.toLowerCase()} ` }),
        true
      );
      assert.equal(
        isMissingPlacePhotosSchemaError({ code, status: 503 }),
        false
      );
      assert.equal(
        isMissingPlacePhotosSchemaError({ code, status: 0 }, 502),
        false
      );
    }
    assert.equal(
      isMissingPlacePhotosSchemaError(
        makeThrowingGetterObject('status', { code: 'PGRST205' })
      ),
      false
    );
    assert.equal(isMissingPlacePhotosSchemaError(makeRevokedProxy()), false);

    const degradedCases: Array<{ label: string; query: () => unknown }> = [
      {
        label: 'error-less 503 envelope',
        query: () => ({ data: [], error: null, status: 503 }),
      },
      {
        label: '503 with PGRST205',
        query: () => ({
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
          status: 503,
        }),
      },
      {
        label: '503 with 42501',
        query: () => ({
          data: null,
          error: { code: '42501', message: 'permission denied' },
          status: 503,
        }),
      },
      {
        label: 'null envelope',
        query: () => null,
      },
      {
        label: 'empty object envelope',
        query: () => ({}),
      },
      {
        label: 'throwing status getter envelope',
        query: () =>
          makeThrowingGetterObject('status', { data: [], error: null }),
      },
      {
        label: 'thrown RateDataUnavailableError',
        query: () => {
          throw Object.assign(
            new RateDataUnavailableError('place_photos', { message: 'outage' }),
            { code: '42P01' }
          );
        },
      },
    ];

    for (const tc of degradedCases) {
      const client = createEnvelopeMockClient({
        tables: { place_photos: tc.query },
      });
      await withMockRateClient(client, async () => {
        const res = await getPlacePhotosSummaryResult(UUID_A);
        assert.deepEqual(
          res,
          { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: true },
          `getPlacePhotosSummaryResult must degrade on ${tc.label}`
        );
      });
    }

    // Offline mock without status field passes cleanly
    await withMockRateClient(
      createEnvelopeMockClient({
        tables: { place_photos: () => ({ data: [], error: null }) },
      }),
      async () => {
        assert.deepEqual(await getPlacePhotosSummaryResult(UUID_A), {
          summary: EMPTY_PLACE_PHOTOS_SUMMARY,
          degraded: false,
        });
      }
    );

    // Legitimate missing table / 42501 fails open cleanly
    for (const code of [' pgrst205 ', ' 42501 ']) {
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: {
            place_photos: () => ({
              data: null,
              error: { code, message: 'missing' },
            }),
          },
        }),
        async () => {
          assert.deepEqual(await getPlacePhotosSummaryResult(UUID_A), {
            summary: EMPTY_PLACE_PHOTOS_SUMMARY,
            degraded: false,
          });
        }
      );
    }
  });

  it('hardens isItemDirectReviewMissingSchemaError, getItemIdForMaster, throwIfItemSchemaMissing, and itemReadError', async () => {
    for (const code of [
      '42883',
      '42P01',
      '42703',
      'PGRST200',
      'PGRST202',
      'PGRST204',
      'PGRST205',
    ]) {
      assert.equal(
        isItemDirectReviewMissingSchemaError({
          code: ` ${code.toLowerCase()} `,
        }),
        true
      );
      assert.equal(
        isItemDirectReviewMissingSchemaError({ code, status: 503 }),
        false
      );
      assert.equal(
        isItemDirectReviewMissingSchemaError({ code, status: 0 }, 504),
        false
      );
    }
    assert.equal(
      isItemDirectReviewMissingSchemaError(
        Object.assign(
          new RateDataUnavailableError('x', { message: 'outage' }),
          {
            code: '42703',
          }
        )
      ),
      false
    );
    assert.equal(
      isItemDirectReviewMissingSchemaError(
        makeThrowingGetterObject('status', { code: '42703' })
      ),
      false
    );

    // 1. getItemIdForMaster (via getMasterProductReviewStarCounts) fails closed on 5xx / malformed
    for (const tc of [
      {
        label: 'error-less 503',
        res: () => ({ data: null, error: null, status: 503 }),
      },
      {
        label: '503 with 42703',
        res: () => ({
          data: null,
          error: { code: ' 42703 ', message: 'column missing' },
          status: 503,
        }),
      },
      {
        label: 'malformed null envelope',
        res: () => null,
      },
    ]) {
      const client = createEnvelopeMockClient({
        tables: {
          products: () => ({ data: [], error: null }),
          master_products: tc.res,
        },
      });
      await withMockRateClient(client, async () => {
        await assert.rejects(
          () => getMasterProductReviewStarCounts(UUID_A),
          RateDataUnavailableError,
          `getItemIdForMaster must throw RateDataUnavailableError on ${tc.label}`
        );
      });
    }

    // Legitimate missing item_id column (lowercase/padded) without 5xx degrades cleanly to zero counts
    await withMockRateClient(
      createEnvelopeMockClient({
        tables: {
          products: () => ({ data: [], error: null }),
          master_products: () => ({
            data: null,
            error: {
              code: ' 42703 ',
              message: 'column item_id does not exist',
            },
          }),
        },
      }),
      async () => {
        const counts = await getMasterProductReviewStarCounts(UUID_A);
        assert.equal(counts.total, 0);
      }
    );

    // 2. throwIfItemSchemaMissing & itemReadError: error-less 503 and 503+PGRST205 throw RateDataUnavailableError
    for (const tc of [
      {
        label: 'error-less 503',
        res: () => ({ data: [], error: null, count: 0, status: 503 }),
      },
      {
        label: '503 with PGRST205',
        res: () => ({
          data: null,
          error: { code: ' pgrst205 ', message: 'table missing' },
          status: 503,
        }),
      },
      {
        label: 'malformed empty envelope',
        res: () => ({}),
      },
    ]) {
      const client = createEnvelopeMockClient({
        tables: {
          items: tc.res,
          master_products: tc.res,
        },
      });
      await withMockRateClient(client, async () => {
        await assert.rejects(
          () => getItemBySlug('apple-iphone-16'),
          RateDataUnavailableError,
          `getItemBySlug (${tc.label})`
        );
        await assert.rejects(
          () => getItemByPreviousSlug('apple-iphone-15'),
          RateDataUnavailableError,
          `getItemByPreviousSlug (${tc.label})`
        );
        await assert.rejects(
          () => getItemVariants(UUID_A),
          RateDataUnavailableError,
          `getItemVariants (${tc.label})`
        );
        await assert.rejects(
          () => countPublishedItems(),
          RateDataUnavailableError,
          `countPublishedItems (${tc.label})`
        );
        await assert.rejects(
          () => listItems({ limit: 10, offset: 0 }),
          RateDataUnavailableError,
          `listItems (${tc.label})`
        );
      });
    }

    // resolveCatalogSlug variant fallback fails closed on error-less 503
    await withMockRateClient(
      createEnvelopeMockClient({
        tables: {
          items: () => ({ data: null, error: null }),
          master_products: () => ({ data: null, error: null, status: 503 }),
        },
      }),
      async () => {
        await assert.rejects(
          () => resolveCatalogSlug('apple-iphone-16-256gb'),
          RateDataUnavailableError
        );
      }
    );

    // Legitimate normalized missing-schema code (without 5xx) throws ItemModelUnavailableError
    await withMockRateClient(
      createEnvelopeMockClient({
        tables: {
          items: () => ({
            data: null,
            error: { code: ' pgrst205 ', message: 'table missing' },
          }),
          master_products: () => ({
            data: null,
            error: { code: ' 42p01 ', message: 'relation missing' },
          }),
        },
      }),
      async () => {
        await assert.rejects(
          () => getItemBySlug('apple-iphone-16'),
          ItemModelUnavailableError
        );
        await assert.rejects(
          () => getItemVariants(UUID_A),
          ItemModelUnavailableError
        );
        await assert.rejects(
          () => countPublishedItems(),
          ItemModelUnavailableError
        );
      }
    );

    // 3. Paged reads (throwIfItemSchemaMissing + fetchAllRows) fail closed on Error instances, 503+PGRST103, and non-array data
    for (const tc of [
      {
        label: 'Error instance error payload',
        res: () => ({
          data: null,
          error: new Error('connection reset by peer'),
        }),
      },
      {
        label: '503 with PGRST103',
        res: () => ({
          data: null,
          error: { code: 'PGRST103', message: 'range' },
          status: 503,
        }),
      },
      {
        label: 'non-array data with null error',
        res: () => ({ data: null, error: null, status: 200 }),
      },
    ]) {
      await withMockRateClient(
        createEnvelopeMockClient({
          tables: { master_products: tc.res },
        }),
        async () => {
          await assert.rejects(
            () => getItemVariants(UUID_A),
            RateDataUnavailableError,
            `getItemVariants must fail closed on ${tc.label}`
          );
        }
      );
    }

    // 4. Listing half of getMasterProductReviewStarCounts fails closed on error-less 503
    let reviewsCalled = false;
    await withMockRateClient(
      createEnvelopeMockClient({
        tables: {
          products: () => ({ data: [{ id: UUID_B }], error: null, count: 1 }),
          master_products: () => ({ data: null, error: null }),
          reviews: () => {
            reviewsCalled = true;
            return { data: [], error: null, status: 503 };
          },
        },
      }),
      async () => {
        await assert.rejects(
          () => getMasterProductReviewStarCounts(UUID_A),
          RateDataUnavailableError,
          'getMasterProductReviewStarCounts listing read must throw on error-less 503'
        );
        assert.equal(reviewsCalled, true);
      }
    );
  });
});

describe('product-origin-profile outage classifiers and non-cacheable 5xx guards (DOS/Rate#4953)', () => {
  it('hardens isOriginSchemaMissingError against RateDataUnavailableError, 5xx, and hostile objects', async () => {
    assert.equal(isOriginSchemaMissingError({ code: ' pgrst205 ' }), true);
    assert.equal(isOriginSchemaMissingError({ code: ' 42p01 ' }), true);
    assert.equal(
      isOriginSchemaMissingError(
        Object.assign(
          new RateDataUnavailableError('origin', { message: 'x' }),
          {
            code: 'PGRST205',
          }
        )
      ),
      false
    );
    assert.equal(
      isOriginSchemaMissingError({
        name: 'RateDataUnavailableError',
        code: '42P01',
      }),
      false
    );
    for (const status of [500, 502, 503, 504, '503']) {
      assert.equal(
        isOriginSchemaMissingError({ code: 'PGRST205', status }),
        false
      );
      assert.equal(
        isOriginSchemaMissingError({ code: '42P01', status: 0 }, status),
        false
      );
      assert.equal(
        isOriginSchemaMissingError({
          status,
          message: 'relation "rate.product_origin_profiles" does not exist',
        }),
        false
      );
    }
    assert.equal(isOriginSchemaMissingError(makeRevokedProxy()), false);
    assert.equal(
      isOriginSchemaMissingError(
        makeThrowingGetterObject('status', { code: 'PGRST205' })
      ),
      false
    );
    assert.equal(
      isOriginSchemaMissingError(
        makeThrowingGetterObject('name', { code: 'PGRST205' })
      ),
      false
    );
    await withProtoPollution('code', 'PGRST205', () => {
      assert.equal(isOriginSchemaMissingError({}), false);
    });
  });

  it('marks error-less 503 and malformed envelopes non-cacheable and degraded across all 4 origin tables', async () => {
    const tables = [
      'product_identifiers',
      'product_certifications',
      'product_attestations',
      'product_origin_profiles',
    ] as const;

    const badEnvelopes: Array<{ label: string; value: () => unknown }> = [
      {
        label: 'error-less 503',
        value: () => ({ data: [], error: null, status: 503 }),
      },
      {
        label: '503 with PGRST205',
        value: () => ({
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
          status: 503,
        }),
      },
      {
        label: 'null envelope',
        value: () => null,
      },
      {
        label: 'empty object envelope',
        value: () => ({}),
      },
      {
        label: 'non-array data with null error',
        value: () => ({ data: null, error: null, status: 200 }),
      },
      {
        label: 'throwing status getter envelope',
        value: () =>
          makeThrowingGetterObject('status', { data: [], error: null }),
      },
    ];

    for (const targetTable of tables) {
      for (const tc of badEnvelopes) {
        resetOriginSchemaCacheForTests();
        const client = createEnvelopeMockClient({
          tables: {
            [targetTable]: tc.value,
          },
        });

        // 1. Direct client path reports degraded: true
        const direct = await getProductOriginProfileResult({
          masterProductId: UUID_A,
          itemId: UUID_B,
          client,
        });
        assert.equal(
          direct.degraded,
          true,
          `${targetTable} (${tc.label}) must report degraded=true`
        );

        // 2. Cached Data Cache path must throw inside cacheWrapper (never cache degraded null/empty)
        resetOriginSchemaCacheForTests();
        let cacheAttemptRejected = false;
        let cachedValueStored = false;
        await withMockRateClient(client, async () => {
          const cachedRes = await getProductOriginProfileResult({
            masterProductId: UUID_A,
            itemId: UUID_B,
            cacheWrapper: ((fn: (...args: unknown[]) => Promise<unknown>) =>
              async (...args: unknown[]) => {
                try {
                  const val = await fn(...args);
                  cachedValueStored = true;
                  return val;
                } catch (err) {
                  cacheAttemptRejected = true;
                  throw err;
                }
              }) as never,
          });
          assert.equal(
            cachedRes.degraded,
            true,
            `cached ${targetTable} (${tc.label}) must return degraded=true`
          );
          assert.equal(
            cacheAttemptRejected,
            true,
            `cached ${targetTable} (${tc.label}) must reject inside cacheWrapper`
          );
          assert.equal(
            cachedValueStored,
            false,
            `cached ${targetTable} (${tc.label}) must never store fallback in Data Cache`
          );
        });
      }
    }

    // 3. Offline mocks without status field stay healthy & cacheable
    resetOriginSchemaCacheForTests();
    const healthyClient = createEnvelopeMockClient({});
    let healthyCached = false;
    await withMockRateClient(healthyClient, async () => {
      const res = await getProductOriginProfileResult({
        masterProductId: UUID_A,
        cacheWrapper: ((fn: (...args: unknown[]) => Promise<unknown>) =>
          async (...args: unknown[]) => {
            const val = await fn(...args);
            healthyCached = true;
            return val;
          }) as never,
      });
      assert.equal(res.degraded, false);
      assert.equal(res.profile.schemaReady, true);
      assert.equal(healthyCached, true);
    });
  });

  it('lookupMasterProductByGtin fails closed on 503+PGRST205 without poisoning origin missing-schema TTL cache', async () => {
    const validEan13 = '8934563138165';

    // 1. product_identifiers 503 with PGRST205 must reject and NOT arm 60s missing-schema TTL
    resetOriginSchemaCacheForTests();
    await assert.rejects(
      () =>
        lookupMasterProductByGtin(validEan13, {
          client: createEnvelopeMockClient({
            tables: {
              product_identifiers: () => ({
                data: null,
                error: { code: 'PGRST205', message: 'table missing' },
                status: 503,
              }),
            },
          }),
        }),
      RateDataUnavailableError
    );

    // Verify the 60s missing-schema TTL was NOT poisoned
    const afterIdOutage = await getProductOriginProfileResult({
      masterProductId: UUID_A,
      client: createEnvelopeMockClient({}),
    });
    assert.equal(afterIdOutage.degraded, false);
    assert.equal(afterIdOutage.profile.schemaReady, true);

    // 2. master_products 503 with PGRST205 must reject and NOT arm 60s missing-schema TTL
    resetOriginSchemaCacheForTests();
    await assert.rejects(
      () =>
        lookupMasterProductByGtin(validEan13, {
          client: createEnvelopeMockClient({
            tables: {
              product_identifiers: () => ({
                data: [
                  {
                    id: UUID_B,
                    master_product_id: UUID_A,
                    item_id: null,
                    identifier_type: 'ean13',
                    identifier_value: validEan13,
                    normalized_value: validEan13,
                    market_code: null,
                    gs1_prefix_country: 'VN',
                    country_of_origin: 'VN',
                    authorized_distributor: null,
                    provenance: 'brand_official',
                    source_url: null,
                    verified_at: null,
                    created_at: '2026-12-01T00:00:00Z',
                  },
                ],
                error: null,
              }),
              master_products: () => ({
                data: null,
                error: { code: 'PGRST205', message: 'table missing' },
                status: 503,
              }),
            },
          }),
        }),
      RateDataUnavailableError
    );

    const afterMpOutage = await getProductOriginProfileResult({
      masterProductId: UUID_A,
      client: createEnvelopeMockClient({}),
    });
    assert.equal(afterMpOutage.degraded, false);
    assert.equal(afterMpOutage.profile.schemaReady, true);

    // 3. Error-less 503 on optional certifications marks lookup non-cacheable via onCacheability(false)
    resetOriginSchemaCacheForTests();
    let reportedCacheable: boolean | null = null;
    const lookupRes = await lookupMasterProductByGtin(validEan13, {
      onCacheability: (cacheable) => {
        reportedCacheable = cacheable;
      },
      client: createEnvelopeMockClient({
        tables: {
          product_identifiers: () => ({
            data: [
              {
                id: UUID_B,
                master_product_id: UUID_A,
                item_id: null,
                identifier_type: 'ean13',
                identifier_value: validEan13,
                normalized_value: validEan13,
                market_code: null,
                gs1_prefix_country: 'VN',
                country_of_origin: 'VN',
                authorized_distributor: null,
                provenance: 'brand_official',
                source_url: null,
                verified_at: null,
                created_at: '2026-12-01T00:00:00Z',
              },
            ],
            error: null,
          }),
          master_products: () => ({
            data: [
              {
                id: UUID_A,
                slug: 'test-product',
                name: 'Test Product',
                brand: 'TestBrand',
                model: 'M1',
                category_id: null,
                status: 'published',
                thumbnail: null,
                images: [],
                rating_score: 4.5,
                user_rating_weighted: 4.5,
                average_rating: 4.5,
                expert_rating: null,
                total_reviews: 10,
                authentic_review_count: 10,
                min_price: 100000,
                merchant_count: 1,
                metadata: {},
                specifications: { category_slug: 'smartphones' },
              },
            ],
            error: null,
          }),
          product_certifications: () => ({
            data: [],
            error: null,
            status: 503,
          }),
        },
      }),
    });
    assert.ok(lookupRes);
    assert.equal(lookupRes.matched, true);
    assert.equal(reportedCacheable, false);
  });
});
