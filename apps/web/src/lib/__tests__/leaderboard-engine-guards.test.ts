import assert from 'node:assert/strict';
import { createHoleWatch } from './sparse-guard';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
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
import type { MasterProduct } from '@/lib/rate-api';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeProduct(overrides: Record<string, unknown> = {}): MasterProduct {
  return {
    id: 'prod-1',
    slug: 'phone-alpha',
    name: 'Phone Alpha',
    brand: 'AlphaBrand',
    model: 'Alpha 1',
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    expert_rating: 8.8,
    authentic_review_count: 42,
    total_reviews: 42,
    min_price: 18_000_000,
    max_price: 20_000_000,
    merchant_count: 5,
    metadata: { category_slug: 'smartphones' },
    specifications: {
      category_slug: 'smartphones',
      display: { refresh_rate_hz: 120, type: 'OLED' },
    },
    criteria_scores: {
      display: { writers: 8, score: 4.5 },
      screen: { writers: 8, score: 4.5 },
      performance: { writers: 8, score: 4.7 },
      camera: { writers: 8, score: 4.4 },
      battery: { writers: 8, score: 4.3 },
      value: { writers: 8, score: 4.2 },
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

class FakeProductInstance {
  id = 'class-prod';
  slug = 'class-phone';
  name = 'Class Phone';
  brand = 'ClassBrand';
  model = 'ClassModel';
  rating_score = 4.9;
  user_rating_weighted = 4.9;
  expert_rating = 9.6;
  min_price = 12_000_000;
  max_price = 14_000_000;
  merchant_count = 3;
  authentic_review_count = 100;
  screen = 5;
  performance = 5;
  camera = 5;
  battery = 5;
  value = 5;
  category_slug = 'smartphones';
}

describe('leaderboard-engine prototype and ranking guards (DOS/Rate#3056)', () => {
  it('stays client-safe with zero node:* imports', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(
      path.resolve(dir, '../leaderboard-engine.ts'),
      'utf8'
    );
    assert.doesNotMatch(src, /['"]node:/);
  });

  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, revoked Proxies)', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      slug: 'date-phone',
      name: 'Date Phone',
      rating_score: 4.9,
      screen: 5,
      category_slug: 'earbuds',
      display: { refresh_rate_hz: 120 },
    });
    const mapObj = Object.assign(new Map(), {
      slug: 'map-phone',
      rating_score: 4.9,
      screen: 5,
      category_slug: 'earbuds',
    });
    const setObj = Object.assign(new Set(), {
      slug: 'set-phone',
      rating_score: 4.9,
      screen: 5,
    });
    const regexObj = Object.assign(/abc/, {
      slug: 'regex-phone',
      rating_score: 4.9,
      screen: 5,
    });
    const classObj = new FakeProductInstance();

    const badRecords = [
      null,
      undefined,
      42,
      'text',
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      revObj.proxy,
    ];

    for (const bad of badRecords) {
      assert.deepEqual(leaderboardSpecsOnly(bad), {});

      const catScores = computeCategoryCriteriaScores(
        bad as unknown as MasterProduct
      );
      assert.ok(Object.values(catScores).every((v) => v === null));

      const legacyScores = computeJReviewsCriteriaScores(
        bad as unknown as MasterProduct
      );
      assert.deepEqual(legacyScores, {
        screen: null,
        performance: null,
        camera: null,
        battery: null,
        value: null,
      });

      assert.equal(
        weightedCriteriaScore5(bad as unknown as Record<string, number>, {
          screen: 1,
        }),
        null
      );
      assert.equal(
        weightedCriteriaScore5(
          { screen: 4.5 },
          bad as unknown as Record<string, number>
        ),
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

      const scored = scoreMasterProductForLeaderboard(
        bad as unknown as MasterProduct
      );
      assert.equal(scored.slug, '');
      assert.equal(scored.userScore5, 0);
      assert.equal(scored.combinedScore5, 0);
      assert.equal(scored.expertScore10, null);
      assert.equal(scored.minPrice, 0);

      assert.deepEqual(
        rankMasterProductsForLeaderboard([bad as unknown as MasterProduct]),
        []
      );
      assert.deepEqual(
        computeProductStandingInCategory(bad as unknown as MasterProduct, [
          makeProduct(),
        ]),
        []
      );
      assert.deepEqual(
        buildPopular1v1BattlesForCategory(
          [bad as unknown as MasterProduct],
          'smartphones'
        ),
        []
      );
    }

    // Revoked proxy arrays and non-array inputs for array parameters
    assert.deepEqual(
      rankMasterProductsForLeaderboard(
        revArr.proxy as unknown as MasterProduct[]
      ),
      []
    );
    assert.equal(
      weightedCriteriaScore5(
        { screen: 4.5 },
        { screen: 1 },
        revArr.proxy as unknown as string[]
      ),
      4.5
    );
    assert.deepEqual(
      computeProductStandingInCategory(
        makeProduct(),
        revArr.proxy as unknown as MasterProduct[]
      ),
      [
        {
          criterion: 'combined',
          rank: 1,
          totalInCategory: 1,
          score5: 4.6,
          score10: 9.2,
          categorySlug: 'smartphones',
        },
      ]
    );
    assert.deepEqual(
      buildLeaderboardItemListElements(
        revArr.proxy as unknown as MasterProduct[],
        'https://rate.vn'
      ),
      { orderedProducts: [], itemListElements: [] }
    );
  });

  it('survives throwing getters across products, specs, criteria, options, and array slots', () => {
    const makeThrowing = (keys: string[]) => {
      const obj: Record<string, unknown> = {};
      for (const k of keys) {
        Object.defineProperty(obj, k, {
          enumerable: true,
          get() {
            throw new Error(`boom:${k}`);
          },
        });
      }
      return obj;
    };

    const throwingProduct = makeThrowing([
      'id',
      'slug',
      'item_slug',
      'name',
      'brand',
      'model',
      'model_key',
      'category_id',
      'thumbnail',
      'images',
      'metadata',
      'specifications',
      'key_specs',
      'rating_score',
      'user_rating_weighted',
      'average_rating',
      'expert_rating',
      'authentic_review_count',
      'total_reviews',
      'min_price',
      'max_price',
      'merchant_count',
      'criteria_scores',
      'expert_criteria_scores',
    ]);

    const throwingSpecs = makeThrowing([
      'category_slug',
      'display',
      'battery',
      'camera',
      'hardware',
    ]);
    assert.deepEqual(leaderboardSpecsOnly(throwingSpecs), {});

    const scored = scoreMasterProductForLeaderboard(
      throwingProduct as unknown as MasterProduct,
      'combined',
      makeThrowing(['prod-1']) as unknown as Record<string, number>
    );
    assert.equal(scored.slug, '');
    assert.equal(scored.combinedScore5, 0);
    assert.equal(scored.filteredNoiseReviewCount, 0);

    const throwingOptions = makeThrowing([
      'category',
      'criterion',
      'priceSegment',
      'brand',
      'query',
      'limit',
      'filteredReviewCounts',
    ]);

    const validA = makeProduct({ id: 'a', slug: 'alpha-a', rating_score: 4.8 });
    const throwingSlotArray: MasterProduct[] = [validA];
    Object.defineProperty(throwingSlotArray, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:slot-1');
      },
    });

    const ranked = rankMasterProductsForLeaderboard(
      throwingSlotArray,
      throwingOptions as Parameters<typeof rankMasterProductsForLeaderboard>[1]
    );
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0]!.slug, 'alpha-a');

    // Throwing getter inside product.images array slot
    const prodWithThrowingImages = makeProduct({
      images: (() => {
        const arr: string[] = ['https://cdn.rate.vn/ok.jpg'];
        Object.defineProperty(arr, 1, {
          enumerable: true,
          get() {
            throw new Error('boom:img-1');
          },
        });
        return arr;
      })(),
    });
    const scoredImg = scoreMasterProductForLeaderboard(prodWithThrowingImages);
    assert.equal(scoredImg.slug, 'phone-alpha');

    // Throwing getter inside weightedCriteriaScore5 `only` array slot
    const throwingOnly: string[] = ['screen'];
    Object.defineProperty(throwingOnly, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:only-1');
      },
    });
    assert.equal(
      weightedCriteriaScore5(
        { screen: 4.4, camera: 3.0 },
        { screen: 1, camera: 1 },
        throwingOnly
      ),
      4.4
    );
  });

  it('ignores prototype pollution, unsafe keys, Object.prototype.get/set, and Array.prototype setters', () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;

    const prevDescriptors: Array<
      [object, PropertyKey, PropertyDescriptor | undefined]
    > = [
      [objProto, 'get', Object.getOwnPropertyDescriptor(objProto, 'get')],
      [objProto, 'set', Object.getOwnPropertyDescriptor(objProto, 'set')],
      [
        objProto,
        'category_slug',
        Object.getOwnPropertyDescriptor(objProto, 'category_slug'),
      ],
      [
        objProto,
        'display',
        Object.getOwnPropertyDescriptor(objProto, 'display'),
      ],
      [objProto, 'camera', Object.getOwnPropertyDescriptor(objProto, 'camera')],
      [arrProto, '0', Object.getOwnPropertyDescriptor(arrProto, '0')],
    ];

    try {
      Object.defineProperty(arrProto, '0', {
        configurable: true,
        get() {
          return makeProduct({ slug: 'polluted-array-slot', rating_score: 5 });
        },
        set() {
          throw new Error('Array.prototype[0] setter trap');
        },
      });
      Object.defineProperty(objProto, 'category_slug', {
        configurable: true,
        get() {
          return 'earbuds';
        },
        set() {
          throw new Error('Object.prototype.category_slug setter trap');
        },
      });
      Object.defineProperty(objProto, 'display', {
        configurable: true,
        get() {
          return { writers: 100, score: 5 };
        },
        set() {
          throw new Error('Object.prototype.display setter trap');
        },
      });
      Object.defineProperty(objProto, 'camera', {
        configurable: true,
        get() {
          return 5;
        },
        set() {
          throw new Error('Object.prototype.camera setter trap');
        },
      });

      const getDesc = Object.create(null) as PropertyDescriptor;
      getDesc.value = () => {
        throw new Error('Object.prototype.get trap');
      };
      getDesc.writable = true;
      getDesc.configurable = true;
      Object.defineProperty(objProto, 'get', getDesc);

      const setDesc = Object.create(null) as PropertyDescriptor;
      setDesc.value = () => {
        throw new Error('Object.prototype.set trap');
      };
      setDesc.writable = true;
      setDesc.configurable = true;
      Object.defineProperty(objProto, 'set', setDesc);

      // Unsafe criteria and __proto__ slugs are rejected
      assert.equal(normalizeLeaderboardCriterion('__proto__'), 'combined');
      assert.equal(normalizeLeaderboardCriterion('constructor'), 'combined');
      assert.equal(normalizeLeaderboardCriterion('prototype'), 'combined');
      assert.equal(
        scoreMasterProductForLeaderboard(makeProduct({ slug: '__proto__' }))
          .slug,
        ''
      );
      assert.equal(
        scoreMasterProductForLeaderboard(
          makeProduct({ id: 'constructor' }),
          'combined',
          { constructor: 99 } as unknown as Record<string, number>
        ).filteredNoiseReviewCount,
        0
      );

      // leaderboardSpecsOnly does not trigger Object.prototype setters
      const specs = leaderboardSpecsOnly({
        category_slug: 'smartphones',
        display: { refresh_rate_hz: 120 },
      });
      assert.equal(
        (specs as Record<string, unknown>).category_slug,
        'smartphones'
      );

      // Sparse array with no own elements ignores Array.prototype[0]
      const emptySparse = new Array<MasterProduct>(5);
      assert.deepEqual(rankMasterProductsForLeaderboard(emptySparse), []);
      assert.deepEqual(
        buildLeaderboardItemListElements(emptySparse, 'https://rate.vn'),
        { orderedProducts: [], itemListElements: [] }
      );

      // Valid operations succeed without hitting Array.prototype[0] or Object.prototype setters
      const pA = makeProduct({
        id: 'p-a',
        slug: 'phone-a',
        name: 'Phone A',
        rating_score: 4.8,
        min_price: 20_000_000,
      });
      const pB = makeProduct({
        id: 'p-b',
        slug: 'phone-b',
        name: 'Phone B',
        rating_score: 4.4,
        min_price: 16_000_000,
      });

      const ranked = rankMasterProductsForLeaderboard([pA, pB], {
        category: 'smartphones',
        criterion: 'combined',
      });
      assert.deepEqual(
        ranked.map((r) => r.slug),
        ['phone-a', 'phone-b']
      );

      const standing = computeProductStandingInCategory(pA, [pA, pB]);
      assert.ok(standing.length >= 1);
      assert.equal(standing[0]!.criterion, 'combined');
      assert.equal(standing[0]!.rank, 1);

      const battles = buildPopular1v1BattlesForCategory(
        [pA, pB],
        'smartphones'
      );
      assert.equal(battles.length, 1);
      assert.equal(battles[0]!.winnerSlug, 'phone-a');

      const list = buildLeaderboardItemListElements(
        [pA, pB],
        'https://rate.vn'
      );
      assert.equal(list.itemListElements.length, 2);
      assert.equal(list.orderedProducts.length, 2);

      // weightedCriteriaScore5 ignores unsafe keys and Array.prototype[0]
      assert.equal(
        weightedCriteriaScore5({ screen: 4.5 }, { screen: 1 }, [
          '__proto__',
          'constructor',
          'prototype',
          'screen',
        ]),
        4.5
      );
      assert.equal(
        weightedCriteriaScore5(
          { screen: 4.5 },
          { screen: 1 },
          new Array<string>(3)
        ),
        null
      );

      // sharedScoredCriteria works under Array.prototype[0] setter
      assert.deepEqual(
        sharedScoredCriteria(
          {
            screen: 4.5,
            performance: null,
            camera: 4.2,
            battery: null,
            value: null,
          },
          {
            screen: 4.1,
            performance: 4.0,
            camera: 4.3,
            battery: null,
            value: null,
          }
        ),
        ['screen', 'camera']
      );

      assert.ok(categoryCriteriaForSlug('smartphones').length > 0);
    } finally {
      for (const [target, key, desc] of prevDescriptors) {
        if (desc) {
          Object.defineProperty(target, key, desc);
        } else {
          delete (target as Record<PropertyKey, unknown>)[key];
        }
      }
    }
  });

  it('handles sparse huge arrays without scanning holes', () => {
    const hugeProducts = new Array<MasterProduct>(10_000_000);
    hugeProducts[9_999_998] = makeProduct({
      id: 'h1',
      slug: 'huge-one',
      rating_score: 4.9,
    });
    hugeProducts[9_999_999] = makeProduct({
      id: 'h2',
      slug: 'huge-two',
      rating_score: 4.4,
    });

    // Counts index reads, not milliseconds (DOS/Rate#3111).
    const watch = createHoleWatch();
    const watchedProducts = watch.track(hugeProducts);
    const ranked = rankMasterProductsForLeaderboard(watchedProducts, {
      category: 'smartphones',
    });
    const standing = computeProductStandingInCategory(
      hugeProducts[9_999_998]!,
      watchedProducts
    );
    const list = buildLeaderboardItemListElements(
      watchedProducts,
      'https://rate.vn'
    );
    const hugeOnly = new Array<string>(10_000_000);
    hugeOnly[9_999_999] = 'battery';
    const wScore = weightedCriteriaScore5(
      { battery: 4.6 },
      { battery: 2 },
      watch.track(hugeOnly)
    );

    assert.deepEqual(
      ranked.map((r) => r.slug),
      ['huge-one', 'huge-two']
    );
    assert.ok(standing.length >= 1);
    assert.equal(list.itemListElements.length, 2);
    assert.equal(wScore, 4.6);
    assert.ok(watch.indexReads > 0, 'the tracked arrays were never read');
    watch.assertNoHoleScan();
  });

  it('guards non-finite numbers, -0 normalization, and arithmetic overflow', () => {
    const weirdProduct = makeProduct({
      slug: 'weird-numbers',
      rating_score: Number.NaN,
      user_rating_weighted: Number.POSITIVE_INFINITY,
      average_rating: -0,
      expert_rating: Number.NEGATIVE_INFINITY,
      authentic_review_count: -0,
      total_reviews: Number.NaN,
      min_price: -0,
      max_price: Number.POSITIVE_INFINITY,
      merchant_count: -0,
      criteria_scores: {
        display: { writers: Number.POSITIVE_INFINITY, score: 4.8 },
        performance: { writers: -0, score: 4.9 },
        camera: { writers: 10, score: Number.NaN },
      },
      expert_criteria_scores: {
        battery: Number.POSITIVE_INFINITY,
        value: -0,
      },
    });

    const scored = scoreMasterProductForLeaderboard(weirdProduct);
    assert.equal(Object.is(scored.userScore5, 0), true);
    assert.equal(scored.expertScore10, null);
    assert.equal(Object.is(scored.combinedScore5, 0), true);
    assert.equal(Object.is(scored.activeScore5, 0), true);
    assert.equal(Object.is(scored.activeScore10, 0), true);
    assert.equal(Object.is(scored.authenticReviewCount, 0), true);
    assert.equal(Object.is(scored.filteredNoiseReviewCount, 0), true);
    assert.equal(Object.is(scored.minPrice, 0), true);
    assert.equal(Object.is(scored.maxPrice, 0), true);
    assert.equal(Object.is(scored.merchantCount, 0), true);
    assert.equal(scored.categoryCriteria.display, null);
    assert.equal(scored.categoryCriteria.performance, null);
    assert.equal(scored.categoryCriteria.camera, null);
    assert.equal(scored.categoryCriteria.battery, null);
    assert.equal(scored.categoryCriteria.value, null);

    // Arithmetic overflow in weightedCriteriaScore5 returns null cleanly
    assert.equal(
      weightedCriteriaScore5(
        { screen: 5, camera: 5 },
        { screen: Number.MAX_VALUE, camera: Number.MAX_VALUE }
      ),
      null
    );

    // comparePositiveMinPrices rejects NaN, Infinity, -0, <= 0, > 1e9
    assert.equal(comparePositiveMinPrices(Number.NaN, 10_000_000), 'B');
    assert.equal(
      comparePositiveMinPrices(Number.POSITIVE_INFINITY, -0),
      'unknown'
    );
    assert.equal(comparePositiveMinPrices(10_000_000, 2_000_000_000), 'A');

    // Non-finite limit / maxPairs / maxItems fall back cleanly
    const p1 = makeProduct({ id: '1', slug: 'p-one', rating_score: 4.7 });
    const p2 = makeProduct({ id: '2', slug: 'p-two', rating_score: 4.5 });
    assert.equal(
      rankMasterProductsForLeaderboard([p1, p2], { limit: Number.NaN }).length,
      2
    );
    assert.equal(
      buildPopular1v1BattlesForCategory([p1, p2], 'smartphones', Number.NaN)
        .length,
      1
    );
    assert.equal(
      buildLeaderboardItemListElements(
        [p1, p2],
        'https://rate.vn',
        null,
        Number.POSITIVE_INFINITY
      ).itemListElements.length,
      2
    );
  });

  it('strips or rejects lone UTF-16 surrogates cleanly with stateless regex across repeated calls', () => {
    const highLone = '\uD83D';
    const lowLone = '\uDE00';
    const validEmoji = '\uD83D\uDE00';

    // Repeated calls must behave identically (no /g lastIndex drift)
    for (let i = 0; i < 4; i += 1) {
      assert.equal(
        normalizeLeaderboardCategory(`laptops${highLone}`),
        'smartphones'
      );
      assert.equal(
        normalizeLeaderboardCriterion(`camera${lowLone}`),
        'combined'
      );
      assert.equal(
        normalizeLeaderboardPriceSegment(`under15m${highLone}`),
        'all'
      );
    }

    // Valid emoji preserved, lone surrogates stripped; truncation mid-emoji never leaves lone surrogate
    const emojiEdgeName = `${'A'.repeat(299)}${validEmoji}`;
    const prod = makeProduct({
      slug: `bad${highLone}slug`,
      name: `Phone ${highLone}Pro${lowLone} ${validEmoji}`,
      brand: `Brand${highLone}X`,
      model: emojiEdgeName,
      rating_score: 4.6,
    });
    const scored = scoreMasterProductForLeaderboard(prod);
    assert.equal(scored.slug, '');
    assert.equal(LONE_SURROGATE_RE.test(scored.name), false);
    assert.equal(scored.name, `Phone Pro ${validEmoji}`);
    assert.equal(LONE_SURROGATE_RE.test(scored.brand), false);
    assert.equal(scored.brand, 'BrandX');
    assert.equal(LONE_SURROGATE_RE.test(scored.model), false);

    // buildLeaderboardItemListElements strips lone surrogates from name and rejects lone-surrogate siteUrl
    const validSlugProd = makeProduct({
      slug: 'clean-slug',
      name: `Clean ${highLone}Name ${validEmoji}`,
    });
    const list = buildLeaderboardItemListElements(
      [validSlugProd],
      `https://rate.vn${highLone}`
    );
    assert.equal(list.itemListElements.length, 1);
    assert.equal(list.itemListElements[0]!.name, `Clean Name ${validEmoji}`);
    assert.equal(LONE_SURROGATE_RE.test(list.itemListElements[0]!.url), false);
    assert.ok(list.itemListElements[0]!.url.startsWith('/smartphones/'));
  });

  it('preserves exact 5-star leaderboard ranking, tie-breakers, and null-prototype support', () => {
    const nullProtoWinner = Object.assign(Object.create(null), {
      id: 'np-1',
      slug: 'null-winner',
      name: 'Null Winner',
      brand: 'Alpha',
      model: 'W1',
      rating_score: 4.82,
      expert_rating: 9.2,
      authentic_review_count: 80,
      min_price: 22_000_000,
      max_price: 24_000_000,
      merchant_count: 6,
      metadata: Object.assign(Object.create(null), {
        category_slug: 'smartphones',
      }),
    }) as MasterProduct;

    const runnerUp = makeProduct({
      id: 'np-2',
      slug: 'runner-up',
      name: 'Runner Up',
      brand: 'Beta',
      rating_score: 4.51,
      expert_rating: 8.6,
      authentic_review_count: 30,
      min_price: 18_000_000,
    });

    const ranked = rankMasterProductsForLeaderboard(
      [runnerUp, nullProtoWinner],
      {
        category: 'smartphones',
        criterion: 'combined',
        filteredReviewCounts: Object.assign(Object.create(null), {
          'np-1': 5,
        }),
      }
    );
    assert.equal(ranked.length, 2);
    assert.equal(ranked[0]!.slug, 'null-winner');
    assert.equal(ranked[0]!.rank, 1);
    assert.equal(ranked[0]!.userScore5, 4.82);
    assert.equal(ranked[0]!.filteredNoiseReviewCount, 5);
    assert.equal(ranked[1]!.slug, 'runner-up');
    assert.equal(ranked[1]!.rank, 2);
  });
});

describe('leaderboard-engine unrated rows (DOS/Rate#3518)', () => {
  const marketplaceOnly = {
    rating_score: null,
    user_rating_weighted: 0,
    expert_rating: null,
    average_rating: 5,
    total_reviews: 34,
    authentic_review_count: 0,
  };

  it('does not turn a marketplace average with 0 authentic reviews into a rating', () => {
    const row = scoreMasterProductForLeaderboard(
      makeProduct(marketplaceOnly),
      'combined'
    );
    assert.equal(row.userScore5, 0);
    assert.equal(row.activeScore5, 0);
    assert.equal(row.authenticReviewCount, 0);
  });

  it('keeps a stored Bayesian score with 0 counted reviews', () => {
    const row = scoreMasterProductForLeaderboard(
      makeProduct({ ...marketplaceOnly, rating_score: 4.2 }),
      'combined'
    );
    assert.equal(row.userScore5, 4.2);
  });

  it('keeps the marketplace average once an authentic review stands behind it', () => {
    const row = scoreMasterProductForLeaderboard(
      makeProduct({ ...marketplaceOnly, authentic_review_count: 3 }),
      'combined'
    );
    assert.equal(row.userScore5, 5);
  });
});
