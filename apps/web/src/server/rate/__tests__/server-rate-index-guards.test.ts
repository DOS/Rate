import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';

Object.assign(globalThis, { AsyncLocalStorage });

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

interface CapturedFetchCall {
  url: string;
}

const capturedFetches: CapturedFetchCall[] = [];

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  capturedFetches.push({ url });
  return new Response(JSON.stringify([]), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'content-range': '0-0/*',
    },
  });
}) as typeof fetch;

type ServerRateModule = typeof import('../index');
let serverRate!: ServerRateModule;

const DISALLOWED_TOKENS = [
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'null',
  'undefined',
  'nan',
  'NaN',
  'none',
  'infinity',
  '-infinity',
  'true',
  'false',
  '0',
  '0000',
  '.',
  '..',
  '.leading',
  'trailing.',
  'mid..dot',
  '---',
  '___',
] as const;

function makeNullProto<T extends Record<string, unknown>>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

function makeHostileToString(): string {
  return {
    toString() {
      throw new Error('hostile toString coerced');
    },
    valueOf() {
      throw new Error('hostile valueOf coerced');
    },
  } as unknown as string;
}

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayProps: Record<number, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const savedObjectDescs = new Map<string, PropertyDescriptor | undefined>();
  const savedArrayDescs = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [key, value] of Object.entries(objectProps)) {
      savedObjectDescs.set(
        key,
        Object.getOwnPropertyDescriptor(Object.prototype, key)
      );
      Object.defineProperty(Object.prototype, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    for (const [indexKey, value] of Object.entries(arrayProps)) {
      savedArrayDescs.set(
        indexKey,
        Object.getOwnPropertyDescriptor(Array.prototype, indexKey)
      );
      Object.defineProperty(Array.prototype, indexKey, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    await fn();
  } finally {
    for (const [key, desc] of savedObjectDescs.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    for (const [indexKey, desc] of savedArrayDescs.entries()) {
      if (desc) {
        Object.defineProperty(Array.prototype, indexKey, desc);
      } else {
        delete (Array.prototype as unknown as Record<string, unknown>)[
          indexKey
        ];
      }
    }
  }
}

interface CapturedCacheCall {
  invocationKey: string;
  revalidate: unknown;
  tags: unknown;
}

async function withStubIncrementalCache(
  fn: (captured: CapturedCacheCall[]) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previous = globalRecord.__incrementalCache;
  const captured: CapturedCacheCall[] = [];
  const store = new Map<string, unknown>();

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(
      cacheKey: string,
      ctx: { revalidate?: unknown; tags?: unknown }
    ): Promise<unknown> {
      captured.push({
        invocationKey: cacheKey,
        revalidate: ctx?.revalidate,
        tags: ctx?.tags,
      });
      if (!store.has(cacheKey)) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: {
            body: JSON.stringify(store.get(cacheKey)),
          },
        },
      };
    },
    async set(cacheKey: string, data: { body?: string }): Promise<void> {
      if (typeof data?.body === 'string') {
        store.set(cacheKey, JSON.parse(data.body));
      }
    },
  };

  try {
    await fn(captured);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = previous;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
}

function testSanitizers(): void {
  const {
    sanitizeCachedEntityId,
    sanitizeCachedProductSlug,
    sanitizeCachedCompareSlugsCsv,
    sanitizeCachedInspectQuery,
    normalizeCachedFacetCategory,
  } = serverRate;

  const nonStrings: unknown[] = [
    null,
    undefined,
    123,
    0,
    true,
    false,
    ['iphone-16'],
    { slug: 'iphone-16' },
    Object.create(null),
    new Date(),
    new Map(),
    makeHostileToString(),
  ];

  for (const bad of nonStrings) {
    assert.equal(sanitizeCachedEntityId(bad), '');
    assert.equal(sanitizeCachedProductSlug(bad), '');
    assert.equal(sanitizeCachedCompareSlugsCsv(bad), '');
    assert.equal(sanitizeCachedInspectQuery(bad), '');
    assert.equal(normalizeCachedFacetCategory(bad as string), 'smartphones');
  }

  for (const token of DISALLOWED_TOKENS) {
    assert.equal(
      sanitizeCachedEntityId(token),
      '',
      `sanitizeCachedEntityId(${token}) must be empty`
    );
    assert.equal(
      sanitizeCachedProductSlug(token),
      '',
      `sanitizeCachedProductSlug(${token}) must be empty`
    );
  }

  for (const protoToken of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'null',
    'undefined',
    'NaN',
    'none',
    'Infinity',
    '-Infinity',
    'true',
    'false',
  ]) {
    assert.equal(sanitizeCachedInspectQuery(protoToken), '');
    assert.equal(normalizeCachedFacetCategory(protoToken), 'all');
  }

  // Control characters and maxLen edge cases (NaN, Infinity, negative, 0).
  assert.equal(
    sanitizeCachedEntityId('  \u0000\u0007entity-123\u001f  '),
    'entity-123'
  );
  assert.equal(sanitizeCachedEntityId('a'.repeat(200), Number.NaN).length, 128);
  assert.equal(
    sanitizeCachedEntityId('a'.repeat(200), Number.POSITIVE_INFINITY).length,
    128
  );
  assert.equal(sanitizeCachedEntityId('a'.repeat(200), -5).length, 128);
  assert.equal(sanitizeCachedEntityId('a'.repeat(200), 0).length, 128);
  assert.equal(sanitizeCachedEntityId('abcdef', 3.9), 'abc');

  assert.equal(
    sanitizeCachedProductSlug('  Apple-iPhone-16\u0000\u0007  '),
    'apple-iphone-16'
  );
  assert.equal(sanitizeCachedProductSlug('bad/slug/../../etc'), '');

  assert.equal(
    sanitizeCachedCompareSlugsCsv(
      '__proto__,constructor,prototype,null,a,b,a,c,d,e'
    ),
    'a,b,c,d'
  );

  assert.equal(
    sanitizeCachedInspectQuery('  shopee.vn/item\u0000\n123  '),
    'shopee.vn/item 123'
  );
  assert.equal(sanitizeCachedInspectQuery(' \u0000\t\n '), '');
  assert.equal(sanitizeCachedInspectQuery('x'.repeat(2500)).length, 2048);

  assert.equal(normalizeCachedFacetCategory(undefined), 'smartphones');
  assert.equal(normalizeCachedFacetCategory(null), 'smartphones');
  assert.equal(normalizeCachedFacetCategory('  \u0000  '), 'smartphones');
  assert.equal(
    normalizeCachedFacetCategory('  SMARTPHONES\u0000 '),
    'smartphones'
  );
  assert.equal(normalizeCachedFacetCategory('tablets'), 'tablets');
  assert.equal(normalizeCachedFacetCategory('unknown-category'), 'all');
}

async function testPrototypePollutionGuards(): Promise<void> {
  const {
    canonicalizeCacheParams,
    getCachedMasterProducts,
    getCachedMerchantsList,
    getCachedMasterProductReviewsPage,
    getCachedMasterProductReviewSummary,
    getCachedMasterProductPriceHistory,
  } = serverRate;

  await withStubIncrementalCache(async (captured) => {
    await withPollutedPrototypes(
      {
        categorySlug: 'laptops',
        brand: 'PollutedBrand',
        hideFake: true,
        verifiedOnly: true,
        sort: 'trust_desc',
        limit: 7,
        star: 1,
        starTier: 1,
        cursor: { createdAt: '2026-01-01T00:00:00Z', id: 'polluted-id' },
        createdAt: '2026-01-01T00:00:00Z',
        created_at: '2026-01-01T00:00:00Z',
        id: 'polluted-id',
        platform: 'shopee',
        officialOnly: true,
        q: 'polluted-query',
        minTrust: 99,
        verdict: 'fake',
        include_in_rating: true,
        currency: 'PCT',
        price_current: 999,
        tooLarge: true,
      },
      {
        0: 'polluted-array-item-0',
        1: 'polluted-array-item-1',
      },
      async () => {
        // canonicalizeCacheParams ignores inherited Object.prototype and sparse holes.
        assert.equal(canonicalizeCacheParams({}), '{}');
        const sparse = [] as unknown[];
        sparse[2] = 'apple';
        assert.equal(
          canonicalizeCacheParams({ brands: sparse }),
          '{"brands":[null,null,"apple"]}'
        );

        // 1. getCachedMasterProducts must not read Object.prototype.categorySlug or brand.
        const beforeProducts = captured.length;
        await getCachedMasterProducts();
        await getCachedMasterProducts({} as never);
        await getCachedMasterProducts(new Date() as never);
        await getCachedMasterProducts(new Map() as never);
        await getCachedMasterProducts(['bad'] as never);

        const productCalls = captured.slice(beforeProducts);
        assert.equal(productCalls.length, 5);
        for (const call of productCalls) {
          assert.equal(
            call.invocationKey.includes('laptops'),
            false,
            'polluted categorySlug must not enter master products cache key'
          );
          assert.equal(
            call.invocationKey.includes('PollutedBrand'),
            false,
            'polluted brand must not enter master products cache key'
          );
          assert.equal(call.revalidate, 3600);
          assert.deepEqual(call.tags, ['rate:products']);
        }

        // Throwing getters, unsafe keys, and sparse arrays inside params must not throw or leak.
        const hostileParams: Record<string, unknown> = {
          categorySlug: 'smartphones',
          brands: sparse,
          nestedDate: new Date(),
          nestedMap: new Map(),
        };
        Object.defineProperty(hostileParams, 'brand', {
          enumerable: true,
          get() {
            throw new Error('throwing getter');
          },
        });
        Object.defineProperty(hostileParams, '__proto__', {
          value: { evil: true },
          enumerable: true,
        });
        Object.defineProperty(hostileParams, 'constructor', {
          value: { evil: true },
          enumerable: true,
        });
        const beforeHostile = captured.length;
        await getCachedMasterProducts(hostileParams as never);
        const hostileCall = captured[beforeHostile];
        assert.ok(hostileCall);
        assert.equal(
          hostileCall.invocationKey.includes('polluted-array-item'),
          false
        );
        assert.equal(hostileCall.invocationKey.includes('evil'), false);
        assert.equal(hostileCall.invocationKey.includes('nestedDate'), false);
        assert.equal(hostileCall.invocationKey.includes('nestedMap'), false);
        assert.deepEqual(hostileCall.tags, [
          'rate:products',
          'rate:category:smartphones',
        ]);

        // Null-prototype valid params still work identically.
        const beforeNullProto = captured.length;
        await getCachedMasterProducts(
          makeNullProto({ categorySlug: 'tablets' })
        );
        const nullProtoCall = captured[beforeNullProto];
        assert.ok(nullProtoCall);
        assert.deepEqual(nullProtoCall.tags, [
          'rate:products',
          'rate:category:tablets',
        ]);

        // 2. getCachedMerchantsList must not leak polluted platform/officialOnly/q/sort/limit/minTrust.
        const beforeMerchants = captured.length;
        await getCachedMerchantsList();
        await getCachedMerchantsList({});
        await getCachedMerchantsList(new Date() as never);
        await getCachedMerchantsList(new Map() as never);
        const merchantCalls = captured.slice(beforeMerchants);
        assert.equal(merchantCalls.length, 4);
        for (const call of merchantCalls) {
          assert.equal(call.invocationKey.includes('shopee'), false);
          assert.equal(call.invocationKey.includes('officialOnly'), false);
          assert.equal(call.revalidate, 3600);
          assert.deepEqual(call.tags, ['rate:merchants']);
        }

        // 3. getCachedMasterProductReviewsPage must not leak polluted options or cursor.
        const beforeReviews = captured.length;
        await getCachedMasterProductReviewsPage(
          '11111111-1111-4111-8111-111111110001'
        );
        await getCachedMasterProductReviewsPage(
          '11111111-1111-4111-8111-111111110002',
          {}
        );
        await getCachedMasterProductReviewsPage(
          '11111111-1111-4111-8111-111111110003',
          new Date() as never
        );
        await getCachedMasterProductReviewsPage(
          '11111111-1111-4111-8111-111111110004',
          { cursor: {} as never }
        );
        const reviewCalls = captured.slice(beforeReviews);
        assert.equal(reviewCalls.length, 4);
        for (const call of reviewCalls) {
          assert.equal(call.invocationKey.includes('star:1'), false);
          assert.equal(call.invocationKey.includes('star:all'), true);
          assert.equal(call.revalidate, 1800);
        }

        // 4. Review summary & price history must ignore polluted verdict / currency / sparse holes.
        const beforeSummary = captured.length;
        const sparseReviews = [] as unknown[];
        sparseReviews[1] = { id: 'rev-1' };
        await getCachedMasterProductReviewSummary(
          '11111111-1111-4111-8111-111111110005',
          sparseReviews as never
        );
        const summaryCall = captured[beforeSummary];
        assert.ok(summaryCall);
        assert.equal(
          summaryCall.invocationKey.includes('reviews:1:rev-1::0'),
          true
        );
        assert.equal(summaryCall.invocationKey.includes('fake'), false);

        const beforeHistory = captured.length;
        const sparseOffers = [] as unknown[];
        sparseOffers[1] = {
          id: 'off-1',
          price_current: 100000,
          platform: 'shopee',
          merchant: { name: 'Shop', is_official: false },
        };
        await getCachedMasterProductPriceHistory(
          '11111111-1111-4111-8111-111111110006',
          sparseOffers as never
        );
        const historyCallPolluted = captured[beforeHistory];
        assert.ok(historyCallPolluted);
        assert.equal(
          historyCallPolluted.invocationKey.includes('offers:1:'),
          true
        );
      }
    );

    // Compare polluted offersKey against clean unpolluted call with identical offer data.
    const beforeCleanHistory = captured.length;
    await getCachedMasterProductPriceHistory(
      '11111111-1111-4111-8111-111111110006',
      [
        {
          id: 'off-1',
          price_current: 100000,
          platform: 'shopee',
          merchant: { name: 'Shop', is_official: false },
        } as never,
      ]
    );
    const historyCallClean = captured[beforeCleanHistory];
    const historyCallPolluted = captured[beforeCleanHistory - 1];
    assert.ok(historyCallClean);
    assert.ok(historyCallPolluted);
    assert.equal(
      historyCallPolluted.invocationKey,
      historyCallClean.invocationKey,
      'polluted Object.prototype currency/availability/price_original must not change price history cache key'
    );

    // 5. Regression (#2879 / #366 / #453 / #464): collections exceeding 500 items
    // (such as 1,050+ offers paging past PostgREST 1000-row cap) must NOT be truncated.
    await withPollutedPrototypes(
      {
        currency: 'PCT',
        availability: 'out_of_stock',
        verdict: 'fake',
      },
      {
        1051: {
          id: 'polluted-hole-offer',
          price_current: 1,
          platform: 'shopee',
          merchant: { name: 'Evil', is_official: false },
        },
      },
      async () => {
        const offers1051: Record<string, unknown>[] = [];
        for (let i = 0; i < 1050; i += 1) {
          offers1051.push({
            id: `off-${i}`,
            price_current: 1_000_000,
            platform: 'shopee',
            availability: 'in_stock',
            merchant: { name: `Shop ${i}`, is_official: false },
          });
        }
        // Index 1050 (beyond 1000-row cap) carries lower price; index 1051 is a sparse hole.
        offers1051[1050] = {
          id: 'off-1050',
          price_current: 500_000,
          platform: 'shopee',
          availability: 'in_stock',
          merchant: { name: 'Shop 1050', is_official: false },
        };
        offers1051.length = 1052;

        const beforeLargeHistory = captured.length;
        const largeHistory = await getCachedMasterProductPriceHistory(
          '11111111-1111-4111-8111-111111110007',
          offers1051 as never
        );
        const largeHistoryCall = captured[beforeLargeHistory];
        assert.ok(largeHistoryCall);
        assert.equal(
          largeHistoryCall.invocationKey.includes('offers:1051:'),
          true,
          'getCachedMasterProductPriceHistory must preserve all 1,051 dense offers and skip sparse hole'
        );
        assert.equal(largeHistory.currentMinPrice, 500_000);

        const reviews1051: Record<string, unknown>[] = [];
        for (let i = 0; i < 1051; i += 1) {
          reviews1051.push({
            id: `rev-${i}`,
            include_in_rating: true,
          });
        }
        reviews1051.length = 1052;
        const beforeLargeSummary = captured.length;
        await getCachedMasterProductReviewSummary(
          '11111111-1111-4111-8111-111111110008',
          reviews1051 as never
        );
        const largeSummaryCall = captured[beforeLargeSummary];
        assert.ok(largeSummaryCall);
        assert.equal(
          largeSummaryCall.invocationKey.includes('reviews:1051:'),
          true,
          'getCachedMasterProductReviewSummary must preserve all 1,051 dense reviews and skip sparse hole'
        );
      }
    );
  });
}

async function testPlaceBatchAndSingleEntityGuards(): Promise<void> {
  const {
    getCachedMasterPlaceDetailsBatch,
    getCachedMasterProductBySlug,
    getCachedMasterProductOffers,
    getCachedMasterProductReviews,
    getCachedMasterProductReviewStarCounts,
    getCachedMasterProductReviewSummary,
    getCachedMasterProductPriceHistory,
    getCachedMasterProductExpertCitations,
    getCachedMasterProductSiblings,
    getCachedMasterPlaceDetail,
    getCachedPlaceBranchSiblings,
    isCachedPublishedMasterProduct,
    getCachedPublishedMasterProductCategory,
    getCachedMerchantProfileById,
    getCachedCompareMasterProducts,
    getCachedInspectProductOrShopUrl,
    getCachedVariantCategoryDirectoryFacets,
    getCachedCategoryDirectoryFacets,
    getCachedMasterProductReviewsPage,
  } = serverRate;

  await withStubIncrementalCache(async (captured) => {
    // Non-array inputs to getCachedMasterPlaceDetailsBatch return empty Map without caching.
    const beforeBatch = captured.length;
    for (const badArr of [
      null,
      undefined,
      'id-1,id-2',
      123,
      { 0: 'id-1', length: 1 },
      new Set(['id-1']),
    ]) {
      const res = await getCachedMasterPlaceDetailsBatch(badArr as never);
      assert.equal(res instanceof Map, true);
      assert.equal(res.size, 0);
    }
    assert.equal(captured.length, beforeBatch);

    // Sparse array + Array.prototype pollution + disallowed tokens + throwing element getter.
    await withPollutedPrototypes(
      {},
      { 0: 'polluted-place-0', 2: 'polluted-place-2' },
      async () => {
        const sparseIds: string[] = [];
        sparseIds[1] = '  place-b\u0000  ';
        sparseIds[3] = 'place-a';
        sparseIds[4] = 'place-b';
        sparseIds[5] = '__proto__';
        sparseIds[6] = 'null';
        sparseIds[7] = 'a,b';
        Object.defineProperty(sparseIds, 8, {
          enumerable: true,
          get() {
            throw new Error('throwing index getter');
          },
        });
        const beforeSparse = captured.length;
        const map = await getCachedMasterPlaceDetailsBatch(sparseIds);
        assert.equal(map instanceof Map, true);
        assert.equal(captured.length, beforeSparse + 1);
        const batchCall = captured[beforeSparse];
        assert.ok(batchCall);
        assert.equal(batchCall.invocationKey.includes('place-a,place-b'), true);
        assert.equal(batchCall.invocationKey.includes('polluted-place'), false);
        assert.equal(batchCall.invocationKey.includes('__proto__'), false);
        assert.equal(batchCall.invocationKey.includes('a,b'), false);
      }
    );

    // Non-string and disallowed inputs to all single-entity cached loaders return safe empty/null/false.
    const fetchCountBeforeInvalid = capturedFetches.length;
    const cacheCountBeforeInvalid = captured.length;

    const badSingleInputs: unknown[] = [
      null,
      undefined,
      123,
      true,
      {},
      [],
      new Date(),
      makeHostileToString(),
      '',
      '  \u0000\n ',
      ...DISALLOWED_TOKENS,
    ];

    for (const bad of badSingleInputs) {
      assert.equal(await getCachedMasterProductBySlug(bad as string), null);
      assert.deepEqual(await getCachedMasterProductOffers(bad as string), []);
      assert.deepEqual(await getCachedMasterProductReviews(bad as string), []);
      assert.deepEqual(
        await getCachedMasterProductReviewStarCounts(bad as string),
        { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, total: 0 }
      );
      assert.deepEqual(
        await getCachedMasterProductReviewSummary(bad as string),
        {
          total_analyzed: 0,
          authentic_pct: 100,
          suspicious_pct: 0,
          fake_pct: 0,
          pros: [],
          cons: [],
          ai_summary: null,
        }
      );
      assert.deepEqual(
        await getCachedMasterProductPriceHistory(bad as string),
        {
          points: [],
          byOffer: {},
          lowestEverPrice: null,
          lowestEverDate: null,
          lowestEverMerchant: null,
          highestEverPrice: null,
          currentMinPrice: null,
          fakeDiscountCount: 0,
          genuineDealCount: 0,
        }
      );
      assert.deepEqual(
        await getCachedMasterProductExpertCitations(
          bad as string,
          bad as string,
          bad as string
        ),
        []
      );
      assert.deepEqual(await getCachedMasterProductSiblings(bad as string), []);
      assert.equal(await getCachedMasterPlaceDetail(bad as string), null);
      assert.deepEqual(
        await getCachedPlaceBranchSiblings(bad as string, bad as string),
        []
      );
      assert.equal(await isCachedPublishedMasterProduct(bad as string), false);
      assert.deepEqual(
        await getCachedPublishedMasterProductCategory(bad as string),
        { published: false, category: null }
      );
      assert.equal(await getCachedMerchantProfileById(bad as string), null);
      assert.deepEqual(await getCachedCompareMasterProducts(bad as string), []);

      const pageRes = await getCachedMasterProductReviewsPage(bad as string);
      assert.deepEqual(pageRes, {
        reviews: [],
        nextCursor: null,
        hasMore: false,
        totalCount: 0,
      });
    }

    const badInspectInputs: unknown[] = [
      null,
      undefined,
      123,
      true,
      {},
      [],
      new Date(),
      makeHostileToString(),
      '',
      '  \u0000\n ',
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'null',
      'undefined',
      'nan',
      'NaN',
      'none',
      'infinity',
      '-infinity',
      'true',
      'false',
    ];
    for (const bad of badInspectInputs) {
      const inspectRes = await getCachedInspectProductOrShopUrl(bad as string);
      assert.equal(inspectRes.matchedType, 'not_found');
      assert.equal(inspectRes.masterProduct, null);
      assert.deepEqual(inspectRes.suggestions, []);
      assert.equal(inspectRes.radarSignal, null);
    }

    assert.equal(
      captured.length,
      cacheCountBeforeInvalid,
      'invalid single-entity inputs must short-circuit before unstable_cache'
    );
    assert.equal(
      capturedFetches.length,
      fetchCountBeforeInvalid,
      'invalid single-entity inputs must not trigger PostgREST fetches'
    );

    // Facet directory wrappers accept non-string/disallowed category inputs cleanly without throwing.
    const variantFacetsBad = await getCachedVariantCategoryDirectoryFacets(
      123 as unknown as string
    );
    assert.equal(variantFacetsBad.currentCategory, null);
    assert.deepEqual(variantFacetsBad.brands, []);

    const facetsProto = await getCachedCategoryDirectoryFacets('__proto__');
    assert.equal(facetsProto.currentCategory, null);
    assert.deepEqual(facetsProto.brands, []);

    // Versioned Data Cache key for eligible star counts (#4715) so pre-#4708 raw counts never linger.
    const beforeStarCounts = captured.length;
    await getCachedMasterProductReviewStarCounts('prod-star-counts-v2');
    assert.equal(captured.length, beforeStarCounts + 1);
    const starCountsCall = captured[beforeStarCounts];
    assert.ok(starCountsCall);
    assert.equal(
      starCountsCall.invocationKey.includes(
        'rate-master-product-review-star-counts-eligible-v2'
      ),
      true,
      'getCachedMasterProductReviewStarCounts must use versioned eligible-v2 Data Cache key'
    );
    assert.equal(
      starCountsCall.invocationKey.includes('prod-star-counts-v2'),
      true,
      'getCachedMasterProductReviewStarCounts cache key must include sanitized product id'
    );
  });
}

async function main(): Promise<void> {
  serverRate = await import('../index');
  testSanitizers();
  await testPrototypePollutionGuards();
  await testPlaceBatchAndSingleEntityGuards();
  console.warn('All server/rate/index guard tests passed (#2879)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
