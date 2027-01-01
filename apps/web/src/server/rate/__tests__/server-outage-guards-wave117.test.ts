import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RateDataUnavailableError,
  type MerchantOffer,
  type RateSchemaClient,
} from '@/lib/rate-api';
import {
  getMerchantBusinessClaimStatus,
  readMerchantBusinessClaimUncached,
} from '../business-claim';
import { listApiItems, resolveListingItemContext } from '../item-api';
import {
  resolveVersusPlanResult,
  type ItemCompareClient,
} from '../item-compare';
import { getCachedCategorySlugById, resolveItemRoute } from '../item-route';
import {
  isMissingHighlightReviewSchemaError,
  normalizeHighlightPagedDbResponse,
  queryMasterProductPriceHistoryWindow,
  queryMasterProductReviewHighlights,
} from '../mcp-insights';
import {
  getMasterProductPoints,
  type ProductPointsDeps,
} from '../product-points';
import {
  getRewardsHubSummary,
  isMissingRelationError,
  type RewardsQueryBuilder,
  type RewardsQueryResult,
  type RewardsSchemaReader,
} from '../rewards-hub';

const MASTER_ID = '11111111-1111-4111-8111-111111110117';
const ITEM_ID = '22222222-2222-4222-8222-222222220117';
const MERCHANT_ID = '33333333-3333-4333-8333-333333330117';
const CAT_ID = '44444444-4444-4444-8444-444444440117';

function makeValidPointRow(id: string): Record<string, unknown> {
  return {
    id,
    master_id: MASTER_ID,
    criterion_key: 'battery',
    kind: 'pro',
    label: 'Pin dung lau ca ngay',
    support: 1.5,
    reviewer_count: 3,
    has_expert: false,
    first_seen: '2026-11-01T00:00:00Z',
    last_seen: '2026-11-02T00:00:00Z',
    method: 'ai',
    updated_at: '2026-11-03T00:00:00Z',
  };
}

function makeChainClient(
  handler: (
    table: string,
    terminal: 'range' | 'maybeSingle' | 'limit' | 'select'
  ) => unknown
): { from: (table: string) => unknown } {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: (cols?: string) => {
          if (table === 'categories' && cols === 'id, slug') {
            return Promise.resolve(handler(table, 'select'));
          }
          return builder;
        },
        eq: () => builder,
        in: () => builder,
        is: () => builder,
        not: () => builder,
        filter: () => builder,
        lte: () => builder,
        gte: () => builder,
        gt: () => builder,
        or: () => builder,
        contains: () => builder,
        order: () => builder,
        limit: () => Promise.resolve(handler(table, 'limit')),
        range: () => Promise.resolve(handler(table, 'range')),
        maybeSingle: () => Promise.resolve(handler(table, 'maybeSingle')),
      };
      return builder;
    },
  };
}

describe('mcp-insights highlight outage guards (DOS/Rate#4954)', () => {
  it('enforces RateDataUnavailableError, status >= 500 precedence, and case/whitespace normalization', () => {
    assert.equal(
      isMissingHighlightReviewSchemaError(
        new RateDataUnavailableError('reviews', { message: 'outage' })
      ),
      false
    );
    assert.equal(
      isMissingHighlightReviewSchemaError({
        name: 'RateDataUnavailableError',
        code: '42P01',
      }),
      false
    );
    assert.equal(
      isMissingHighlightReviewSchemaError({ code: '42703', status: 503 }),
      false
    );
    assert.equal(
      isMissingHighlightReviewSchemaError({ code: 'PGRST205' }, 503),
      false
    );
    assert.equal(
      isMissingHighlightReviewSchemaError({ code: '42P01' }, 500),
      false
    );
    assert.equal(
      isMissingHighlightReviewSchemaError({ code: 'PGRST002', status: 503 }),
      false
    );
    assert.equal(isMissingHighlightReviewSchemaError({ code: '26000' }), false);
    assert.equal(
      isMissingHighlightReviewSchemaError({ code: ' 42p01 ' }, 400),
      true
    );
    assert.equal(
      isMissingHighlightReviewSchemaError({ code: ' pgrst205 ' }),
      true
    );
  });

  it('surfaces errors on malformed non-record envelopes and error-less 5xx in normalizeHighlightPagedDbResponse', () => {
    for (const badEnvelope of [
      null,
      undefined,
      '<html>503</html>',
      [],
      Object.create({ data: [] }),
    ]) {
      const normalized = normalizeHighlightPagedDbResponse(badEnvelope, {
        ignoreMissingSchema: true,
      });
      assert.equal(normalized.data, null);
      assert.ok(normalized.error, 'malformed envelope must return error');
    }

    for (const status of [500, 502, 503, 504]) {
      const errorless = normalizeHighlightPagedDbResponse(
        { data: null, error: null, status },
        { ignoreMissingSchema: true }
      );
      assert.equal(errorless.data, null);
      assert.ok(errorless.error, `error-less HTTP ${status} must return error`);
      assert.equal(errorless.error?.code, `HTTP_${status}`);
    }

    const codeWith503 = normalizeHighlightPagedDbResponse(
      {
        data: null,
        error: { code: '42703', message: 'column missing' },
        status: 503,
      },
      { ignoreMissingSchema: true }
    );
    assert.equal(codeWith503.data, null);
    assert.ok(codeWith503.error, '503 must override 42703 missing-schema code');

    const pgrst103With503 = normalizeHighlightPagedDbResponse({
      data: null,
      error: { code: 'PGRST103', message: 'upstream 503' },
      status: 503,
    });
    assert.equal(pgrst103With503.data, null);
    assert.equal(pgrst103With503.error?.code, 'HTTP_503');

    const legitimateMissing = normalizeHighlightPagedDbResponse(
      {
        data: null,
        error: { code: ' 42703 ', message: 'column missing' },
        status: 400,
      },
      { ignoreMissingSchema: true }
    );
    assert.deepEqual(legitimateMissing, { data: [], error: null, count: 0 });

    const offlineNoStatus = normalizeHighlightPagedDbResponse({
      data: [{ id: 'rev-1' }],
      error: null,
      count: 1,
    });
    assert.equal(offlineNoStatus.error, null);
    assert.equal(offlineNoStatus.data?.length, 1);
  });

  it('throws RateDataUnavailableError from queryMasterProductReviewHighlights on error-less 503 and malformed envelopes', async () => {
    const errorless503ReviewsClient = makeChainClient((table) => {
      if (table === 'master_products') {
        return { data: { item_id: ITEM_ID }, error: null, status: 200 };
      }
      return { data: null, error: null, status: 503 };
    }) as unknown as Pick<RateSchemaClient, 'from'>;

    await assert.rejects(
      () =>
        queryMasterProductReviewHighlights(
          MASTER_ID,
          null,
          errorless503ReviewsClient
        ),
      RateDataUnavailableError
    );

    const malformedMasterClient = makeChainClient((table) => {
      if (table === 'master_products') return null;
      return { data: [], error: null, count: 0 };
    }) as unknown as Pick<RateSchemaClient, 'from'>;

    await assert.rejects(
      () =>
        queryMasterProductReviewHighlights(
          MASTER_ID,
          null,
          malformedMasterClient
        ),
      RateDataUnavailableError
    );

    const master503WithCodeClient = makeChainClient((table) => {
      if (table === 'master_products') {
        return {
          data: null,
          error: { code: '42703', message: 'outage' },
          status: 503,
        };
      }
      return { data: [], error: null, count: 0 };
    }) as unknown as Pick<RateSchemaClient, 'from'>;

    await assert.rejects(
      () =>
        queryMasterProductReviewHighlights(
          MASTER_ID,
          null,
          master503WithCodeClient
        ),
      RateDataUnavailableError
    );
  });

  it('guards queryMasterProductPriceHistoryWindow against error-less 503/malformed envelopes while allowing 416 PGRST103 end-of-range', async () => {
    const sampleOffer = {
      id: 'offer-1',
      platform: 'shopee',
      title: 'Sample Phone',
      price_current: 20_000_000,
      price_original: 22_000_000,
      currency: 'VND',
      stock: 5,
      rating_star: 4.8,
      rating_count: 10,
      url: 'https://shopee.vn/item-1',
      availability: 'in_stock',
      observed_at: '2026-12-20T00:00:00Z',
      merchant: null,
    } as unknown as MerchantOffer;

    const makePriceHistoryClient = (
      handler: (range: [number, number] | null) => unknown
    ): Pick<RateSchemaClient, 'from'> =>
      ({
        from: () => {
          const b: Record<string, unknown> = {
            select: () => b,
            in: () => b,
            gte: () => b,
            lte: () => b,
            gt: () => b,
            order: () => b,
            limit: () => Promise.resolve(handler(null)),
            range: (from: number, to: number) =>
              Promise.resolve(handler([from, to])),
          };
          return b;
        },
      }) as unknown as Pick<RateSchemaClient, 'from'>;

    // 1. Error-less 503 on price_history throws RateDataUnavailableError
    await assert.rejects(
      () =>
        queryMasterProductPriceHistoryWindow(
          MASTER_ID,
          [sampleOffer],
          '2026-12-01T00:00:00Z',
          '2026-12-21T00:00:00Z',
          makePriceHistoryClient(() => ({
            data: null,
            error: null,
            status: 503,
          }))
        ),
      RateDataUnavailableError
    );

    // 2. Malformed non-record envelope throws RateDataUnavailableError
    await assert.rejects(
      () =>
        queryMasterProductPriceHistoryWindow(
          MASTER_ID,
          [sampleOffer],
          '2026-12-01T00:00:00Z',
          '2026-12-21T00:00:00Z',
          makePriceHistoryClient(() => null)
        ),
      RateDataUnavailableError
    );

    // 3. Legitimate PostgREST 416 PGRST103 on overflow probe (from === chunkCap >= 1) ends pagination cleanly
    const row1 = {
      id: 'ph-1',
      product_id: 'offer-1',
      price: 20_000_000,
      price_original: 22_000_000,
      recorded_at: '2026-12-19T00:00:00Z',
      source: 'crawl',
    };
    const pgrst103Client = makePriceHistoryClient((range) => {
      if (range === null) {
        return { data: [row1], error: null, status: 200 };
      }
      if (range[0] === 0) {
        // Exact 1 row without count so fetchAllRows probes overflow at from === 1
        return { data: [row1], error: null, status: 200 };
      }
      return {
        data: null,
        error: { code: 'PGRST103', message: 'Requested range not satisfiable' },
        status: 416,
      };
    });
    const windowRes = await queryMasterProductPriceHistoryWindow(
      MASTER_ID,
      [sampleOffer],
      '2026-12-01T00:00:00Z',
      '2026-12-21T00:00:00Z',
      pgrst103Client,
      1
    );
    assert.equal(windowRes.points.length, 1);
    assert.equal(windowRes.windowTruncated, false);

    // 4. PGRST103 paired with HTTP 503 on overflow probe must NOT end pagination cleanly
    const pgrst103With503Client = makePriceHistoryClient((range) => {
      if (range === null) {
        return { data: [row1], error: null, status: 200 };
      }
      if (range[0] === 0) {
        return { data: [row1], error: null, status: 200 };
      }
      return {
        data: null,
        error: { code: 'PGRST103', message: 'gateway error' },
        status: 503,
      };
    });
    await assert.rejects(
      () =>
        queryMasterProductPriceHistoryWindow(
          MASTER_ID,
          [sampleOffer],
          '2026-12-01T00:00:00Z',
          '2026-12-21T00:00:00Z',
          pgrst103With503Client,
          1
        ),
      RateDataUnavailableError
    );
  });
});

describe('business-claim 5xx and malformed envelope guards (DOS/Rate#4954)', () => {
  it('throws RateDataUnavailableError from uncached reader on error-less 5xx and malformed envelopes', async () => {
    const claimId = '71487148-7148-4148-8148-714871487148';
    const validAdmin = makeChainClient(() => ({
      data: [
        {
          id: claimId,
          status: 'verified',
          verified_at: '2026-12-19T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
        },
      ],
      error: null,
    }));

    for (const badRes of [
      null,
      undefined,
      '<html>503</html>',
      [],
      { data: null, error: null, status: 503 },
      { data: [], error: null, status: 502 },
      { data: null, error: null, status: 200 },
      { data: 'not-array', error: null },
    ]) {
      const client = makeChainClient(() => badRes);
      await assert.rejects(
        () =>
          readMerchantBusinessClaimUncached(MERCHANT_ID, {
            adminClient: validAdmin,
            client,
          }),
        RateDataUnavailableError
      );
    }

    const unclaimedClient = makeChainClient(() => ({
      data: [],
      error: null,
    }));
    assert.equal(
      await readMerchantBusinessClaimUncached(MERCHANT_ID, {
        adminClient: unclaimedClient,
        client: unclaimedClient,
      }),
      null
    );

    const claimedClient = makeChainClient(() => ({
      data: [
        {
          claim_id: claimId,
          status: 'active',
          tier: 'enterprise',
          verified_badge: true,
          updated_at: '2026-12-20T00:00:00Z',
        },
      ],
      error: null,
    }));
    assert.deepEqual(
      await readMerchantBusinessClaimUncached(MERCHANT_ID, {
        adminClient: validAdmin,
        client: claimedClient,
      }),
      {
        claimed: true,
        tier: 'enterprise',
        updatedAt: '2026-12-20T00:00:00Z',
      }
    );

    // Invalid merchant UUID still fails open cleanly
    assert.equal(await getMerchantBusinessClaimStatus('not-a-uuid'), null);
  });
});

describe('product-points 5xx and malformed envelope guards (DOS/Rate#4954)', () => {
  it('throws RateDataUnavailableError on error-less 5xx, malformed envelopes, and 503+missing-schema code', async () => {
    for (const badRes of [
      null,
      undefined,
      'bad',
      [],
      { data: null, error: null, status: 503 },
      { data: [], error: null, status: 502 },
    ]) {
      const client = makeChainClient(() => badRes) as unknown as NonNullable<
        ProductPointsDeps['client']
      >;
      await assert.rejects(
        () =>
          getMasterProductPoints(MASTER_ID, 'smartphones', null, { client }),
        RateDataUnavailableError
      );
    }

    // 503 paired with 42703 on master_products or item-direct reviews must NOT be ignored
    const master503CodeClient = makeChainClient((table) => {
      if (table === 'product_points') {
        return { data: [makeValidPointRow('pt-1')], error: null, count: 1 };
      }
      if (table === 'master_products') {
        return {
          data: null,
          error: { code: '42703', message: 'column missing' },
          status: 503,
        };
      }
      return { data: [], error: null, count: 0 };
    }) as unknown as NonNullable<ProductPointsDeps['client']>;

    await assert.rejects(
      () =>
        getMasterProductPoints(MASTER_ID, 'smartphones', null, {
          client: master503CodeClient,
        }),
      RateDataUnavailableError
    );

    const itemDirectErrorless503Client = makeChainClient((table, terminal) => {
      if (table === 'product_points') {
        return { data: [makeValidPointRow('pt-1')], error: null, count: 1 };
      }
      if (table === 'reviews' && terminal === 'range') {
        return { data: null, error: null, status: 503 };
      }
      return { data: [], error: null, count: 0 };
    }) as unknown as NonNullable<ProductPointsDeps['client']>;

    await assert.rejects(
      () =>
        getMasterProductPoints(MASTER_ID, 'smartphones', ITEM_ID, {
          client: itemDirectErrorless503Client,
        }),
      RateDataUnavailableError
    );
  });
});

describe('rewards-hub outage and schema-cache guards (DOS/Rate#4954)', () => {
  it('hardens isMissingRelationError with 5xx precedence, RateDataUnavailableError, and tight schema-cache phrasing', () => {
    assert.equal(
      isMissingRelationError(
        new RateDataUnavailableError('reward_epochs', { message: 'outage' })
      ),
      false
    );
    assert.equal(
      isMissingRelationError({ code: 'PGRST205', status: 503 }),
      false
    );
    assert.equal(isMissingRelationError({ code: '42P01' }, 503), false);
    assert.equal(isMissingRelationError({ code: '404', status: 502 }), false);
    assert.equal(isMissingRelationError({ code: 'PGRST002' }), false);
    assert.equal(isMissingRelationError({ code: '26000' }), false);
    assert.equal(
      isMissingRelationError({
        message: 'Failed to reload from the schema cache',
      }),
      false
    );
    assert.equal(
      isMissingRelationError({
        message: 'Temporary error in the schema cache',
      }),
      false
    );
    assert.equal(
      isMissingRelationError({
        message: 'Could not query the database for the schema cache. Retrying.',
      }),
      false
    );
    assert.equal(
      isMissingRelationError({
        message:
          'Could not find the table rate.reward_epochs in the schema cache',
      }),
      true
    );
    assert.equal(
      isMissingRelationError({
        message: 'Could not find the relation "reward_epochs" in schema cache',
      }),
      true
    );
    assert.equal(isMissingRelationError({ code: ' 42p01 ' }), true);
    assert.equal(isMissingRelationError({ status: 404 }), true);
  });

  it('marks degraded on error-less 503, 503+PGRST205, and malformed envelopes without setting liveSchema', async () => {
    const makeReader = (
      handler: (table: string) => unknown
    ): RewardsSchemaReader => ({
      from(table: string): RewardsQueryBuilder {
        const b: RewardsQueryBuilder = {
          select: () => b,
          eq: () => b,
          order: () => b,
          limit: () => Promise.resolve(handler(table) as RewardsQueryResult),
        };
        return b;
      },
    });

    const errorless503Summary = await getRewardsHubSummary({
      publicClient: makeReader(() => ({ data: [], error: null, status: 503 })),
      userId: null,
    });
    assert.equal(errorless503Summary.degraded, true);
    assert.equal(errorless503Summary.epochDegraded, true);
    assert.equal(errorless503Summary.questsDegraded, true);
    assert.equal(errorless503Summary.liveSchema, false);

    const code503Summary = await getRewardsHubSummary({
      publicClient: makeReader(() => ({
        data: null,
        error: { code: 'PGRST205', message: 'table missing' },
        status: 503,
      })),
      userId: null,
    });
    assert.equal(code503Summary.degraded, true);
    assert.equal(code503Summary.liveSchema, false);

    const malformedSummary = await getRewardsHubSummary({
      publicClient: makeReader(() => null),
      userId: null,
    });
    assert.equal(malformedSummary.degraded, true);
    assert.equal(malformedSummary.liveSchema, false);

    // Non-plain envelopes (Object.create, Date, Map, revoked Proxy) must fail degraded, never liveSchema: true
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const nonPlain of [
      Object.create({ data: [], error: null }),
      new Date(),
      new Map(),
      revoked.proxy,
    ]) {
      const nonPlainSummary = await getRewardsHubSummary({
        publicClient: makeReader(() => nonPlain),
        userId: null,
      });
      assert.equal(nonPlainSummary.degraded, true);
      assert.equal(nonPlainSummary.liveSchema, false);
    }

    // Null-prototype valid envelope works cleanly
    const nullProtoEnvelope = Object.assign(Object.create(null), {
      data: [],
      error: null,
    });
    const nullProtoSummary = await getRewardsHubSummary({
      publicClient: makeReader(() => nullProtoEnvelope),
      userId: null,
    });
    assert.equal(nullProtoSummary.degraded, false);
    assert.equal(nullProtoSummary.liveSchema, true);
  });
});

describe('item-compare, item-api, and item-route 5xx guards (DOS/Rate#4954)', () => {
  it('item-compare fails closed with degraded:true on error-less 503, malformed envelopes, and 503+PGRST205', async () => {
    for (const badRes of [
      null,
      undefined,
      '503',
      [],
      { data: null, error: null, status: 503 },
      {
        data: null,
        error: { code: 'PGRST205', message: 'missing' },
        status: 503,
      },
      { data: null, error: { code: '42P01', status: 502, message: 'outage' } },
    ]) {
      const client = makeChainClient(() => badRes) as ItemCompareClient;
      const result = await resolveVersusPlanResult(
        'apple-iphone-16',
        'samsung-galaxy-s25',
        { client }
      );
      assert.equal(result.degraded, true);
      assert.equal(result.itemModelActive, true);
      assert.equal(result.plan, null);
    }

    // Lowercase/padded missing-schema code without 5xx still classifies as ItemModelUnavailableError
    const missingSchemaClient = makeChainClient(() => ({
      data: null,
      error: { code: ' pgrst205 ', message: 'table missing' },
      status: 404,
    })) as ItemCompareClient;
    const missingResult = await resolveVersusPlanResult(
      'apple-iphone-16',
      'samsung-galaxy-s25',
      { client: missingSchemaClient }
    );
    assert.equal(missingResult.itemModelActive, false);
    assert.equal(missingResult.degraded, false);
    assert.equal(missingResult.plan, null);
  });

  it('item-api fails closed on error-less 503 and 503+missing-schema code while normalizing valid missing codes', async () => {
    for (const badRes of [
      { data: null, error: null, status: 503 },
      { data: [], error: null, status: 502 },
      { data: null, error: { code: '42703', message: 'missing' }, status: 503 },
      {
        data: null,
        error: { code: 'PGRST205', status: 503, message: 'outage' },
      },
      null,
    ]) {
      const client = makeChainClient(() => badRes) as unknown as NonNullable<
        Parameters<typeof resolveListingItemContext>[2]
      >['client'];
      await assert.rejects(
        () => resolveListingItemContext(['p-1'], 'shopee', { client }),
        RateDataUnavailableError
      );
    }

    const paddedMissingClient = makeChainClient(() => ({
      data: null,
      error: { code: ' 42703 ', message: 'column item_id missing' },
      status: 400,
    })) as unknown as NonNullable<
      Parameters<typeof resolveListingItemContext>[2]
    >['client'];
    assert.equal(
      await resolveListingItemContext(['p-1'], 'shopee', {
        client: paddedMissingClient,
      }),
      null
    );

    const cat503Client = makeChainClient(() => ({
      data: null,
      error: null,
      status: 503,
    })) as unknown as NonNullable<Parameters<typeof listApiItems>[2]>['client'];
    await assert.rejects(
      () =>
        listApiItems(
          'smartphones',
          { limit: 10, offset: 0 },
          { client: cat503Client }
        ),
      RateDataUnavailableError
    );
  });

  it('item-route throws RateDataUnavailableError on error-less 503 and malformed envelopes', async () => {
    for (const badRes of [
      null,
      [],
      { data: null, error: null, status: 503 },
      { data: [], error: null, status: 502 },
    ]) {
      const client = makeChainClient(() => badRes) as unknown as NonNullable<
        Parameters<typeof getCachedCategorySlugById>[0]
      >['client'];
      await assert.rejects(
        () => getCachedCategorySlugById({ client }),
        RateDataUnavailableError
      );
    }

    // Uncached category fallback in resolveItemRoute must also throw on error-less 503
    const fallback503Client = makeChainClient((_table, terminal) => {
      if (terminal === 'select') {
        return { data: [], error: null, status: 200 };
      }
      return { data: null, error: null, status: 503 };
    }) as unknown as NonNullable<
      Parameters<typeof resolveItemRoute>[1]
    >['client'];

    await assert.rejects(
      () =>
        resolveItemRoute(
          { slug: 'apple-iphone-16', categoryBasePath: '/smartphones' },
          {
            client: fallback503Client,
            resolveCatalogSlug: async () => ({
              kind: 'item',
              item: {
                id: ITEM_ID,
                item_key: 'apple:iphone-16',
                slug: 'apple-iphone-16',
                name: 'Apple iPhone 16',
                brand: 'Apple',
                model: 'iPhone 16',
                category_id: CAT_ID,
                default_variant_id: null,
                min_price: 20_000_000,
                max_price: 25_000_000,
                price_variant_count: 1,
                merchant_count: 2,
                listing_count: 2,
                unknown_variant_listing_count: 0,
                updated_at: null,
              },
              variant: null,
            }),
            getItemVariants: async () => [],
          }
        ),
      RateDataUnavailableError
    );
  });
});
