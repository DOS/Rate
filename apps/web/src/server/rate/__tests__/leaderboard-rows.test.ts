import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import type { MasterProduct } from '@repo/shared-data';
import { resetRateClientForTests } from '@/lib/rate-api';
import {
  DEFAULT_LEADERBOARD_CATEGORY,
  buildLeaderboardCategoryPayload,
  filteredCountsForRows,
  getLeaderboardCategoryProducts,
  getLeaderboardFilteredCounts,
  parseLeaderboardCategory,
} from '../leaderboard-rows';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

beforeEach(() => {
  delete process.env.RATE_ITEM_MODEL;
  resetRateClientForTests();
  mock.method(globalThis, 'fetch', async () => Response.json([]));
});

afterEach(() => {
  mock.restoreAll();
});

function toNullProtoDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => toNullProtoDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out = Object.create(null) as Record<string, unknown>;
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      Object.defineProperty(out, key, {
        value: toNullProtoDeep(record[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out as T;
  }
  return value;
}

function attachUnsafeKeys(target: Record<string, unknown>): void {
  for (const key of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'toLocaleString',
  ]) {
    Object.defineProperty(target, key, {
      value: `polluted-${key}`,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
}

function makeTvProduct(overrides: Record<string, unknown> = {}): MasterProduct {
  return {
    id: '11111111-1111-4111-8111-000000000001',
    slug: 'samsung-qa65qn70h',
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    model_key: 'samsung:qa65qn70h:standard',
    variant_name: null,
    category_id: null,
    images: ['/img/tv.jpg', '/img/tv-2.jpg'],
    thumbnail: '/img/tv.jpg',
    min_price: 25_000_000,
    max_price: 28_000_000,
    merchant_count: 3,
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    average_rating: 4.8,
    review_count: 12,
    storage_gb: null,
    screen_size_inch: 65,
    key_specs: { price_spread_audit: { verdict: 'ok' } },
    metadata: {},
    specifications: {
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
    },
    ...overrides,
  } as unknown as MasterProduct;
}

test('parseLeaderboardCategory accepts valid tabs and rejects non-strings, unknown tabs, and prototype keys', () => {
  assert.equal(DEFAULT_LEADERBOARD_CATEGORY, 'smartphones');
  assert.equal(parseLeaderboardCategory('smartphones'), 'smartphones');
  assert.equal(parseLeaderboardCategory('  EARBUDS\u0007 '), 'earbuds');
  assert.equal(parseLeaderboardCategory('bank-branches'), 'bank-branches');

  for (const invalid of [
    null,
    undefined,
    '',
    '   ',
    'all',
    'nope',
    '../../etc',
    123,
    {},
    [],
    Object.create(null),
    { toString: () => 'smartphones' },
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'ToString',
    'valueOf',
    'hasOwnProperty',
    'toLocaleString',
    'isPrototypeOf',
    'propertyIsEnumerable',
  ]) {
    assert.equal(parseLeaderboardCategory(invalid as never), null);
  }
});

test('getLeaderboardCategoryProducts validates categorySlug, supports deps and Object.create(null) parity, and sanitizes rows', async () => {
  let calls = 0;
  for (const badCategory of [
    null,
    undefined,
    '',
    'all',
    'unknown',
    '__proto__',
    'constructor',
    'toString',
    123,
    {},
  ]) {
    const rows = await getLeaderboardCategoryProducts(badCategory as never, {
      getItemCatalogPage: async () => {
        calls += 1;
        return [];
      },
      getCachedMasterProducts: async () => {
        calls += 1;
        return [];
      },
    });
    assert.deepEqual(rows, []);
  }
  assert.equal(calls, 0);

  const dirtyRow = makeTvProduct({ id: 'tv-1' }) as unknown as Record<
    string,
    unknown
  >;
  attachUnsafeKeys(dirtyRow);

  const badIdRow = makeTvProduct({ id: '__proto__' });
  const badSlugRow = makeTvProduct({ id: 'tv-2', slug: 'constructor' });
  const sparseRows = new Array(4) as unknown[];
  sparseRows[1] = dirtyRow;
  sparseRows[2] = null;
  sparseRows[3] = ['not-a-row'];

  const plainDeps = {
    getItemCatalogPage: async (
      readBatch: (offset: number, limit: number) => Promise<MasterProduct[]>,
      offset: number,
      limit: number,
      sort?: string
    ) => {
      assert.equal(offset, 0);
      assert.equal(limit, 100);
      assert.equal(sort, 'rating_desc');
      return readBatch(0, 100);
    },
    getCachedMasterProducts: async (params?: {
      categorySlug?: string;
      limit?: number;
      offset?: number;
      sort?: string;
    }) => {
      assert.equal(params?.categorySlug, 'tvs');
      assert.equal(params?.limit, 100);
      assert.equal(params?.offset, 0);
      assert.equal(params?.sort, 'rating_desc');
      return [
        ...sparseRows,
        badIdRow,
        badSlugRow,
        new Date(),
        'bad',
      ] as unknown as MasterProduct[];
    },
  };

  const fromPlain = await getLeaderboardCategoryProducts(
    '  TVS ' as never,
    plainDeps
  );
  const fromNullProto = await getLeaderboardCategoryProducts(
    '  TVS ' as never,
    toNullProtoDeep(plainDeps)
  );
  assert.deepEqual(fromNullProto, fromPlain);
  assert.equal(fromPlain.length, 1);
  assert.equal(fromPlain[0]?.id, 'tv-1');
  assert.equal(
    Object.prototype.hasOwnProperty.call(fromPlain[0], 'constructor'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(fromPlain[0], 'toString'),
    false
  );

  // Fallback when getItemCatalogPage returns null, and no fallback when it returns [].
  let fallbackCount = 0;
  const fallbackResult = await getLeaderboardCategoryProducts('earbuds', {
    getItemCatalogPage: async () => null,
    getCachedMasterProducts: async () => {
      fallbackCount += 1;
      return [
        makeTvProduct({ id: 'eb-1', slug: 'eb-1' }),
        { id: 'hasOwnProperty' } as unknown as MasterProduct,
      ];
    },
  });
  assert.equal(fallbackCount, 1);
  assert.deepEqual(
    fallbackResult.map((r) => r.id),
    ['eb-1']
  );

  let emptyFallbackCalls = 0;
  const emptyCatalogResult = await getLeaderboardCategoryProducts('earbuds', {
    getItemCatalogPage: async () => [],
    getCachedMasterProducts: async () => {
      emptyFallbackCalls += 1;
      return [makeTvProduct({ id: 'eb-should-not-run' })];
    },
  });
  assert.equal(emptyFallbackCalls, 0);
  assert.deepEqual(emptyCatalogResult, []);

  // Non-plain deps (array / primitive / class instance) are safely ignored when guarded.
  class CustomDeps {
    getItemCatalogPage() {
      return Promise.resolve([makeTvProduct({ id: 'class-dep-ignored' })]);
    }
  }
  const nonPlainFallback = await getLeaderboardCategoryProducts('earbuds', {
    getItemCatalogPage: 'not-a-function' as never,
    getCachedMasterProducts: async () => [makeTvProduct({ id: 'ok-1' })],
  });
  assert.deepEqual(
    nonPlainFallback.map((r) => r.id),
    ['ok-1']
  );
  // Passing malformed deps to getLeaderboardFilteredCounts rejects non-plain deps safely.
  assert.deepEqual(
    await getLeaderboardFilteredCounts(new CustomDeps() as never),
    {}
  );
});

test('getLeaderboardFilteredCounts sanitizes counts, rejects non-plain values and unsafe keys, and handles errors', async () => {
  const dirtyCounts = {
    a: 2,
    zero: 0,
    neg: -1,
    nanVal: Number.NaN,
    infVal: Number.POSITIVE_INFINITY,
    strVal: '5',
    nullVal: null,
  } as Record<string, unknown>;
  attachUnsafeKeys(dirtyCounts);

  const fromPlain = await getLeaderboardFilteredCounts({
    getCachedFilteredReviewCountsByMaster: async () =>
      dirtyCounts as Record<string, number>,
  });
  const fromNullProto = await getLeaderboardFilteredCounts(
    toNullProtoDeep({
      getCachedFilteredReviewCountsByMaster: async () =>
        dirtyCounts as Record<string, number>,
    })
  );
  assert.deepEqual(fromPlain, { a: 2, zero: 0 });
  assert.deepEqual(fromNullProto, fromPlain);

  for (const badPayload of [
    null,
    undefined,
    'invalid',
    123,
    ['a'],
    new Map([['a', 1]]),
    new Date(),
  ]) {
    assert.deepEqual(
      await getLeaderboardFilteredCounts({
        getCachedFilteredReviewCountsByMaster: async () => badPayload as never,
      }),
      {}
    );
  }

  assert.deepEqual(
    await getLeaderboardFilteredCounts({
      getCachedFilteredReviewCountsByMaster: async () => {
        throw new Error('boom');
      },
    }),
    {}
  );
});

test('filteredCountsForRows guards rows, variants, sparse arrays, unsafe keys, and achieves Object.create(null) parity', () => {
  const plainRows = [
    {
      id: 'a',
      item_variants: [{ id: 'a' }, { id: 'a2' }],
    },
    { id: 'b' },
  ] as unknown as MasterProduct[];
  const plainCounts = { a: 2, a2: 3, b: 1, other: 9 };

  const expected = { a: 5, a2: 3, b: 1 };
  assert.deepEqual(filteredCountsForRows(plainRows, plainCounts), expected);
  assert.deepEqual(
    filteredCountsForRows(
      toNullProtoDeep(plainRows),
      toNullProtoDeep(plainCounts)
    ),
    expected
  );

  // Non-array rows and non-plain counts return {}.
  assert.deepEqual(filteredCountsForRows(null as never, plainCounts), {});
  assert.deepEqual(
    filteredCountsForRows({ 0: { id: 'a' }, length: 1 } as never, plainCounts),
    {}
  );
  assert.deepEqual(filteredCountsForRows(plainRows, null as never), { a: 0 });
  assert.deepEqual(filteredCountsForRows(plainRows, ['bad'] as never), {
    a: 0,
  });

  // Malformed rows/variants and prototype keys are ignored.
  const sparseVariants = new Array(3) as unknown[];
  sparseVariants[1] = { id: 'v1', variant_key: '128gb' };
  sparseVariants[2] = { id: '__proto__', variant_key: '256gb' };

  const sparseRows = new Array(7) as unknown[];
  sparseRows[0] = null;
  sparseRows[1] = ['array-row'];
  sparseRows[2] = new Date();
  sparseRows[3] = { id: '__proto__' };
  sparseRows[4] = { id: 'constructor' };
  sparseRows[5] = { id: '   ' };
  sparseRows[6] = {
    id: 'item-1',
    item_variants: [
      ...sparseVariants,
      null,
      123,
      { id: 'v2', variant_key: 'constructor' },
      { id: 'toString' },
      { id: 'v3' },
    ],
  };

  const dirtyCounts = {
    'item-1': 1,
    v1: 4,
    v2: 100,
    v3: 2,
    __proto__: 99,
    constructor: 99,
    toString: 99,
    other: 50,
  } as Record<string, number>;

  assert.deepEqual(
    filteredCountsForRows(sparseRows as MasterProduct[], dirtyCounts),
    {
      'item-1': 7,
      v1: 4,
      v3: 2,
    }
  );
});

test('buildLeaderboardCategoryPayload guards inputs, formats once, slims rows, and preserves Object.create(null) parity', () => {
  const tvRow = makeTvProduct({
    item_variants: [
      { id: 'v1', variant_key: '65-inch' },
      { id: 'v2', variant_key: '75-inch' },
    ],
  });
  const counts = {
    [tvRow.id]: 1,
    v1: 2,
    v2: 3,
    unrelated: 99,
  };

  const plainPayload = buildLeaderboardCategoryPayload(
    'tvs',
    [tvRow],
    'vi',
    counts
  );
  const nullProtoPayload = buildLeaderboardCategoryPayload(
    'tvs',
    toNullProtoDeep([tvRow]),
    'vi',
    toNullProtoDeep(counts),
    toNullProtoDeep({ namesFormatted: false })
  );
  assert.deepEqual(nullProtoPayload, plainPayload);
  assert.equal(plainPayload.category, 'tvs');
  assert.equal(plainPayload.rows.length, 1);
  assert.equal(
    plainPayload.rows[0]?.name,
    'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
  );
  assert.deepEqual(
    (plainPayload.rows[0] as unknown as { images: string[] }).images,
    ['/img/tv.jpg']
  );
  assert.deepEqual(plainPayload.filteredReviewCounts, {
    [tvRow.id]: 6,
    v1: 2,
    v2: 3,
  });

  // Malformed category, products, locale, and options degrade safely.
  const badCategoryPayload = buildLeaderboardCategoryPayload(
    '__proto__' as never,
    [tvRow],
    'vi',
    counts
  );
  assert.deepEqual(badCategoryPayload, {
    category: DEFAULT_LEADERBOARD_CATEGORY,
    rows: [],
    filteredReviewCounts: {},
  });

  const malformedInputsPayload = buildLeaderboardCategoryPayload(
    '  TVS ' as never,
    [
      null,
      123,
      ['array'],
      new Date(),
      { id: 'constructor', slug: 'bad', name: 'Bad' },
      { id: 'ok-row', slug: '__proto__', name: 'Bad Slug' },
      tvRow,
    ] as unknown as MasterProduct[],
    null as never,
    'not-counts' as never,
    null as never
  );
  assert.equal(malformedInputsPayload.category, 'tvs');
  assert.equal(malformedInputsPayload.rows.length, 1);
  assert.equal(
    malformedInputsPayload.rows[0]?.name,
    'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
  );
  assert.deepEqual(malformedInputsPayload.filteredReviewCounts, {
    [tvRow.id]: 0,
  });

  // namesFormatted: true skips display-name formatting, while non-boolean values do not.
  const preformatted = buildLeaderboardCategoryPayload(
    'tvs',
    [tvRow],
    'vi',
    counts,
    { namesFormatted: true }
  );
  assert.equal(preformatted.rows[0]?.name, 'Samsung QA65QN70H');

  const truthyNonBoolOption = buildLeaderboardCategoryPayload(
    'tvs',
    [tvRow],
    'vi',
    counts,
    { namesFormatted: 'true' as never }
  );
  assert.equal(
    truthyNonBoolOption.rows[0]?.name,
    'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
  );
});

test('Object.prototype and Array.prototype pollution cannot leak into any leaderboard-rows export', async () => {
  const pollutedKeys = [
    'namesFormatted',
    'category_slug',
    'item_variants',
    'images',
    'id',
    'slug',
    'name',
    'metadata',
    'specifications',
    'getItemCatalogPage',
    'getCachedMasterProducts',
    'getCachedFilteredReviewCountsByMaster',
    'a2',
    'b',
    'other',
    'smartphones',
  ] as const;

  const savedObjectDescs = new Map<string, PropertyDescriptor | undefined>();
  for (const key of pollutedKeys) {
    savedObjectDescs.set(
      key,
      Object.getOwnPropertyDescriptor(Object.prototype, key)
    );
  }
  const hadArrayZero = Object.prototype.hasOwnProperty.call(Array.prototype, 0);
  const savedArrayZero = Object.getOwnPropertyDescriptor(Array.prototype, 0);

  try {
    Object.defineProperty(Object.prototype, 'namesFormatted', {
      value: true,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'category_slug', {
      value: 'tablets',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'item_variants', {
      value: [{ id: 'evil-variant', variant_key: 'evil' }],
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'images', {
      value: ['/img/evil.jpg'],
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'id', {
      value: 'evil-id',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'slug', {
      value: 'evil-slug',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'name', {
      value: 'Evil Product',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'metadata', {
      value: { category_slug: 'tablets' },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'specifications', {
      value: { category_slug: 'tablets' },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'getItemCatalogPage', {
      value: async () => [makeTvProduct({ id: 'polluted-dep-row' })],
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'getCachedMasterProducts', {
      value: async () => [makeTvProduct({ id: 'polluted-dep-row' })],
      configurable: true,
      writable: true,
    });
    Object.defineProperty(
      Object.prototype,
      'getCachedFilteredReviewCountsByMaster',
      {
        value: async () => ({ evil: 999 }),
        configurable: true,
        writable: true,
      }
    );
    Object.defineProperty(Object.prototype, 'a2', {
      value: 999,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'b', {
      value: 999,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'other', {
      value: 999,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'smartphones', {
      value: 'polluted',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Array.prototype, 0, {
      value: {
        id: 'evil-array-0',
        slug: 'evil-array-0',
        name: 'Evil Array 0',
      },
      configurable: true,
      writable: true,
    });

    // 1. parseLeaderboardCategory ignores Object.prototype.
    assert.equal(parseLeaderboardCategory('smartphones'), 'smartphones');
    assert.equal(parseLeaderboardCategory('toString'), null);

    // 2. getLeaderboardCategoryProducts ignores sparse Array.prototype[0] and Object.prototype deps.
    const sparseCatalog = new Array(2) as MasterProduct[];
    sparseCatalog[1] = makeTvProduct({ id: 'clean-tv' });
    const fetchedRows = await getLeaderboardCategoryProducts('tvs', {
      getItemCatalogPage: async () => sparseCatalog,
      getCachedMasterProducts: async () => [],
    });
    assert.deepEqual(
      fetchedRows.map((r) => r.id),
      ['clean-tv']
    );

    // 3. getLeaderboardFilteredCounts ignores inherited Object.prototype entries.
    const cleanCounts = await getLeaderboardFilteredCounts({
      getCachedFilteredReviewCountsByMaster: async () => ({ 'clean-tv': 3 }),
    });
    assert.deepEqual(cleanCounts, { 'clean-tv': 3 });
    assert.equal(
      Object.prototype.hasOwnProperty.call(cleanCounts, 'other'),
      false
    );

    // 4. filteredCountsForRows ignores sparse Array.prototype[0], Object.prototype.item_variants, and Object.prototype.a2 / b.
    const sparseCountRows = new Array(3) as MasterProduct[];
    sparseCountRows[1] = {
      id: 'a',
      item_variants: [{ id: 'a' }, { id: 'a2' }],
    } as unknown as MasterProduct;
    sparseCountRows[2] = { id: 'b' } as unknown as MasterProduct;
    assert.deepEqual(filteredCountsForRows(sparseCountRows, { a: 2 }), {
      a: 2,
    });

    // 5. buildLeaderboardCategoryPayload ignores Object.prototype.namesFormatted, item_variants, images, and Array.prototype[0].
    const baseTv = makeTvProduct({ id: 'clean-tv' }) as unknown as Record<
      string,
      unknown
    >;
    delete baseTv.images;
    const sparseImages = new Array(2) as string[];
    sparseImages[1] = '/img/real.jpg';
    baseTv.images = sparseImages;

    const sparsePayloadProducts = new Array(2) as MasterProduct[];
    sparsePayloadProducts[1] = baseTv as unknown as MasterProduct;

    const payload = buildLeaderboardCategoryPayload(
      'tvs',
      sparsePayloadProducts,
      'vi',
      { 'clean-tv': 4 },
      {}
    );
    assert.equal(payload.rows.length, 1);
    assert.equal(payload.rows[0]?.id, 'clean-tv');
    assert.equal(
      payload.rows[0]?.name,
      'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
    );
    assert.equal(
      (payload.rows[0] as unknown as { item_variants?: unknown }).item_variants,
      undefined
    );
    assert.equal(
      Object.keys(
        payload.rows[0] as unknown as Record<string, unknown>
      ).includes('item_variants'),
      false
    );
    assert.deepEqual(
      (payload.rows[0] as unknown as { images: string[] }).images,
      ['/img/real.jpg']
    );
    assert.deepEqual(payload.filteredReviewCounts, { 'clean-tv': 4 });
  } finally {
    for (const key of pollutedKeys) {
      const prev = savedObjectDescs.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    if (hadArrayZero && savedArrayZero) {
      Object.defineProperty(Array.prototype, 0, savedArrayZero);
    } else {
      delete (Array.prototype as unknown as Record<number, unknown>)[0];
    }
  }
});
