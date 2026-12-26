import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';

Object.assign(globalThis, { AsyncLocalStorage });

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

globalThis.fetch = (async () =>
  new Response(JSON.stringify([]), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'content-range': '0-0/*',
    },
  })) as typeof fetch;

const MASTER_ID = '11111111-1111-4111-8111-111111110001';

function makeRevokedObject(): Record<string, unknown> {
  const { proxy, revoke } = Proxy.revocable<Record<string, unknown>>({}, {});
  revoke();
  return proxy;
}

function makeRevokedArray(): unknown[] {
  const { proxy, revoke } = Proxy.revocable<unknown[]>([], {});
  revoke();
  return proxy;
}

function makeHoleWatchedSparseArray<T>(
  length: number,
  entries: ReadonlyArray<readonly [number, T]>
): { array: T[]; probedHoles: string[] } {
  const backing = new Array<T>(length);
  for (const [idx, value] of entries) {
    backing[idx] = value;
  }
  const probedHoles: string[] = [];
  const isIndexProp = (prop: string | symbol): prop is string =>
    typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);

  const proxy = new Proxy(backing, {
    get(target, prop, receiver) {
      if (isIndexProp(prop) && !(prop in target)) {
        probedHoles.push(`get:${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (isIndexProp(prop) && !(prop in target)) {
        probedHoles.push(`has:${prop}`);
      }
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (isIndexProp(prop) && !(prop in target)) {
        probedHoles.push(`desc:${prop}`);
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  return { array: proxy, probedHoles };
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function withPollutedObjectAccessors<T>(fn: () => T): T {
  const savedGet = Object.getOwnPropertyDescriptor(Object.prototype, 'get');
  const savedSet = Object.getOwnPropertyDescriptor(Object.prototype, 'set');
  const pollutedGet = () => 'polluted';
  const pollutedSet = () => undefined;
  const getDesc = Object.create(null) as PropertyDescriptor;
  getDesc.value = pollutedGet;
  getDesc.configurable = true;
  getDesc.writable = true;
  const setDesc = Object.create(null) as PropertyDescriptor;
  setDesc.value = pollutedSet;
  setDesc.configurable = true;
  setDesc.writable = true;
  Object.defineProperty(Object.prototype, 'get', getDesc);
  Object.defineProperty(Object.prototype, 'set', setDesc);
  try {
    return fn();
  } finally {
    if (savedGet) {
      const restoreGet = Object.assign(Object.create(null), savedGet);
      Object.defineProperty(Object.prototype, 'get', restoreGet);
    } else {
      Reflect.deleteProperty(Object.prototype, 'get');
    }
    if (savedSet) {
      const restoreSet = Object.assign(Object.create(null), savedSet);
      Object.defineProperty(Object.prototype, 'set', restoreSet);
    } else {
      Reflect.deleteProperty(Object.prototype, 'set');
    }
  }
}

async function withStubIncrementalCache(
  fn: (capturedKeys: string[]) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const prevCache = globalRecord.__incrementalCache;
  const capturedKeys: string[] = [];
  globalRecord.__incrementalCache = {
    async get() {
      return null;
    },
    async set(key: string) {
      capturedKeys.push(key);
    },
  };
  try {
    await fn(capturedKeys);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = prevCache;
    } else {
      Reflect.deleteProperty(globalRecord, '__incrementalCache');
    }
  }
}

async function testServerRateIndexGuards(): Promise<void> {
  const serverRate = await import('../index');

  // 1. Revoked Proxy inputs do not throw across index loaders.
  const revokedObj = makeRevokedObject();
  const revokedArr = makeRevokedArray();

  await withStubIncrementalCache(async (capturedKeys) => {
    const emptyMap = await serverRate.getCachedMasterPlaceDetailsBatch(
      revokedArr as string[]
    );
    assert.equal(emptyMap instanceof Map, true);
    assert.equal(emptyMap.size, 0);

    const siblings = await serverRate.getCachedMasterProductSiblings(
      revokedObj as unknown as string
    );
    assert.deepEqual(siblings, []);

    const pageRes = await serverRate.getCachedMasterProductReviewsPage(
      MASTER_ID,
      revokedObj as never
    );
    assert.ok(Array.isArray(pageRes.reviews));

    const pageCursorRes = await serverRate.getCachedMasterProductReviewsPage(
      MASTER_ID,
      {
        limit: -0,
        cursor: revokedObj as never,
      }
    );
    assert.ok(Array.isArray(pageCursorRes.reviews));

    // Polluted Object.prototype.get/set must not break Object.defineProperty descriptors.
    const { productsPromise, merchantsPromise } = withPollutedObjectAccessors(
      () => ({
        productsPromise: serverRate.getCachedMasterProducts({
          categorySlug: 'smartphones',
          q: 'iphone',
          minPrice: -0,
          maxPrice: Number.POSITIVE_INFINITY,
          limit: Number.NaN,
        } as never),
        merchantsPromise: serverRate.getCachedMerchantsList({
          platform: 'shopee',
          officialOnly: true,
          minTrust: -0,
          limit: Number.NaN,
        } as never),
      })
    );
    assert.ok(Array.isArray(await productsPromise));
    assert.ok(Array.isArray(await merchantsPromise));

    // Revoked Proxy params for list/summary/price-history loaders.
    await serverRate.getCachedMasterProducts(revokedObj as never);
    await serverRate.getCachedMerchantsList(revokedObj as never);
    await serverRate.getCachedMasterProductReviewSummary(
      MASTER_ID,
      revokedArr as never
    );
    await serverRate.getCachedMasterProductPriceHistory(
      MASTER_ID,
      revokedArr as never
    );

    // 2. Sparse [1e7] Proxy arrays never probe holes.
    const sparseIds = makeHoleWatchedSparseArray<string>(10_000_000, [
      [9_999_999, 'place-z'],
      [5_000_000, 'place-a'],
    ]);
    await serverRate.getCachedMasterPlaceDetailsBatch(sparseIds.array);
    assert.deepEqual(sparseIds.probedHoles, []);

    const sparseReviews = makeHoleWatchedSparseArray<Record<string, unknown>>(
      10_000_000,
      [
        [
          8_888_888,
          { id: 'rev-sparse', verdict: 'authentic', include_in_rating: true },
        ],
      ]
    );
    const keysBeforeSummary = capturedKeys.length;
    await serverRate.getCachedMasterProductReviewSummary(
      '11111111-1111-4111-8111-111111110091',
      sparseReviews.array as never
    );
    assert.deepEqual(sparseReviews.probedHoles, []);
    assert.ok(capturedKeys.length >= keysBeforeSummary);

    const sparseOffers = makeHoleWatchedSparseArray<Record<string, unknown>>(
      10_000_000,
      [
        [
          7_777_777,
          {
            id: 'off-sparse',
            price_current: 250_000,
            platform: 'shopee',
            availability: 'in_stock',
            merchant: { name: 'Shop', is_official: false },
          },
        ],
      ]
    );
    await serverRate.getCachedMasterProductPriceHistory(
      '11111111-1111-4111-8111-111111110092',
      sparseOffers.array as never
    );
    assert.deepEqual(sparseOffers.probedHoles, []);

    const sparseNested = makeHoleWatchedSparseArray<string>(10_000_000, [
      [9_000_000, 'tag-a'],
    ]);
    await serverRate.getCachedMasterProducts({
      tags: sparseNested.array,
    } as never);
    assert.deepEqual(sparseNested.probedHoles, []);
  });

  // 3. UTF-16 surrogate-pair safety & bounded CSV scan.
  const entityWithEmoji = `${'a'.repeat(127)}😀`;
  const cleanEntity = serverRate.sanitizeCachedEntityId(entityWithEmoji, 128);
  assert.equal(cleanEntity.length, 127);
  assert.equal(hasLoneSurrogate(cleanEntity), false);

  const entityWithLoneSurrogates = serverRate.sanitizeCachedEntityId(
    'abc\uD800def\uDC00ghi'
  );
  assert.equal(entityWithLoneSurrogates, 'abcdefghi');
  assert.equal(hasLoneSurrogate(entityWithLoneSurrogates), false);

  // Invalid maxLen values fall back cleanly to 128.
  assert.equal(
    serverRate.sanitizeCachedEntityId('valid-id', Number.NaN),
    'valid-id'
  );
  assert.equal(serverRate.sanitizeCachedEntityId('valid-id', -0), 'valid-id');
  assert.equal(
    serverRate.sanitizeCachedEntityId('valid-id', Number.POSITIVE_INFINITY),
    'valid-id'
  );

  const queryWithEmoji = `${'x'.repeat(2047)}😀`;
  const cleanQuery = serverRate.sanitizeCachedInspectQuery(queryWithEmoji);
  assert.equal(cleanQuery.length, 2047);
  assert.equal(hasLoneSurrogate(cleanQuery), false);

  const queryWithLone = serverRate.sanitizeCachedInspectQuery(
    'iphone\uD800 16\uDC00 pro'
  );
  assert.equal(queryWithLone, 'iphone 16 pro');
  assert.equal(hasLoneSurrogate(queryWithLone), false);

  const hugeCommas = `${','.repeat(100_000)}iphone-16`;
  const csvResult = serverRate.sanitizeCachedCompareSlugsCsv(hugeCommas);
  assert.equal(csvResult, '');
  assert.equal(
    serverRate.sanitizeCachedCompareSlugsCsv(
      'iphone-16,galaxy-s25,pixel-9,xiaomi-15,extra-5'
    ),
    'iphone-16,galaxy-s25,pixel-9,xiaomi-15'
  );
}

async function testProductPointsGuards(): Promise<void> {
  const { RateDataUnavailableError } = await import('@/lib/rate-api');
  const { getMasterProductPoints, getCachedMasterProductPoints } =
    await import('../product-points');

  // 1. Revoked Proxy client & deps fall back cleanly or reject safely.
  const revokedObj = makeRevokedObject();
  const throwingFromClient = Object.defineProperty({}, 'from', {
    enumerable: true,
    get() {
      throw new Error('throwing from getter');
    },
  });

  // Invalid master UUIDs with lone surrogates short-circuit cleanly.
  assert.deepEqual(
    await getMasterProductPoints(`${MASTER_ID}\uD800`, null, null, {
      client: throwingFromClient as never,
    }),
    { rows: [], reviewCount: 0 }
  );
  assert.deepEqual(
    await getCachedMasterProductPoints(
      revokedObj as unknown as string,
      'slug\uD800',
      'smartphones\uDC00',
      revokedObj as unknown as string
    ),
    { rows: [], reviewCount: 0 }
  );

  // 2. Sparse [1e7] and small sparse top-level Proxy responses fail closed
  // with RateDataUnavailableError without probing any holes.
  const validPointRows = [
    {
      id: 'pt-inf',
      master_id: MASTER_ID,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'Infinity support must be rejected',
      support: Number.POSITIVE_INFINITY,
      reviewer_count: -0,
      has_expert: false,
      method: 'code',
      updated_at: '2026-12-01T00:00:00Z',
    },
    {
      id: 'pt-neg',
      master_id: MASTER_ID,
      criterion_key: 'camera',
      kind: 'pro',
      label: 'Negative support must be rejected',
      support: -5,
      reviewer_count: Number.POSITIVE_INFINITY,
      has_expert: false,
      method: 'code',
      updated_at: '2026-12-01T00:00:00Z',
    },
    {
      id: 'pt-emoji',
      master_id: MASTER_ID,
      criterion_key: 'battery',
      kind: 'pro',
      label: `${'a'.repeat(499)}😀`,
      support: 1.2,
      reviewer_count: 2,
      has_expert: false,
      method: 'code',
      updated_at: '2026-12-01T00:00:00Z',
    },
    {
      id: 'pt-lone',
      master_id: MASTER_ID,
      criterion_key: 'screen',
      kind: 'pro',
      label: 'Man hinh\uD800 sang\uDC00 dep',
      support: 1.0,
      reviewer_count: 2,
      has_expert: false,
      method: 'code',
      updated_at: '2026-12-01T00:00:00Z',
    },
  ];

  const sparsePoints = makeHoleWatchedSparseArray<unknown>(10_000_000, [
    [9_999_999, validPointRows[0]],
    [3_000_000, makeRevokedObject()],
  ]);
  const smallSparsePoints = makeHoleWatchedSparseArray<unknown>(100, [
    [99, validPointRows[2]],
  ]);
  const sparseReviews = makeHoleWatchedSparseArray<unknown>(10_000_000, [
    [4_000_000, makeRevokedObject()],
  ]);
  const smallSparseReviews = makeHoleWatchedSparseArray<unknown>(100, [
    [50, { id: 'rev-sparse' }],
  ]);

  const makePointsStubClient = (
    pointsData: unknown,
    reviewsData: unknown,
    pointsCount = 4,
    reviewsCount = 1
  ) => ({
    from(table: string) {
      const builder = {
        select() {
          return builder;
        },
        eq() {
          return builder;
        },
        in() {
          return builder;
        },
        is() {
          return builder;
        },
        filter() {
          return builder;
        },
        lte() {
          return builder;
        },
        order() {
          return builder;
        },
        async range() {
          if (table === 'product_points') {
            return { data: pointsData, error: null, count: pointsCount };
          }
          if (table === 'reviews') {
            return { data: reviewsData, error: null, count: reviewsCount };
          }
          return { data: [], error: null, count: 0 };
        },
        async maybeSingle() {
          return { data: null, error: null };
        },
      };
      return builder;
    },
  });

  await assert.rejects(
    () =>
      getMasterProductPoints(MASTER_ID, 'smartphones', null, {
        client: makePointsStubClient(sparsePoints.array, []) as never,
      }),
    RateDataUnavailableError
  );
  await assert.rejects(
    () =>
      getMasterProductPoints(MASTER_ID, 'smartphones', null, {
        client: makePointsStubClient(smallSparsePoints.array, []) as never,
      }),
    RateDataUnavailableError
  );
  await assert.rejects(
    () =>
      getMasterProductPoints(MASTER_ID, 'smartphones', null, {
        client: makePointsStubClient(
          validPointRows,
          sparseReviews.array
        ) as never,
      }),
    RateDataUnavailableError
  );
  await assert.rejects(
    () =>
      getMasterProductPoints(MASTER_ID, 'smartphones', null, {
        client: makePointsStubClient(
          validPointRows,
          smallSparseReviews.array
        ) as never,
      }),
    RateDataUnavailableError
  );

  // Sparse top-level proxies (both [1e7] and <= 50k) must never probe holes.
  assert.deepEqual(sparsePoints.probedHoles, []);
  assert.deepEqual(smallSparsePoints.probedHoles, []);
  assert.deepEqual(sparseReviews.probedHoles, []);
  assert.deepEqual(smallSparseReviews.probedHoles, []);

  // 3. Dense top-level rows with nested sparse [1e7] review_points/review_flags
  // and numeric/UTF-16 hostile payloads still sanitize cleanly without probing holes.
  const sparseReviewPoints = makeHoleWatchedSparseArray<unknown>(10_000_000, [
    [
      8_000_000,
      {
        id: 'rp-1',
        kind: 'pro',
        criterion_key: 'screen',
        body: 'Man hinh\uD800 sang\uDC00 dep ngoai troi',
        method: 'writer',
        created_at: '2026-11-30T00:00:00Z',
      },
    ],
  ]);

  const sparseReviewFlags = makeHoleWatchedSparseArray<unknown>(10_000_000, [
    [7_000_000, { include_in_rating: true, verdict: 'authentic' }],
  ]);

  const denseReviewsWithNestedSparse = [
    {
      id: 'rev-sparse-1',
      reviewer_type: 'user',
      helpfulness_weight: 1.5,
      created_at: '2026-11-30T00:00:00Z',
      platform_created_at: '2026-11-30T00:00:00Z',
      criteria_version: -0,
      review_points: sparseReviewPoints.array,
      review_flags: sparseReviewFlags.array,
    },
  ];

  const result = await getMasterProductPoints(MASTER_ID, 'smartphones', null, {
    client: makePointsStubClient(
      validPointRows,
      denseReviewsWithNestedSparse
    ) as never,
  });

  // Nested sparse [1e7] proxies must never probe holes.
  assert.deepEqual(sparseReviewPoints.probedHoles, []);
  assert.deepEqual(sparseReviewFlags.probedHoles, []);

  // Hostile Infinity / negative support rows are normalized to 0 and filtered out.
  assert.equal(result.rows.length, 2);
  const ptEmoji = result.rows.find((r) => r.id === 'pt-emoji');
  const ptLone = result.rows.find((r) => r.id === 'pt-lone');
  assert.ok(ptEmoji);
  assert.ok(ptLone);
  assert.equal(
    result.rows.some((r) => r.id === 'pt-inf' || r.id === 'pt-neg'),
    false
  );

  // Surrogate-pair-safe truncation on label (499 chars, not 500 with dangling high surrogate).
  assert.equal(ptEmoji.label.length, 499);
  assert.equal(hasLoneSurrogate(ptEmoji.label), false);

  // Lone surrogates stripped while preserving valid content and reviewCount.
  assert.equal(ptLone.label, 'Man hinh sang dep');
  assert.equal(hasLoneSurrogate(ptLone.label), false);
  assert.equal(result.reviewCount, 1);
}

async function testReviewV2Guards(): Promise<void> {
  const {
    asNumber,
    buildEditCommunityReviewRpcArgs,
    buildReviewItemFromMutationRecord,
    buildReviewV2Submission,
    oneLine,
    reviewV2FieldFromRpcDetail,
    stripControls,
    submitCommunityReviewV2,
    toReviewItem,
    toSafeCount,
  } = await import('../review-v2');

  const revokedObj = makeRevokedObject();
  const revokedArr = makeRevokedArray();

  // 1. Numeric safety (-0, NaN, Infinity, -Infinity, overflow).
  const zeroFromNegZero = asNumber(-0, 5);
  assert.equal(zeroFromNegZero, 0);
  assert.equal(Object.is(zeroFromNegZero, -0), false);

  const zeroFromNegZeroStr = asNumber('-0', 5);
  assert.equal(zeroFromNegZeroStr, 0);
  assert.equal(Object.is(zeroFromNegZeroStr, -0), false);

  const zeroFromFallback = asNumber(Number.NaN, -0);
  assert.equal(zeroFromFallback, 0);
  assert.equal(Object.is(zeroFromFallback, -0), false);

  assert.equal(asNumber(Number.POSITIVE_INFINITY, 3), 3);
  assert.equal(asNumber(Number.NEGATIVE_INFINITY, 3), 3);
  assert.equal(asNumber('9'.repeat(100), 3), 3);

  assert.equal(toSafeCount(-0), 0);
  assert.equal(Object.is(toSafeCount(-0), -0), false);
  assert.equal(toSafeCount(Number.NaN), 0);
  assert.equal(toSafeCount(Number.POSITIVE_INFINITY), 0);
  assert.equal(toSafeCount(-50), 0);
  assert.equal(toSafeCount(999_999_999_999), 100_000_000);

  // 2. Revoked Proxy inputs do not throw.
  const revokedItem = toReviewItem(revokedObj, revokedObj as never);
  assert.equal(revokedItem.id, '');
  assert.equal(revokedItem.rating_star, 5);

  const revokedMutated = buildReviewItemFromMutationRecord(
    revokedObj,
    revokedObj as never
  );
  assert.equal(revokedMutated.id, '');

  const revokedSubmission = buildReviewV2Submission(
    'smartphones',
    revokedObj as never
  );
  assert.equal(revokedSubmission.ok, false);

  const revokedEditArgs = buildEditCommunityReviewRpcArgs(
    revokedObj as unknown as string,
    revokedObj as never
  );
  assert.deepEqual(revokedEditArgs, { p_review_id: '' });

  const revokedSubmitRes = await submitCommunityReviewV2(
    revokedObj as never,
    revokedObj as never
  );
  assert.deepEqual(revokedSubmitRes, {
    ok: false,
    missing: false,
    error: null,
  });

  const revokedRpcResultClient = {
    async rpc() {
      return { data: makeRevokedObject(), error: null };
    },
  };
  const revokedRpcErrorClient = {
    async rpc() {
      return { data: null, error: makeRevokedObject() };
    },
  };
  const sampleSubmission = {
    masterProductId: 'mp-1',
    authorName: 'Tester',
    variation: null,
    comment: null,
    ratingStar: 4,
    criteriaVersion: 1,
    criteriaRatings: { battery: 4 },
    verdict: 'Good',
    pros: ['Good battery'],
    cons: ['Slow charge'],
    criterionPoints: {},
  };
  const revokedRpcRes = await submitCommunityReviewV2(
    revokedRpcResultClient as never,
    sampleSubmission
  );
  assert.deepEqual(revokedRpcRes, { ok: false, missing: false, error: null });
  const revokedRpcErrRes = await submitCommunityReviewV2(
    revokedRpcErrorClient as never,
    sampleSubmission
  );
  assert.deepEqual(revokedRpcErrRes, {
    ok: false,
    missing: false,
    error: {},
  });

  // 3. Sparse [1e7] Proxy arrays never probe holes.
  const sparseImages = makeHoleWatchedSparseArray<string>(10_000_000, [
    [9_999_999, 'https://example.com/a.jpg'],
  ]);
  const sparsePros = makeHoleWatchedSparseArray<string>(10_000_000, [
    [8_888_888, 'Screen stays bright outdoors in sunlight'],
  ]);
  const sparseCons = makeHoleWatchedSparseArray<string>(10_000_000, [
    [7_777_777, 'Charging speed is slower than rivals'],
  ]);
  const sparseCritPros = makeHoleWatchedSparseArray<string>(10_000_000, [
    [6_666_666, 'Lasts a full day easily'],
  ]);

  const itemFromSparse = toReviewItem(
    {
      id: 'rev-sparse',
      author_name: `${'a'.repeat(79)}😀`,
      comment: `${'x'.repeat(2999)}😀`,
      variation: `${'v'.repeat(119)}😀`,
      reason: `${'r'.repeat(499)}😀`,
      rating_star: -0,
      helpfulness_weight: -0,
      fake_probability: -0,
      criteria_version: -0,
      images: sparseImages.array,
    },
    {}
  );
  assert.deepEqual(sparseImages.probedHoles, []);
  assert.equal(itemFromSparse.author_name.length, 79);
  assert.equal(hasLoneSurrogate(itemFromSparse.author_name), false);
  assert.equal(itemFromSparse.comment.length, 2999);
  assert.equal(hasLoneSurrogate(itemFromSparse.comment), false);
  assert.equal(itemFromSparse.variation?.length, 119);
  assert.equal(hasLoneSurrogate(itemFromSparse.variation ?? ''), false);
  assert.equal(itemFromSparse.reason?.length, 499);
  assert.equal(hasLoneSurrogate(itemFromSparse.reason ?? ''), false);
  assert.equal(Object.is(itemFromSparse.helpfulness_weight, -0), false);
  assert.equal(Object.is(itemFromSparse.fake_probability, -0), false);
  assert.equal(Object.is(itemFromSparse.criteria_version, -0), false);

  const builtSparse = buildReviewV2Submission('smartphones', {
    masterProductId: 'mp-sparse',
    criteriaRatings: {
      display: 5,
      performance: 4,
      camera: 4,
      battery: 5,
      value: 4,
    },
    verdict: 'Great everyday phone with reliable battery.',
    pros: sparsePros.array,
    cons: sparseCons.array,
    criterionPoints: {
      battery: { pros: sparseCritPros.array, cons: revokedArr as string[] },
    },
  });
  assert.equal(builtSparse.ok, true);
  assert.deepEqual(sparsePros.probedHoles, []);
  assert.deepEqual(sparseCons.probedHoles, []);
  assert.deepEqual(sparseCritPros.probedHoles, []);

  const editSparse = buildEditCommunityReviewRpcArgs('rev-sparse', {
    mode: 'v2',
    criteriaRatings: { battery: -0, camera: Number.NaN, display: 4 },
    verdict: 'Still solid\uD800 after months.',
    pros: sparsePros.array,
    cons: sparseCons.array,
  });
  assert.deepEqual(sparsePros.probedHoles, []);
  assert.deepEqual(sparseCons.probedHoles, []);
  const editCriteria = editSparse.p_criteria_ratings as Record<string, number>;
  assert.equal(editCriteria.battery, 0);
  assert.equal(Object.is(editCriteria.battery, -0), false);
  assert.equal('camera' in editCriteria, false);
  assert.equal(editSparse.p_verdict, 'Still solid after months.');

  const editV1NegZero = buildEditCommunityReviewRpcArgs('rev-v1', {
    mode: 'v1',
    ratingStar: -0,
  });
  assert.equal(editV1NegZero.p_rating_star, 0);
  assert.equal(Object.is(editV1NegZero.p_rating_star, -0), false);

  // 4. UTF-16 lone surrogate healing & rejection in helpers.
  assert.equal(stripControls('a\uD800b\uDC00c😀'), 'abc😀');
  assert.equal(oneLine('a\uD800\nb\uDC00c'), 'a bc');
  assert.equal(reviewV2FieldFromRpcDetail('criteria.battery\uD800'), null);
  assert.equal(
    reviewV2FieldFromRpcDetail('criteria.battery'),
    'criterion.battery'
  );
}

async function main(): Promise<void> {
  await testServerRateIndexGuards();
  await testProductPointsGuards();
  await testReviewV2Guards();
  console.warn('All rate-core-points-review-v2 guard tests passed (#3258)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
