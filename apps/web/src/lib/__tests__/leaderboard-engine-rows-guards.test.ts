import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';
import {
  buildLeaderboardItemListElements,
  buildPopular1v1BattlesForCategory,
  categoryCriteriaForSlug,
  comparePositiveMinPrices,
  computeCategoryCriteriaScores,
  computeJReviewsCriteriaScores,
  computeProductStandingInCategory,
  leaderboardSpecsOnly,
  normalizeLeaderboardCategory,
  normalizeLeaderboardCriterion,
  normalizeLeaderboardPriceSegment,
  rankMasterProductsForLeaderboard,
  scoreMasterProductForLeaderboard,
  sharedScoredCriteria,
  weightedCriteriaScore5,
  type LeaderboardCriteriaBreakdown,
} from '@/lib/leaderboard-engine';
import {
  DEFAULT_LEADERBOARD_CATEGORY,
  buildLeaderboardCategoryPayload,
  filteredCountsForRows,
  getLeaderboardCategoryProducts,
  getLeaderboardFilteredCounts,
  parseLeaderboardCategory,
} from '@/server/rate/leaderboard-rows';
import { createHoleWatch } from './sparse-guard';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

beforeEach(() => {
  mock.method(globalThis, 'fetch', async () => Response.json([]));
});

afterEach(() => {
  mock.restoreAll();
});

function makeProduct(overrides: Record<string, unknown> = {}): MasterProduct {
  return {
    id: 'prod-alpha',
    slug: 'phone-alpha',
    name: 'Phone Alpha',
    brand: 'AlphaBrand',
    model: 'Alpha 1',
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    expert_rating: 8.8,
    authentic_review_count: 35,
    total_reviews: 35,
    min_price: 18_000_000,
    max_price: 20_000_000,
    merchant_count: 4,
    images: ['/img/phone-alpha.jpg'],
    thumbnail: '/img/phone-alpha.jpg',
    metadata: { category_slug: 'smartphones' },
    specifications: {
      category_slug: 'smartphones',
      display: { refresh_rate_hz: 120, type: 'OLED' },
    },
    criteria_scores: {
      display: { writers: 8, score: 4.6 },
      screen: { writers: 8, score: 4.6 },
      performance: { writers: 8, score: 4.8 },
      camera: { writers: 8, score: 4.5 },
      battery: { writers: 8, score: 4.4 },
      value: { writers: 8, score: 4.3 },
    },
    expert_criteria_scores: {
      display: 9,
      performance: 9.2,
      camera: 8.6,
      battery: 8.4,
      value: 8.0,
    },
    ...overrides,
  } as unknown as MasterProduct;
}

class CustomRecord {
  id = 'custom-id';
  slug = 'custom-phone';
  name = 'Custom Phone';
  rating_score = 4.9;
  min_price = 10_000_000;
  screen = 5;
}

describe('leaderboard-engine and server leaderboard-rows guards (#3215)', () => {
  it('preserves server-only boundary, client safety, no spread Math.min/max, and ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const engineSrc = readFileSync(
      path.resolve(dir, '../leaderboard-engine.ts'),
      'utf8'
    );
    const rowsSrc = readFileSync(
      path.resolve(dir, '../../server/rate/leaderboard-rows.ts'),
      'utf8'
    );

    assert.equal(
      rowsSrc.startsWith("import 'server-only';"),
      true,
      "leaderboard-rows.ts must start with import 'server-only';"
    );
    assert.doesNotMatch(engineSrc, /['"]node:/);
    assert.doesNotMatch(engineSrc, /Math\.(?:min|max)\(\s*\.\.\./);
    assert.doesNotMatch(rowsSrc, /Math\.(?:min|max)\(\s*\.\.\./);
    assert.doesNotMatch(engineSrc, /[\u2013\u2014]/);
    assert.doesNotMatch(rowsSrc, /[\u2013\u2014]/);
  });

  it('rejects null, primitives, non-plain objects, and revoked Proxies across engine and server rows', async () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const invalidRecords: unknown[] = [
      null,
      undefined,
      0,
      42,
      'smartphones',
      true,
      Symbol('bad'),
      new Date(),
      new Map([['id', 'x']]),
      new Set(['x']),
      /regex/,
      new CustomRecord(),
      ['array-not-record'],
      revObj.proxy,
      revArr.proxy,
    ];

    for (const bad of invalidRecords) {
      assert.deepEqual(leaderboardSpecsOnly(bad), {});
      assert.deepEqual(
        computeJReviewsCriteriaScores(bad as unknown as MasterProduct),
        {
          screen: null,
          performance: null,
          camera: null,
          battery: null,
          value: null,
        }
      );
      assert.equal(
        weightedCriteriaScore5(bad as unknown as Record<string, number>, {
          screen: 1,
        }),
        null
      );
      assert.deepEqual(
        sharedScoredCriteria(bad as unknown as LeaderboardCriteriaBreakdown, {
          screen: 4.5,
          performance: null,
          camera: null,
          battery: null,
          value: null,
        }),
        []
      );
      assert.deepEqual(
        computeProductStandingInCategory(bad as unknown as MasterProduct, [
          makeProduct(),
        ]),
        []
      );
      assert.deepEqual(
        rankMasterProductsForLeaderboard(bad as unknown as MasterProduct[]),
        []
      );
      assert.deepEqual(
        buildPopular1v1BattlesForCategory(
          bad as unknown as MasterProduct[],
          'smartphones'
        ),
        []
      );
      assert.deepEqual(
        buildLeaderboardItemListElements(
          bad as unknown as MasterProduct[],
          'https://rate.vn'
        ),
        { orderedProducts: [], itemListElements: [] }
      );
      assert.deepEqual(
        filteredCountsForRows(bad as unknown as MasterProduct[], {
          'prod-alpha': 3,
        }),
        {}
      );
      const badPayload = buildLeaderboardCategoryPayload(
        'smartphones',
        bad as unknown as MasterProduct[],
        'vi',
        bad as unknown as Record<string, number>,
        bad as unknown as { namesFormatted?: boolean }
      );
      assert.equal(badPayload.category, 'smartphones');
      assert.deepEqual(badPayload.rows, []);
      assert.deepEqual(badPayload.filteredReviewCounts, {});
    }

    assert.equal(parseLeaderboardCategory(revObj.proxy as never), null);
    assert.deepEqual(
      await getLeaderboardCategoryProducts(revObj.proxy as never),
      []
    );
    assert.deepEqual(
      await getLeaderboardCategoryProducts('smartphones', {
        getItemCatalogPage: async () => [revObj.proxy, revArr.proxy] as never,
        getCachedMasterProducts: async () => [],
      }),
      []
    );
    assert.deepEqual(
      await getLeaderboardCategoryProducts(
        'smartphones',
        revObj.proxy as never
      ),
      []
    );
    assert.deepEqual(
      await getLeaderboardFilteredCounts({
        getCachedFilteredReviewCountsByMaster: async () =>
          revObj.proxy as never,
      }),
      {}
    );
    assert.deepEqual(
      await getLeaderboardFilteredCounts(revObj.proxy as never),
      {}
    );
  });

  it('isolates throwing getters across engine and server leaderboard-rows helpers', async () => {
    const throwingProduct = makeProduct() as unknown as Record<string, unknown>;
    Object.defineProperty(throwingProduct, 'expert_rating', {
      enumerable: true,
      get() {
        throw new Error('boom:expert_rating');
      },
    });
    Object.defineProperty(throwingProduct, 'min_price', {
      enumerable: true,
      get() {
        throw new Error('boom:min_price');
      },
    });
    Object.defineProperty(throwingProduct, 'metadata', {
      enumerable: true,
      get() {
        throw new Error('boom:metadata');
      },
    });

    const throwingSlotArray: unknown[] = [makeProduct()];
    Object.defineProperty(throwingSlotArray, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:slot-1');
      },
    });
    throwingSlotArray[2] = throwingProduct;

    const throwingOptions: Record<string, unknown> = {};
    Object.defineProperty(throwingOptions, 'limit', {
      enumerable: true,
      get() {
        throw new Error('boom:limit');
      },
    });
    Object.defineProperty(throwingOptions, 'namesFormatted', {
      enumerable: true,
      get() {
        throw new Error('boom:namesFormatted');
      },
    });

    const throwingCounts: Record<string, unknown> = { 'prod-alpha': 4 };
    Object.defineProperty(throwingCounts, 'bad-key', {
      enumerable: true,
      get() {
        throw new Error('boom:count');
      },
    });

    const ranked = rankMasterProductsForLeaderboard(
      throwingSlotArray as unknown as MasterProduct[],
      throwingOptions as never
    );
    assert.equal(ranked.length, 2);

    const counts = filteredCountsForRows(
      throwingSlotArray as unknown as MasterProduct[],
      throwingCounts as unknown as Record<string, number>
    );
    assert.equal(counts['prod-alpha'], 4);

    const payload = buildLeaderboardCategoryPayload(
      'smartphones',
      throwingSlotArray as unknown as MasterProduct[],
      'vi',
      throwingCounts as unknown as Record<string, number>,
      throwingOptions as never
    );
    assert.equal(payload.category, 'smartphones');
    assert.equal(payload.rows.length, 2);
    assert.equal(payload.filteredReviewCounts['prod-alpha'], 4);

    const throwingDeps: Record<string, unknown> = {};
    Object.defineProperty(
      throwingDeps,
      'getCachedFilteredReviewCountsByMaster',
      {
        enumerable: true,
        get() {
          throw new Error('boom:dep');
        },
      }
    );
    assert.deepEqual(
      await getLeaderboardFilteredCounts(throwingDeps as never),
      {}
    );
  });

  it('prevents sparse-array hole-scanning deterministically with createHoleWatch()', async () => {
    const watch = createHoleWatch();

    const p1 = makeProduct({
      id: 'sparse-1',
      slug: 'sparse-phone-1',
      name: 'Sparse Phone 1',
      rating_score: 4.8,
      user_rating_weighted: 4.8,
      min_price: 16_000_000,
    });
    const p2 = makeProduct({
      id: 'sparse-2',
      slug: 'sparse-phone-2',
      name: 'Sparse Phone 2',
      rating_score: 4.5,
      user_rating_weighted: 4.5,
      min_price: 19_000_000,
    });

    const hugeImages = new Array<string>(10_000_000);
    hugeImages[9_999_999] = '/img/sparse-real.jpg';
    const hugeVariants = new Array<Record<string, unknown>>(10_000_000);
    hugeVariants[9_999_998] = { id: 'sparse-v1', variant_key: '256gb' };

    const p1WithSparseNested = makeProduct({
      id: 'sparse-1',
      slug: 'sparse-phone-1',
      name: 'Sparse Phone 1',
      images: watch.track(hugeImages),
      item_variants: watch.track(hugeVariants),
    });

    const hugeProducts = new Array<MasterProduct>(10_000_000);
    hugeProducts[0] = p1WithSparseNested;
    hugeProducts[9_999_999] = p2;
    const trackedProducts = watch.track(hugeProducts);

    const hugeOnly = new Array<string>(10_000_000);
    hugeOnly[9_999_999] = 'screen';

    // Engine functions
    const ranked = rankMasterProductsForLeaderboard(trackedProducts, {
      category: 'smartphones',
    });
    const battles = buildPopular1v1BattlesForCategory(
      trackedProducts,
      'smartphones',
      2
    );
    const standing = computeProductStandingInCategory(p1, trackedProducts);
    const list = buildLeaderboardItemListElements(
      trackedProducts,
      'https://rate.vn'
    );
    const weighted = weightedCriteriaScore5(
      { screen: 4.6 },
      { screen: 2 },
      watch.track(hugeOnly)
    );

    // Server leaderboard-rows functions
    const fetched = await getLeaderboardCategoryProducts('smartphones', {
      getItemCatalogPage: async () => trackedProducts,
      getCachedMasterProducts: async () => [],
    });
    const rowCounts = filteredCountsForRows(trackedProducts, {
      'sparse-1': 2,
      'sparse-v1': 3,
      'sparse-2': 1,
    });
    const payload = buildLeaderboardCategoryPayload(
      'smartphones',
      trackedProducts,
      'vi',
      { 'sparse-1': 2, 'sparse-v1': 3, 'sparse-2': 1 }
    );

    assert.deepEqual(
      ranked.map((r) => r.slug),
      ['sparse-phone-1', 'sparse-phone-2']
    );
    assert.equal(battles.length, 1);
    assert.ok(standing.length >= 1);
    assert.equal(list.itemListElements.length, 2);
    assert.equal(weighted, 4.6);
    assert.deepEqual(
      fetched.map((r) => r.id),
      ['sparse-1', 'sparse-2']
    );
    assert.deepEqual(rowCounts, {
      'sparse-1': 5,
      'sparse-v1': 3,
      'sparse-2': 1,
    });
    assert.equal(payload.rows.length, 2);
    assert.deepEqual(payload.filteredReviewCounts, {
      'sparse-1': 5,
      'sparse-v1': 3,
      'sparse-2': 1,
    });

    watch.assertNoHoleScan();
  });

  it('survives Object.prototype.get/set and Array.prototype[0] setter pollution', async () => {
    const readCleanCounts = async (): Promise<Record<string, number>> => ({
      'clean-1': 2,
    });
    const pollutedGetFn = () => 'polluted-get';
    const pollutedSetFn = () => {
      throw new Error('polluted-set-triggered');
    };
    const arrSetterFn = () => {
      throw new Error('polluted-array-setter');
    };
    const arrGetterFn = () => ({ id: 'evil-arr-0' });
    const makeNullDesc = (props: PropertyDescriptor): PropertyDescriptor =>
      Object.assign(Object.create(null) as PropertyDescriptor, props);

    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;
    const savedGet = Object.getOwnPropertyDescriptor(objProto, 'get');
    const savedSet = Object.getOwnPropertyDescriptor(objProto, 'set');
    const savedVariants = Object.getOwnPropertyDescriptor(
      objProto,
      'item_variants'
    );
    const savedArr0 = Object.getOwnPropertyDescriptor(arrProto, 0);

    try {
      Object.defineProperty(
        objProto,
        'get',
        makeNullDesc({
          value: pollutedGetFn,
          configurable: true,
          writable: true,
        })
      );
      Object.defineProperty(
        objProto,
        'set',
        makeNullDesc({
          value: pollutedSetFn,
          configurable: true,
          writable: true,
        })
      );
      Object.defineProperty(
        objProto,
        'item_variants',
        makeNullDesc({
          value: [{ id: 'evil-variant' }],
          configurable: true,
          writable: true,
        })
      );
      Object.defineProperty(
        arrProto,
        0,
        makeNullDesc({
          configurable: true,
          set: arrSetterFn,
          get: arrGetterFn,
        })
      );

      const p1 = makeProduct({ id: 'clean-1', slug: 'clean-phone-1' });
      const p2 = makeProduct({
        id: 'clean-2',
        slug: 'clean-phone-2',
        rating_score: 4.4,
        user_rating_weighted: 4.4,
      });

      const ranked = rankMasterProductsForLeaderboard([p1, p2], {
        category: 'smartphones',
      });
      assert.equal(ranked.length, 2);

      assert.equal(normalizeLeaderboardCriterion('__proto__'), 'combined');
      assert.equal(normalizeLeaderboardCategory('constructor'), 'smartphones');
      assert.equal(normalizeLeaderboardPriceSegment('prototype'), 'all');
      assert.ok(categoryCriteriaForSlug('__proto__').length >= 1);
      assert.ok(
        computeCategoryCriteriaScores(p1, 3, '__proto__') !== undefined
      );

      const rowCounts = filteredCountsForRows([p1, p2], {
        'clean-1': 3,
        'clean-2': 1,
      });
      assert.deepEqual(rowCounts, { 'clean-1': 3, 'clean-2': 1 });

      // Switch Array.prototype[0] from throwing setter to polluted data value
      // before calling external formatters and async test awaits (node:test uses Array.push).
      Object.defineProperty(
        arrProto,
        0,
        makeNullDesc({
          value: { id: 'evil-arr-0' },
          configurable: true,
          writable: true,
        })
      );

      const payload = buildLeaderboardCategoryPayload(
        'smartphones',
        [p1, p2],
        'vi',
        { 'clean-1': 3, 'clean-2': 1 }
      );
      assert.equal(payload.rows.length, 2);
      assert.equal(
        (payload.rows[0] as unknown as { item_variants?: unknown })
          .item_variants,
        undefined
      );
      assert.deepEqual(payload.filteredReviewCounts, {
        'clean-1': 3,
        'clean-2': 1,
      });

      const counts = await getLeaderboardFilteredCounts({
        getCachedFilteredReviewCountsByMaster: readCleanCounts,
      });
      assert.deepEqual(counts, { 'clean-1': 2 });
    } finally {
      if (savedGet) Object.defineProperty(objProto, 'get', savedGet);
      else delete objProto.get;
      if (savedSet) Object.defineProperty(objProto, 'set', savedSet);
      else delete objProto.set;
      if (savedVariants) {
        Object.defineProperty(objProto, 'item_variants', savedVariants);
      } else {
        delete objProto.item_variants;
      }
      if (savedArr0) Object.defineProperty(arrProto, 0, savedArr0);
      else delete arrProto[0];
    }
  });

  it('guards NaN, Infinity, -0, negative values, and lone surrogates cleanly', async () => {
    const toxicProduct = makeProduct({
      id: 'toxic-1',
      slug: 'toxic-phone',
      rating_score: Number.NaN,
      user_rating_weighted: Number.POSITIVE_INFINITY,
      average_rating: -0,
      expert_rating: Number.NEGATIVE_INFINITY,
      min_price: -5_000_000,
      max_price: Number.NaN,
      merchant_count: -3,
      authentic_review_count: -0,
      total_reviews: Number.POSITIVE_INFINITY,
      criteria_scores: {
        display: { writers: -1, score: Number.NaN },
        performance: { writers: 8, score: Number.POSITIVE_INFINITY },
        camera: { writers: 8, score: -0 },
        battery: { writers: 8, score: -3 },
        value: { writers: Number.NaN, score: 4.5 },
      },
      expert_criteria_scores: {
        display: Number.NaN,
        performance: Number.POSITIVE_INFINITY,
        camera: -0,
        battery: -5,
        value: Number.NEGATIVE_INFINITY,
      },
    });

    const scored = scoreMasterProductForLeaderboard(toxicProduct, 'combined', {
      'toxic-1': -0,
    });
    assert.equal(Object.is(scored.userScore5, 0), true);
    assert.equal(scored.expertScore10, null);
    assert.equal(Object.is(scored.combinedScore5, 0), true);
    assert.equal(Object.is(scored.activeScore5, 0), true);
    assert.equal(Object.is(scored.minPrice, 0), true);
    assert.equal(Object.is(scored.maxPrice, 0), true);
    assert.equal(Object.is(scored.merchantCount, 0), true);
    assert.equal(Object.is(scored.authenticReviewCount, 0), true);
    assert.equal(Object.is(scored.filteredNoiseReviewCount, 0), true);

    assert.equal(
      weightedCriteriaScore5(
        { screen: Number.NaN, camera: -0, battery: -4, value: Infinity },
        { screen: 1, camera: 1, battery: 1, value: 1 }
      ),
      null
    );
    assert.equal(comparePositiveMinPrices(-0, Number.NaN), 'unknown');
    assert.equal(
      comparePositiveMinPrices(Number.POSITIVE_INFINITY, 10_000_000),
      'B'
    );

    // Server leaderboard-rows numeric & lone-surrogate guards
    const sanitizedCounts = await getLeaderboardFilteredCounts({
      getCachedFilteredReviewCountsByMaster: async () =>
        ({
          'neg-zero': -0,
          'pos-ok': 5,
          'neg-bad': -1,
          'nan-bad': Number.NaN,
          'inf-bad': Number.POSITIVE_INFINITY,
          '\uD800bad': 9,
        }) as Record<string, number>,
    });
    assert.equal(Object.is(sanitizedCounts['neg-zero'], 0), true);
    assert.equal(sanitizedCounts['pos-ok'], 5);
    assert.equal('neg-bad' in sanitizedCounts, false);
    assert.equal('nan-bad' in sanitizedCounts, false);
    assert.equal('inf-bad' in sanitizedCounts, false);
    assert.equal('\uD800bad' in sanitizedCounts, false);

    assert.equal(parseLeaderboardCategory('smartphones\uD800'), null);
    const loneSurrogatePayload = buildLeaderboardCategoryPayload(
      'smartphones\uD800' as never,
      [toxicProduct],
      'en\uD800',
      { 'toxic-1': -0 }
    );
    assert.equal(loneSurrogatePayload.category, DEFAULT_LEADERBOARD_CATEGORY);
    assert.deepEqual(loneSurrogatePayload.rows, []);

    const cleanedPayload = buildLeaderboardCategoryPayload(
      'smartphones',
      [toxicProduct],
      'en\uD800',
      { 'toxic-1': -0 }
    );
    assert.equal(cleanedPayload.rows.length, 1);
    const cleanedRow = cleanedPayload.rows[0] as unknown as Record<
      string,
      unknown
    >;
    assert.equal(cleanedRow.min_price, undefined);
    assert.equal(cleanedRow.max_price, undefined);
    assert.equal(cleanedRow.rating_score, undefined);
    assert.equal(cleanedRow.merchant_count, undefined);
    assert.equal(
      Object.is(cleanedPayload.filteredReviewCounts['toxic-1'], 0),
      true
    );
  });
});
