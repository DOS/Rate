import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHoleWatch } from './sparse-guard';
import {
  addReviewStarCounts,
  categorySlugOnly,
  computeBayesianRatingSummary,
  computeCombinedDualScore,
  computeJReviewsWeight,
  computeReviewStarCounts,
  computeWilsonLowerBound,
  detectStarDistributionAnomaly,
  evaluateReviewTrustAssessment,
  extractPersistedBreakdown,
  extractProductKeywordFromUrl,
  filterAndSortMerchants,
  firstImageUrl,
  foreignCategoryProductHref,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  hasReviewRiskEvidence,
  isAllowedReviewImageHost,
  isCategoryVisibleInDirectory,
  isImageUrl,
  knownDosafeRiskScore,
  merchantRiskFromSignals,
  normalizeCompareFiveStarRating,
  parseEcommerceUrlOrQuery,
  parseFiniteNumericSpec,
  productImageUrl,
  resolveCompareEffectiveUserRating,
  resolveListingPriceCurrency,
  resolveMarketplaceAverageRating5,
  resolveProductImageUrl,
  resolveStoredRatingScore,
  reviewRiskScoreOrNull,
  sanitizeAnPhatItemId,
  sanitizePostgrestFilterToken,
  sanitizeReviewImages,
  sizedStoreImageUrl,
  storeImageSrcSet,
  storedRiskSplit,
  stripEcommerceNoiseTokens,
  stripTrailingReviewPunctuation,
  toSafeNonNegativeVoteCount,
  usableImageUrls,
  type MerchantSummary,
  type ReviewItem,
} from '@/lib/rate-domain-core';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

class FakeDomainInstance {
  rating_score = 4.9;
  user_rating_weighted = 4.8;
  average_rating = 4.7;
  total_reviews = 50;
  rating_star = 5;
  comment = 'Pin rat trau va man hinh dep';
  flag_category = 'authentic';
  verdict = 'authentic';
  include_in_rating = true;
  helpfulness_weight = 1.5;
  slug = 'apple-iphone-16-pro-256gb';
  category_slug = 'laptops';
  thumbnail = 'https://cdn.example.com/a.jpg';
  images = ['https://cdn.example.com/b.jpg'];
  currency = 'PCT';
  trust_score = 95;
  dosafe_risk_score = 10;
  dosafe_risk_known = true;
  review_risk_score = 12;
  combined_risk_score = 20;
  dosafeKnown = true;
  dosafeRisk = 15;
  baseRisk = 15;
  reviewKnown = true;
  reviewRisk = 10;
  storedCombined = 20;
  upvotes = 10;
  downvotes = 0;
  reports = 0;
  flagCategory = 'authentic';
  userScore = 4.5;
  expertScore = 8.4;
  userConfidence = 0.8;
}

function makeMerchant(
  overrides: Partial<MerchantSummary> = {}
): MerchantSummary {
  return {
    id: 'm-1',
    platform: 'shopee',
    platform_shop_id: 'shop-1',
    name: 'Official Store',
    slug: 'official-store',
    url: 'https://shopee.vn/shop/123',
    is_official: true,
    rating_star: 4.8,
    follower_count: 1000,
    location: 'Ho Chi Minh',
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 10,
    risk_score: 10,
    trust_score: 90,
    product_count: 25,
    min_price: 1_000_000,
    max_price: 20_000_000,
    review_risk_breakdown: {
      total_reviews: 40,
      authentic_count: 38,
      coin_spam_count: 1,
      seeding_fake_count: 1,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 5,
    },
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('rate-domain-core prototype, scoring, and routing guards (DOS/Rate#3170)', () => {
  it('stays 100% client-safe and formatted without dashes or stateful global .test()', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(
      path.resolve(dir, '../rate-domain-core.ts'),
      'utf8'
    );
    assert.doesNotMatch(src, /['"]node:/);
    assert.doesNotMatch(src, /['"](?:\.\/|@\/lib\/)rate-api['"]/);
    assert.doesNotMatch(src, /(?:from|import)\s+['"][^'"]*supabase[^'"]*['"]/i);
    assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;/);
    assert.doesNotMatch(src, /\/[^/\n]+\/[a-z]*g[a-z]*\.test\(/);
  });

  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, revoked Proxies)', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();
    const revMap = Proxy.revocable(new Map<string, string>(), {});
    revMap.revoke();

    const badRecords: unknown[] = [
      null,
      undefined,
      42,
      'string',
      new Date(),
      new Map(),
      new Set(),
      /regex/,
      new FakeDomainInstance(),
      revObj.proxy,
      revArr.proxy,
    ];

    for (const bad of badRecords) {
      assert.equal(resolveStoredRatingScore(bad as never), 0);
      assert.equal(resolveCompareEffectiveUserRating(bad as never), 0);
      assert.equal(resolveMarketplaceAverageRating5(bad as never), 0);
      assert.deepEqual(addReviewStarCounts(bad as never, bad as never), {
        1: 0,
        2: 0,
        3: 0,
        4: 0,
        5: 0,
        total: 0,
      });
      assert.equal(
        evaluateReviewTrustAssessment(bad as never, bad as never).breakdown
          .weight,
        0
      );
      assert.equal(
        computeCombinedDualScore(bad as never).blendMode,
        'insufficient_data'
      );
      assert.equal(computeJReviewsWeight(bad as never), 0);
      assert.equal(productImageUrl(bad as never), null);
      assert.equal(resolveProductImageUrl(bad as never), null);
      assert.equal(resolveListingPriceCurrency(bad as never), 'VND');
      assert.equal(
        getMasterProductCategorySlug(
          bad as never,
          revMap.proxy as unknown as ReadonlyMap<string, string>
        ),
        'smartphones'
      );
      assert.equal(
        getMasterProductHref(
          bad as never,
          revMap.proxy as unknown as ReadonlyMap<string, string>
        ),
        '/smartphones'
      );
      assert.equal(categorySlugOnly(bad as never), null);
      assert.equal(
        foreignCategoryProductHref(
          bad as never,
          '/laptops',
          revMap.proxy as unknown as ReadonlyMap<string, string>
        ),
        null
      );
      assert.equal(extractPersistedBreakdown(bad as never), null);
      assert.equal(storedRiskSplit(bad, bad, bad), null);
      assert.equal(hasReviewRiskEvidence(bad as never), true);
      assert.deepEqual(merchantRiskFromSignals(bad as never), {
        risk_score: null,
        trust_score: null,
      });
      assert.equal(knownDosafeRiskScore(bad as never), null);
      assert.equal(reviewRiskScoreOrNull(bad as never), null);
    }

    assert.deepEqual(computeReviewStarCounts(revArr.proxy as never), {
      1: 0,
      2: 0,
      3: 0,
      4: 0,
      5: 0,
      total: 0,
    });
    assert.equal(
      detectStarDistributionAnomaly(revArr.proxy as never).isAnomalous,
      false
    );
    assert.equal(
      computeBayesianRatingSummary(revArr.proxy as never).effectiveWeightSum,
      0
    );
    assert.deepEqual(usableImageUrls(revArr.proxy as never), []);
    assert.deepEqual(sanitizeReviewImages(revArr.proxy), []);
    assert.equal(firstImageUrl(revArr.proxy as never), null);
    assert.deepEqual(
      filterAndSortMerchants(revArr.proxy as never, revObj.proxy as never),
      []
    );
  });

  it('ignores polluted Object.prototype accessors and unsafe keys (__proto__, constructor, prototype)', () => {
    const pollutedKeys = [
      'rating_score',
      'user_rating_weighted',
      'average_rating',
      'total_reviews',
      'rating_star',
      'comment',
      'flag_category',
      'verdict',
      'include_in_rating',
      'helpfulness_weight',
      'slug',
      'category_slug',
      'thumbnail',
      'images',
      'currency',
      'offers',
      'metadata',
      'specifications',
      'trust_score',
      'review_risk_score',
      'review_risk_breakdown',
      'dosafe_risk_score',
      'dosafe_risk_known',
      'combined_risk_score',
      'dosafeKnown',
      'reviewKnown',
      'storedCombined',
      'q',
      'minTrust',
      'sort',
      'limit',
      '0',
      '1',
      'get',
      'set',
      'value',
    ];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        get() {
          throw new Error(`Unexpected Object.prototype.${key} read`);
        },
        set() {
          throw new Error(`Unexpected Object.prototype.${key} write`);
        },
      });
    }

    try {
      assert.equal(resolveStoredRatingScore({}), 0);
      assert.equal(resolveCompareEffectiveUserRating({} as never), 0);
      assert.equal(resolveMarketplaceAverageRating5({} as never), 0);
      assert.deepEqual(computeReviewStarCounts([{} as never]), {
        1: 0,
        2: 0,
        3: 0,
        4: 0,
        5: 0,
        total: 0,
      });
      assert.deepEqual(addReviewStarCounts({} as never, {} as never), {
        1: 0,
        2: 0,
        3: 0,
        4: 0,
        5: 0,
        total: 0,
      });
      assert.equal(
        evaluateReviewTrustAssessment({} as never, { points: [{ text: 'ok' }] })
          .breakdown.weight,
        0
      );
      assert.equal(
        computeCombinedDualScore({} as never).blendMode,
        'insufficient_data'
      );
      assert.equal(
        detectStarDistributionAnomaly([{} as never]).isAnomalous,
        false
      );
      assert.equal(computeJReviewsWeight({} as never), 1);
      assert.equal(
        computeBayesianRatingSummary([{} as never]).effectiveWeightSum,
        0
      );
      assert.deepEqual(usableImageUrls(['https://cdn.example.com/a.jpg']), [
        'https://cdn.example.com/a.jpg',
      ]);
      assert.deepEqual(
        sanitizeReviewImages([
          'https://down-vn.img.susercontent.com/file/img1.jpg',
        ]),
        ['https://down-vn.img.susercontent.com/file/img1.jpg']
      );
      assert.equal(productImageUrl({}), null);
      assert.equal(resolveProductImageUrl({}), null);
      assert.equal(
        storeImageSrcSet(
          'https://cdn2.cellphones.com.vn/x/media/catalog/product/a.jpg'
        )?.includes('200w'),
        true
      );
      assert.equal(resolveListingPriceCurrency({}), 'VND');
      assert.equal(getMasterProductCategorySlug({ slug: '' }), 'smartphones');
      assert.equal(categorySlugOnly({}), null);
      assert.equal(extractPersistedBreakdown({}), null);
      assert.deepEqual(filterAndSortMerchants([makeMerchant()], {}), [
        makeMerchant(),
      ]);
      assert.equal(storedRiskSplit({}, {}), null);
      assert.equal(hasReviewRiskEvidence({}), true);
      assert.deepEqual(merchantRiskFromSignals({} as never), {
        risk_score: null,
        trust_score: null,
      });
      assert.equal(knownDosafeRiskScore({}), null);
      assert.equal(reviewRiskScoreOrNull({}), null);

      const unsafeObj = JSON.parse(
        '{"__proto__":{"category_slug":"laptops"},"constructor":"bad","prototype":"bad"}'
      ) as Record<string, unknown>;
      assert.equal(categorySlugOnly(unsafeObj), null);
      assert.equal(
        getMasterProductCategorySlug(unsafeObj as never),
        'smartphones'
      );
    } finally {
      for (const [key, desc] of saved.entries()) {
        if (desc) {
          Object.defineProperty(Object.prototype, key, desc);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }
  });

  it('handles throwing getters on objects and array elements without crashing', () => {
    const throwingObj: Record<string, unknown> = {};
    for (const key of [
      'rating_score',
      'rating_star',
      'comment',
      'thumbnail',
      'images',
      'slug',
      'category_slug',
      'currency',
      'offers',
      'trust_score',
      'total_reviews',
      'dosafe_risk_score',
      'review_risk_score',
    ]) {
      Object.defineProperty(throwingObj, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }

    const arrayWithThrowingSlot: unknown[] = [
      { rating_star: 5, helpfulness_weight: 1, include_in_rating: true },
    ];
    Object.defineProperty(arrayWithThrowingSlot, 1, {
      enumerable: true,
      get() {
        throw new Error('slot boom');
      },
    });

    assert.equal(resolveStoredRatingScore(throwingObj), 0);
    assert.equal(productImageUrl(throwingObj), null);
    assert.equal(resolveListingPriceCurrency(throwingObj), 'VND');
    assert.equal(getMasterProductHref(throwingObj as never), '/smartphones');
    assert.equal(hasReviewRiskEvidence(throwingObj), true);
    assert.equal(knownDosafeRiskScore(throwingObj), null);
    assert.equal(reviewRiskScoreOrNull(throwingObj), null);
    assert.equal(
      computeReviewStarCounts(arrayWithThrowingSlot as never).total,
      1
    );
    assert.equal(
      computeBayesianRatingSummary(arrayWithThrowingSlot as never)
        .effectiveWeightSum,
      1
    );
  });

  it('iterates sparse arrays by dense own indices without scanning holes', () => {
    const watch = createHoleWatch();

    const sparseReviews = new Array<Pick<ReviewItem, 'rating_star'>>(
      10_000_000
    );
    sparseReviews[0] = { rating_star: 5 };
    sparseReviews[9_999_999] = { rating_star: 4 };
    const trackedReviews = watch.track(sparseReviews);
    const starCounts = computeReviewStarCounts(trackedReviews);
    assert.equal(starCounts.total, 2);
    assert.equal(starCounts[5], 1);
    assert.equal(starCounts[4], 1);

    const sparseAnomaly = new Array<
      Pick<ReviewItem, 'rating_star' | 'comment' | 'flag_category'>
    >(10_000_000);
    sparseAnomaly[5] = {
      rating_star: 5,
      comment: 'ok',
      flag_category: 'authentic',
    };
    const trackedAnomaly = watch.track(sparseAnomaly);
    assert.equal(
      detectStarDistributionAnomaly(trackedAnomaly).isAnomalous,
      false
    );

    const sparseBayes = new Array<{
      rating_star: number;
      helpfulness_weight: number;
      include_in_rating: boolean;
    }>(10_000_000);
    sparseBayes[3] = {
      rating_star: 5,
      helpfulness_weight: 2,
      include_in_rating: true,
    };
    const trackedBayes = watch.track(sparseBayes);
    assert.equal(
      computeBayesianRatingSummary(trackedBayes).effectiveWeightSum,
      2
    );

    const sparseImages = new Array<unknown>(10_000_000);
    sparseImages[2] = 'https://down-vn.img.susercontent.com/file/ok.jpg';
    const trackedImages = watch.track(sparseImages);
    assert.deepEqual(usableImageUrls(trackedImages), [
      'https://down-vn.img.susercontent.com/file/ok.jpg',
    ]);
    assert.deepEqual(sanitizeReviewImages(trackedImages), [
      'https://down-vn.img.susercontent.com/file/ok.jpg',
    ]);
    assert.equal(
      firstImageUrl(trackedImages),
      'https://down-vn.img.susercontent.com/file/ok.jpg'
    );
    assert.equal(
      productImageUrl({ images: trackedImages }),
      'https://down-vn.img.susercontent.com/file/ok.jpg'
    );
    assert.equal(
      resolveProductImageUrl({
        slug: 'unknown',
        images: trackedImages as never,
      }),
      'https://down-vn.img.susercontent.com/file/ok.jpg'
    );

    const sparseOffers = new Array<{ currency?: string | null }>(10_000_000);
    sparseOffers[7] = { currency: 'PCT' };
    const trackedOffers = watch.track(sparseOffers);
    assert.equal(resolveListingPriceCurrency({ offers: trackedOffers }), 'PCT');

    const sparsePoints = new Array<unknown>(10_000_000);
    sparsePoints[1] = { text: 'Pin trau hon 10 tieng', kind: 'pro' };
    const trackedPoints = watch.track(sparsePoints);
    const trust = evaluateReviewTrustAssessment(
      {
        rating_star: 5,
        comment: 'Dung rat on',
        reviewer_type: 'user',
        upvotes: 1,
        downvotes: 0,
        report_count: 0,
        flag_category: 'authentic',
        verdict: 'authentic',
        include_in_rating: true,
        signals: null,
      },
      { verdict: 'Good', points: trackedPoints }
    );
    assert.equal(trust.breakdown.gate, 1);

    const sparseMerchants = new Array<MerchantSummary>(10_000_000);
    sparseMerchants[10] = makeMerchant({ id: 'm-sparse', trust_score: 88 });
    const trackedMerchants = watch.track(sparseMerchants);
    const filtered = filterAndSortMerchants(trackedMerchants, {
      minTrust: 50,
      sort: 'trust_desc',
    });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]!.id, 'm-sparse');

    watch.assertNoHoleScan();
  });

  it('guards -0, NaN, Infinity, booleans, and radix strings across numeric helpers', () => {
    assert.equal(Object.is(parseFiniteNumericSpec(-0), 0), true);
    assert.equal(Object.is(parseFiniteNumericSpec('-0'), 0), true);
    assert.equal(Number.isNaN(parseFiniteNumericSpec('Infinity')), true);
    assert.equal(Number.isNaN(parseFiniteNumericSpec('-Infinity')), true);
    assert.equal(Number.isNaN(parseFiniteNumericSpec('0x10')), true);
    assert.equal(Number.isNaN(parseFiniteNumericSpec('0b101')), true);
    assert.equal(Number.isNaN(parseFiniteNumericSpec('0o10')), true);
    assert.equal(Number.isNaN(parseFiniteNumericSpec(true)), true);

    assert.equal(normalizeCompareFiveStarRating('0x5'), 0);
    assert.equal(normalizeCompareFiveStarRating(Infinity), 0);
    assert.equal(normalizeCompareFiveStarRating(-0), 0);

    assert.equal(
      resolveMarketplaceAverageRating5({
        average_rating: 4.8,
        total_reviews: true as unknown as number,
      }),
      0
    );
    assert.equal(
      resolveMarketplaceAverageRating5({
        average_rating: 4.8,
        total_reviews: '0x5' as unknown as number,
      }),
      0
    );

    assert.equal(toSafeNonNegativeVoteCount('0x10'), 0);
    assert.equal(toSafeNonNegativeVoteCount(-0), 0);
    assert.equal(toSafeNonNegativeVoteCount(10, Number.NaN), 10);
    assert.equal(toSafeNonNegativeVoteCount(10, -5), 0);

    assert.equal(Object.is(computeWilsonLowerBound(-0, -0), 0), true);
    assert.equal(computeWilsonLowerBound(Number.NaN, Infinity), 0);

    assert.equal(
      Object.is(
        computeCombinedDualScore({
          userScore: null,
          expertScore: null,
          userConfidence: -0,
          fallbackAverage: -0,
        }).overall,
        0
      ),
      true
    );

    assert.equal(
      Object.is(
        computeJReviewsWeight({
          upvotes: -0,
          downvotes: 100,
          reports: 100,
          flagCategory: 'authentic',
        }),
        0
      ),
      true
    );

    assert.equal(
      Object.is(computeBayesianRatingSummary([], -0).bayesianRating, 0),
      true
    );

    assert.equal(hasReviewRiskEvidence({ total_reviews: true }), false);
    assert.equal(hasReviewRiskEvidence({ total_reviews: '0x10' }), false);
    assert.equal(
      knownDosafeRiskScore({ dosafe_risk_score: true as unknown as number }),
      null
    );
    assert.equal(knownDosafeRiskScore({ dosafe_risk_score: -0 }), 0);
    assert.equal(
      Object.is(knownDosafeRiskScore({ dosafe_risk_score: -0 }), 0),
      true
    );
    assert.equal(
      reviewRiskScoreOrNull({
        review_risk_score: '0x10',
        review_risk_breakdown: { total_reviews: 10 },
      }),
      null
    );
    assert.equal(
      Object.is(
        merchantRiskFromSignals({
          dosafeKnown: true,
          dosafeRisk: -0,
          baseRisk: -0,
          reviewKnown: false,
          reviewRisk: -0,
          storedCombined: null,
        }).risk_score,
        0
      ),
      true
    );
    assert.equal(
      sizedStoreImageUrl(
        'https://cdn2.cellphones.com.vn/x/media/catalog/product/a.jpg',
        Number.NaN
      ),
      'https://cdn2.cellphones.com.vn/32x/media/catalog/product/a.jpg'
    );
    assert.equal(isCategoryVisibleInDirectory('tvs', Number.NaN), false);
    assert.equal(isCategoryVisibleInDirectory('tvs', Infinity), false);
  });

  it('sanitizes lone UTF-16 surrogates without throwing URIError or leaking broken code units', () => {
    const highLone = 'bad\uD800slug';
    const lowLone = 'bad\uDC00slug';

    assert.equal(Number.isNaN(parseFiniteNumericSpec('4.5\uD800')), true);
    assert.equal(isAllowedReviewImageHost('tikicdn.com\uD800'), false);
    assert.equal(isImageUrl(`https://cdn.example.com/${highLone}.jpg`), false);
    assert.deepEqual(
      sanitizeReviewImages([
        `https://down-vn.img.susercontent.com/file/${highLone}.jpg`,
      ]),
      []
    );
    assert.equal(
      storeImageSrcSet(
        `https://cdn2.cellphones.com.vn/x/media/catalog/product/${highLone}.jpg`
      ),
      null
    );

    const routeHref = getCategoryRouteHref(highLone);
    assert.equal(LONE_SURROGATE_RE.test(routeHref), false);
    assert.ok(routeHref.startsWith('/smartphones?category='));

    const productHref = getMasterProductHref({
      slug: `iphone-${lowLone}`,
      name: `iPhone ${highLone}`,
    });
    assert.equal(LONE_SURROGATE_RE.test(productHref), false);

    const stripped = stripTrailingReviewPunctuation(`Good\uD800!!!`);
    assert.equal(LONE_SURROGATE_RE.test(stripped), false);

    const pgToken = sanitizePostgrestFilterToken(`abc_${highLone}_123`);
    assert.equal(LONE_SURROGATE_RE.test(pgToken), false);

    const apId = sanitizeAnPhatItemId(`laptop-${highLone}`);
    assert.equal(LONE_SURROGATE_RE.test(apId), false);

    const noiseStripped = stripEcommerceNoiseTokens(
      `iPhone 16 ${highLone} chính hãng`
    );
    assert.equal(LONE_SURROGATE_RE.test(noiseStripped), false);

    const parsed = parseEcommerceUrlOrQuery(
      `https://rate.vn/smartphones/iphone-16-${lowLone}`
    );
    assert.equal(parsed.isUrl, true);
    assert.equal(LONE_SURROGATE_RE.test(parsed.internalSlug ?? ''), false);

    const kw = extractProductKeywordFromUrl(
      `https://cellphones.com.vn/iphone-16-${highLone}.html`
    );
    assert.equal(LONE_SURROGATE_RE.test(kw), false);

    const sized = sizedStoreImageUrl(`not-a-url-${highLone}`, 200);
    assert.equal(LONE_SURROGATE_RE.test(sized ?? ''), false);
  });

  it('produces identical results on consecutive calls (stateless regexes)', () => {
    for (let i = 0; i < 4; i += 1) {
      assert.equal(isImageUrl('https://cdn.example.com/photo.jpg'), true);
      assert.equal(
        getMasterProductCategorySlug({
          slug: 'man-hinh-di-dong-cho-laptop-asus-zenscreen',
          name: 'Màn hình di động cho laptop ASUS ZenScreen kèm cáp HDMI',
        }),
        'monitors'
      );
      assert.equal(
        stripEcommerceNoiseTokens('iPhone 16 Pro chính hãng VN/A fullbox'),
        'iPhone 16 Pro'
      );
      const parsed = parseEcommerceUrlOrQuery(
        'https://shopee.vn/iPhone-16-i.12345.67890'
      );
      assert.equal(parsed.platform, 'shopee');
      assert.equal(parsed.platformShopId, '12345');
      assert.equal(parsed.platformItemId, '67890');
    }
  });
});
