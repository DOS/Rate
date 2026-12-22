import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import type { MasterProduct } from '@repo/shared-data';
import { resetRateClientForTests } from '@/lib/rate-api';
import { VALID_LEADERBOARD_CATEGORIES } from '@/lib/leaderboard-engine';
import { resolveHubPreviewItemHref } from '@/lib/leaderboard-hub';
import {
  DEFAULT_LEADERBOARD_CATEGORY,
  buildLeaderboardCategoryPayload,
  buildLeaderboardHubPreviews,
  filteredCountsForRows,
  getLeaderboardCategoryProducts,
  getLeaderboardCategoryViewCounts,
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

test('buildLeaderboardHubPreviews omits empty/null optional fields and default/single-variant metadata while preserving non-default pin data (DOS/Rate#4081)', () => {
  const minimalOrgRow = {
    id: 'org-1',
    slug: 'vietcombank',
    name: 'Vietcombank',
    brand: '   ',
    entity_type: 'organization',
    images: [],
    thumbnail: '',
    min_price: 0,
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    authentic_review_count: 15,
    total_reviews: 15,
    expert_rating: null,
    item_slug: null,
    variant_key: 'standard',
    variant_count: 1,
    default_variant_id: 'org-1',
    metadata: {},
  } as unknown as MasterProduct;

  const defaultMultiVariantRow = makeTvProduct({
    id: 'tv-default',
    slug: 'lg-oled-c4-55',
    name: 'LG OLED C4 55',
    brand: 'LG',
    item_slug: 'lg-oled-c4',
    variant_key: '55-inch',
    variant_count: 3,
    default_variant_id: 'tv-default',
    expert_rating: 9.2,
    authentic_review_count: 42,
    total_reviews: 42,
  });

  const nonDefaultMultiVariantRow = makeTvProduct({
    id: 'tv-65',
    slug: 'lg-oled-c4-65',
    name: 'LG OLED C4 65',
    brand: 'LG',
    item_slug: 'lg-oled-c4',
    variant_key: '65-inch',
    variant_count: 3,
    default_variant_id: 'tv-default',
    expert_rating: 9.4,
    authentic_review_count: 30,
    total_reviews: 30,
  });

  const nonDefaultSingleCountFallbackRow = makeTvProduct({
    id: 'tv-special',
    slug: 'sony-bravia-8-special',
    name: 'Sony Bravia 8 Special',
    brand: 'Sony',
    item_slug: 'sony-bravia-8',
    variant_key: 'special',
    variant_count: 1,
    default_variant_id: 'tv-sony-default',
    expert_rating: 0,
    authentic_review_count: 10,
    total_reviews: 10,
    thumbnail: '',
    images: [],
    min_price: 0,
  });

  const previews = buildLeaderboardHubPreviews(
    [
      [
        nonDefaultMultiVariantRow,
        defaultMultiVariantRow,
        minimalOrgRow,
        nonDefaultSingleCountFallbackRow,
      ],
    ],
    'vi',
    {}
  );
  assert.equal(previews.length, 1);
  const itemsById = new Map(previews[0]!.items.map((item) => [item.id, item]));

  // Minimal / single-variant item omits all empty/null/default keys from JSON payload.
  const orgItem = itemsById.get('org-1')!;
  assert.ok(orgItem);
  for (const omittedKey of [
    'itemSlug',
    'variantKey',
    'variantCount',
    'defaultVariantId',
    'brand',
    'thumbnail',
    'expertScore10',
    'priceText',
  ] as const) {
    assert.equal(
      Object.hasOwn(orgItem, omittedKey),
      false,
      `minimal item must omit ${omittedKey}`
    );
  }
  // Cross-category inferred href (/bank-savings/vietcombank != /smartphones/vietcombank) is preserved.
  assert.equal(
    resolveHubPreviewItemHref(previews[0]!.slug, orgItem),
    '/bank-savings/vietcombank'
  );
  assert.equal(
    Object.hasOwn(previews[0]!, 'activityScore'),
    false,
    'hub preview must omit internal-only activityScore'
  );
  assert.equal(
    Object.hasOwn(previews[0]!, 'viewCount'),
    false,
    'hub preview must omit zero viewCount'
  );
  assert.equal(orgItem.userScore5, 4.5);
  assert.equal(orgItem.authenticCount, 15);

  // Confirmed default variant omits variantKey, variantCount, and defaultVariantId while keeping itemSlug + non-empty display fields.
  const defaultItem = itemsById.get('tv-default')!;
  assert.ok(defaultItem);
  assert.equal(defaultItem.itemSlug, 'lg-oled-c4');
  assert.equal(defaultItem.brand, 'LG');
  assert.equal(defaultItem.thumbnail, '/img/tv.jpg');
  assert.equal(defaultItem.expertScore10, 9.2);
  assert.ok(defaultItem.priceText && defaultItem.priceText.length > 0);
  assert.equal(Object.hasOwn(defaultItem, 'variantKey'), false);
  assert.equal(Object.hasOwn(defaultItem, 'variantCount'), false);
  assert.equal(Object.hasOwn(defaultItem, 'defaultVariantId'), false);

  // Multi-variant non-default item preserves variantCount + variantKey and omits redundant defaultVariantId.
  const nonDefaultItem = itemsById.get('tv-65')!;
  assert.ok(nonDefaultItem);
  assert.equal(nonDefaultItem.itemSlug, 'lg-oled-c4');
  assert.equal(nonDefaultItem.variantKey, '65-inch');
  assert.equal(nonDefaultItem.variantCount, 3);
  assert.equal(Object.hasOwn(nonDefaultItem, 'defaultVariantId'), false);

  // Non-default item whose variantCount <= 1 still preserves defaultVariantId + variantKey for compare-pin fallback, while omitting variantCount and empty fields.
  const fallbackPinItem = itemsById.get('tv-special')!;
  assert.ok(fallbackPinItem);
  assert.equal(fallbackPinItem.itemSlug, 'sony-bravia-8');
  assert.equal(fallbackPinItem.variantKey, 'special');
  assert.equal(fallbackPinItem.defaultVariantId, 'tv-sony-default');
  assert.equal(Object.hasOwn(fallbackPinItem, 'variantCount'), false);
  assert.equal(Object.hasOwn(fallbackPinItem, 'expertScore10'), false);
  assert.equal(Object.hasOwn(fallbackPinItem, 'thumbnail'), false);
  assert.equal(Object.hasOwn(fallbackPinItem, 'priceText'), false);

  // Measurable Flight/JSON payload reduction across 38 categories x 5 items (190 items).
  const fullCategoryBatch: MasterProduct[][] = Array.from(
    { length: 38 },
    (_, catIdx) =>
      Array.from({ length: 5 }, (__, itemIdx) => ({
        id: `00000000-0000-4000-8000-${String(catIdx * 10 + itemIdx).padStart(12, '0')}`,
        slug: `item-${catIdx}-${itemIdx}`,
        name: `Sample Item ${catIdx}-${itemIdx}`,
        brand: itemIdx % 2 === 0 ? 'Acme' : '',
        entity_type: catIdx >= 12 ? 'organization' : 'product',
        images: itemIdx < 2 ? [`/img/item-${catIdx}-${itemIdx}.webp`] : [],
        thumbnail: itemIdx < 2 ? `/img/item-${catIdx}-${itemIdx}.webp` : '',
        min_price: catIdx < 12 ? 12_990_000 : 0,
        rating_score: 4.6,
        user_rating_weighted: 4.6,
        average_rating: 4.6,
        authentic_review_count: 10 + itemIdx,
        total_reviews: 10 + itemIdx,
        expert_rating: catIdx < 8 ? 8.8 : null,
        item_slug: null,
        variant_count: 1,
        default_variant_id: `00000000-0000-4000-8000-${String(catIdx * 10 + itemIdx).padStart(12, '0')}`,
        metadata: { category_slug: VALID_LEADERBOARD_CATEGORIES[catIdx] },
      })) as unknown as MasterProduct[]
  );

  const slimPreviews = buildLeaderboardHubPreviews(fullCategoryBatch, 'vi', {});
  assert.equal(slimPreviews.length, 38);
  for (const preview of slimPreviews) {
    assert.equal(Object.hasOwn(preview, 'activityScore'), false);
    assert.equal(Object.hasOwn(preview, 'viewCount'), false);
    for (const item of preview.items) {
      assert.equal(
        Object.hasOwn(item, 'productHref'),
        false,
        `default canonical productHref must be omitted for ${preview.slug}/${item.slug}`
      );
      assert.equal(
        resolveHubPreviewItemHref(preview.slug, item),
        `/${preview.slug}/${item.slug}`
      );
    }
  }
  const slimBytes = Buffer.byteLength(JSON.stringify(slimPreviews), 'utf8');
  const legacyExpanded = slimPreviews.map((preview) => ({
    ...preview,
    viewCount: preview.viewCount ?? 0,
    activityScore: 100,
    items: preview.items.map((item) => ({
      id: item.id,
      slug: item.slug,
      itemSlug: item.itemSlug ?? null,
      variantCount: item.variantCount ?? 1,
      defaultVariantId: item.defaultVariantId ?? item.id,
      name: item.name,
      brand: item.brand ?? '',
      productHref: resolveHubPreviewItemHref(preview.slug, item),
      thumbnail: item.thumbnail ?? '',
      userScore5: item.userScore5 ?? 0,
      expertScore10: item.expertScore10 ?? null,
      authenticCount: item.authenticCount ?? 0,
      priceText: item.priceText ?? null,
    })),
  }));
  const legacyBytes = Buffer.byteLength(JSON.stringify(legacyExpanded), 'utf8');
  assert.ok(
    slimBytes < legacyBytes * 0.65,
    `Expected >= 35% Flight JSON payload reduction across 190 hub items (slim=${slimBytes}B, legacy=${legacyBytes}B)`
  );
});

test('getLeaderboardCategoryViewCounts reads total_views bigint strings and numbers from get_most_viewed_categories and orders hub previews by views', async () => {
  let capturedArgs: Record<string, unknown> | null = null;
  const counts = await getLeaderboardCategoryViewCounts({
    days: 30,
    limit: 50,
    client: {
      rpc: async (fn, args) => {
        assert.equal(fn, 'get_most_viewed_categories');
        capturedArgs = args;
        return {
          data: (() => {
            const rows: Array<Record<string, unknown>> = [];
            rows[0] = { category_slug: 'laptops', total_views: '4820' };
            rows[2] = { category_slug: 'smartphones', total_views: 1950 };
            rows[3] = { category_slug: 'earbuds', view_count: 310 };
            rows[4] = { category_slug: 'tablets', views: '85' };
            rows[5] = { category_slug: 'cafes', total_views: 0 };
            rows[6] = { category_slug: 'hotels', total_views: true };
            rows[7] = { category_slug: 'unknown-category', total_views: 9999 };
            rows[8] = { category_slug: '__proto__', total_views: 9999 };
            rows[9] = {
              category_slug: 'smartwatches',
              total_views: BigInt(640),
            };
            rows[10] = {
              category_slug: 'restaurants',
              total_views: BigInt(0),
            };
            rows[11] = {
              category_slug: 'banks',
              total_views: BigInt(-5),
            };
            rows[12] = {
              category_slug: 'monitors',
              total_views: BigInt(Number.MAX_SAFE_INTEGER) + BigInt(100),
            };
            return rows;
          })(),
          error: null,
        };
      },
    },
  });

  assert.deepEqual(capturedArgs, { p_days: 30, p_limit: 50 });
  assert.deepEqual(counts, {
    laptops: 4820,
    smartphones: 1950,
    smartwatches: 640,
    earbuds: 310,
    tablets: 85,
    monitors: Number.MAX_SAFE_INTEGER,
  });

  // Verify fail-open fallback on RPC error.
  const failedCounts = await getLeaderboardCategoryViewCounts({
    client: {
      rpc: async () => ({
        data: null,
        error: { message: 'rpc failed' },
      }),
    },
  });
  assert.deepEqual(failedCounts, {});

  // Verify buildLeaderboardHubPreviews sorts higher viewCount categories ahead of higher review activity.
  const makeRow = (id: string, slug: string, reviews: number): MasterProduct =>
    ({
      id,
      slug,
      name: `Model ${slug}`,
      brand: 'Acme',
      entity_type: 'product',
      images: [],
      thumbnail: '',
      min_price: 10_000_000,
      rating_score: 4.5,
      user_rating_weighted: 4.5,
      average_rating: 4.5,
      authentic_review_count: reviews,
      total_reviews: reviews,
      expert_rating: null,
      metadata: {},
    }) as unknown as MasterProduct;

  // Index 0 = smartphones, Index 1 = tablets, Index 2 = laptops
  const previews = buildLeaderboardHubPreviews(
    [
      [makeRow('00000000-0000-4000-8000-000000000001', 'phone-1', 500)],
      [makeRow('00000000-0000-4000-8000-000000000002', 'tablet-1', 50)],
      [makeRow('00000000-0000-4000-8000-000000000003', 'laptop-1', 10)],
    ],
    'vi',
    {},
    counts
  );

  assert.deepEqual(
    previews.map((p) => ({ slug: p.slug, viewCount: p.viewCount })),
    [
      { slug: 'laptops', viewCount: 4820 },
      { slug: 'smartphones', viewCount: 1950 },
      { slug: 'tablets', viewCount: 85 },
    ]
  );
});
