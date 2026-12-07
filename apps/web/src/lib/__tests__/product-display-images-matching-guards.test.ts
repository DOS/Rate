import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEVICE_IMAGE_RENDITIONS } from '../device-image-renditions';
import {
  DEVICE_IMAGE_CREDITS,
  deviceImageCredit,
  deviceImageJsonLd,
  deviceImageSizesForHeight,
  deviceImageSrcSet,
  type DeviceImageCredit,
} from '../device-images';
import {
  categoryKeyOf,
  imageCandidates,
  imagePlaceholderKind,
  nextUnfailedImage,
} from '../image-placeholder';
import { computeJReviewsUserScores } from '../jreviews-user-score';
import { modelTokens, rankModelCandidates } from '../model-match';
import {
  buildKeySpecLine,
  peerPriceDelta,
  rankRelatedCompetitors,
} from '../product-competitors';
import {
  freshMarketStats,
  isOfferCurrent,
  isOfferStale,
  isOfferUnavailable,
  productMarketStats,
  toOfferAvailability,
} from '../product-market-stats';
import {
  buildProductVariantLinks,
  masterSiblingKeyPrefix,
  siblingsInCategory,
} from '../product-variant-links';
import {
  displayRating,
  displayedScore5,
  expertScore10ToStars5,
  formatExpertStarsText,
  formatRatingAttr,
  formatRatingCount,
  formatRatingValue,
  formatScoreFixed,
  formatStarsText,
  ratingFillPercent,
  ratingTone,
  roundScore,
} from '../rating-display';
import { createHoleWatch } from './sparse-guard';
import {
  isVersusScoreTie,
  versusPersonaLeadCopy,
  versusVerdictCopy,
  versusVerdictFor,
} from '../versus-verdict';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingObject(keys: readonly string[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`boom:${key}`);
      },
    });
  }
  return obj;
}

function withPollutedObjectPrototype(fn: () => void): void {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = [
    'get',
    'set',
    'slug',
    'name',
    'min_price',
    'availability',
    'observed_at',
    'tie',
    'score',
    'rating_star',
    'include_in_rating',
    'helpfulness_weight',
    'phone',
    'other',
  ];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    saved.set(k, Object.getOwnPropertyDescriptor(proto, k));
  }
  const makeDesc = (value: unknown): PropertyDescriptor => {
    const desc = Object.create(null) as PropertyDescriptor;
    desc.configurable = true;
    desc.writable = true;
    desc.value = value;
    return desc;
  };
  try {
    Object.defineProperty(
      proto,
      'get',
      makeDesc(() => {
        throw new Error('polluted-get');
      })
    );
    Object.defineProperty(
      proto,
      'set',
      makeDesc(() => {
        throw new Error('polluted-set');
      })
    );
    for (const k of keys.slice(2)) {
      Object.defineProperty(proto, k, makeDesc('polluted'));
    }
    fn();
  } finally {
    delete proto.get;
    delete proto.set;
    for (const [k, desc] of saved.entries()) {
      if (desc) {
        Object.defineProperty(proto, k, desc);
      } else {
        delete proto[k];
      }
    }
  }
}

describe('product-display-images-matching-guards (DOS/Rate#3278)', () => {
  describe('model-match.ts', () => {
    it('handles revoked proxies, throwing getters, sparse arrays, and huge inputs', () => {
      assert.deepEqual(modelTokens(null as unknown as string), []);
      assert.deepEqual(
        modelTokens(`iPhone 16 \uD800 Pro ${'x '.repeat(3000)}`).slice(0, 3),
        ['iphone', '16', 'pro']
      );
      assert.ok(modelTokens(`a `.repeat(1000)).length <= 256);

      const revokedArr = makeRevokedProxy([] as { name: string }[]);
      assert.deepEqual(rankModelCandidates('iPhone 16', revokedArr), []);

      const throwingCandidate = makeThrowingObject([
        'name',
        'brand',
        'model',
        'storage_gb',
        'model_key',
      ]);
      const valid = { name: 'Apple iPhone 16 128GB', storage_gb: 128 };
      const ranked = rankModelCandidates(
        'iPhone 16',
        [
          throwingCandidate as unknown as typeof valid,
          makeRevokedProxy({}) as unknown as typeof valid,
          new Date() as unknown as typeof valid,
          valid,
        ],
        128
      );
      assert.equal(ranked.includes(valid), true);

      // Sparse array: verify zero hole scanning via Proxy watch
      const watch = createHoleWatch();
      const sparse = new Array<typeof valid>(10_000_000);
      sparse[5_000_000] = valid;
      const sparseResult = rankModelCandidates(
        'iPhone 16',
        watch.track(sparse),
        -0
      );
      assert.deepEqual(sparseResult, [valid]);
      watch.assertNoHoleScan();
    });

    it('resists Object.prototype pollution during ranking', () => {
      const sparse = new Array<{ name: string; storage_gb?: number }>(
        1_000_000
      );
      sparse[42] = { name: 'Apple iPhone 16 Pro', storage_gb: 256 };
      sparse[99] = { name: 'Apple iPhone 16', storage_gb: 128 };

      withPollutedObjectPrototype(() => {
        const res = rankModelCandidates('iPhone 16', sparse, 128);
        assert.equal(res.length, 2);
        assert.equal(res[0]?.name, 'Apple iPhone 16');
      });
    });
  });

  describe('device-image-renditions.ts & device-images.ts', () => {
    it('exports frozen null-prototype rendition and credit maps', () => {
      assert.equal(Object.getPrototypeOf(DEVICE_IMAGE_RENDITIONS), null);
      assert.equal(Object.isFrozen(DEVICE_IMAGE_RENDITIONS), true);
      assert.equal(
        (DEVICE_IMAGE_RENDITIONS as Record<string, unknown>)['__proto__'],
        undefined
      );
      assert.equal(
        (DEVICE_IMAGE_RENDITIONS as Record<string, unknown>)['constructor'],
        undefined
      );
      assert.equal(
        (DEVICE_IMAGE_RENDITIONS as Record<string, unknown>)['toString'],
        undefined
      );

      const sample =
        DEVICE_IMAGE_RENDITIONS['apple-macbook-pro-m4-pro-14-inch-512gb'];
      assert.ok(sample);
      assert.equal(Object.isFrozen(sample), true);
      assert.equal(Object.isFrozen(sample.widths), true);

      assert.equal(Object.getPrototypeOf(DEVICE_IMAGE_CREDITS), null);
      assert.equal(Object.isFrozen(DEVICE_IMAGE_CREDITS), true);
    });

    it('guards deviceImageSizesForHeight against overflow, NaN, and revoked proxies', () => {
      const multiWidthSrc =
        '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg';
      assert.equal(
        deviceImageSizesForHeight(multiWidthSrc, {
          phone: 1e308,
          other: 350,
        }),
        undefined
      );
      assert.equal(
        deviceImageSizesForHeight(multiWidthSrc, {
          phone: Number.NaN,
          other: 350,
        }),
        undefined
      );
      assert.equal(
        deviceImageSizesForHeight(multiWidthSrc, {
          phone: -10,
          other: 350,
        }),
        undefined
      );
      assert.equal(
        deviceImageSizesForHeight(
          multiWidthSrc,
          makeRevokedProxy({ phone: 190, other: 350 })
        ),
        undefined
      );
      assert.equal(
        deviceImageSizesForHeight(multiWidthSrc, { phone: -0, other: 350 }),
        '(max-width: 767.98px) 0px, 350px'
      );
      assert.equal(
        deviceImageSrcSet(`/img/devices/${'a'.repeat(1000)}.jpg`),
        null
      );
    });

    it('guards deviceImageJsonLd against flip-flopping throwing getters and lone surrogates', () => {
      let reads = 0;
      const flipFlopCredit: Record<string, unknown> = {
        sourceUrl: 'https://commons.wikimedia.org/wiki/File:Test.jpg',
        license: 'CC BY-SA 4.0',
        licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
      };
      Object.defineProperty(flipFlopCredit, 'author', {
        enumerable: true,
        configurable: true,
        get() {
          reads += 1;
          if (reads > 1) throw new Error('second-read-boom');
          return 'Author Name';
        },
      });
      const credits = {
        'sample-phone': flipFlopCredit as unknown as DeviceImageCredit,
      };
      const node = deviceImageJsonLd(
        '/img/devices/sample-phone.jpg',
        'https://rate.vn/img/devices/sample-phone.jpg\uD800',
        credits
      );
      assert.equal(node, 'https://rate.vn/img/devices/sample-phone.jpg');
      assert.equal(
        deviceImageCredit(
          '/img/devices/sample-phone.jpg',
          makeRevokedProxy(credits)
        ),
        null
      );
    });
  });

  describe('image-placeholder.ts', () => {
    it('rejects protocol-relative URLs, control chars, oversized URLs, and sparse holes', () => {
      assert.equal(
        categoryKeyOf('/smartphones/iphone-16\uD800'),
        'smartphones'
      );
      assert.equal(imagePlaceholderKind('__proto__', 'constructor'), 'generic');
      assert.equal(
        imagePlaceholderKind(`/${'a'.repeat(2000)}`, 'service'),
        'service'
      );

      const candidates = imageCandidates('https://cdn.example.com/a.jpg', [
        '//evil.example.com/spoof.jpg',
        'https://cdn.example.com/bad\u0000.jpg',
        `https://cdn.example.com/${'x'.repeat(3000)}.jpg`,
        '/img/valid.webp',
        'javascript:alert(1)',
      ]);
      assert.deepEqual(candidates, [
        'https://cdn.example.com/a.jpg',
        '/img/valid.webp',
      ]);

      const watch = createHoleWatch();
      const sparseImgs = new Array<unknown>(10_000_000);
      sparseImgs[123] = 'https://cdn.example.com/ok.jpg';
      const sparseFailed = new Array<string>(10_000_000);
      sparseFailed[456] = 'https://cdn.example.com/fail.jpg';

      const out = imageCandidates(null, watch.track(sparseImgs));
      assert.deepEqual(out, ['https://cdn.example.com/ok.jpg']);
      assert.equal(
        nextUnfailedImage(
          watch.track(sparseImgs) as string[],
          watch.track(sparseFailed)
        ),
        'https://cdn.example.com/ok.jpg'
      );
      watch.assertNoHoleScan();
    });
  });

  describe('product-competitors.ts', () => {
    it('guards rankRelatedCompetitors, peerPriceDelta, and buildKeySpecLine against hostile inputs', () => {
      assert.equal(peerPriceDelta(Number.NaN, 10_000_000), 0);
      assert.equal(peerPriceDelta(Number.POSITIVE_INFINITY, 10_000_000), 0);
      assert.equal(peerPriceDelta(-0, 10_000_000), 0);
      assert.equal(peerPriceDelta(10_000_000, 10_000_000), 0);
      assert.equal(
        Object.is(peerPriceDelta(10_000_000, 10_000_000), -0),
        false
      );

      const watch = createHoleWatch();
      const sparsePeers = new Array<{ slug: string; min_price: number }>(
        10_000_000
      );
      sparsePeers[7] = { slug: 'peer-a', min_price: 15_000_000 };
      sparsePeers[8] = makeThrowingObject(['slug', 'min_price']) as unknown as {
        slug: string;
        min_price: number;
      };
      sparsePeers[9] = makeRevokedProxy({ slug: 'revoked', min_price: 1 });
      const ranked = rankRelatedCompetitors(
        watch.track(sparsePeers),
        'current-phone',
        14_000_000,
        3
      );
      assert.equal(ranked.length, 1);
      assert.equal(ranked[0]?.slug, 'peer-a');
      watch.assertNoHoleScan();

      // Surrogate-pair-safe truncation in buildKeySpecLine
      const emojiChip = `${'🔥'.repeat(60)}\uD800`;
      const line = buildKeySpecLine(
        {
          key_specs: { chip: emojiChip },
          specifications: {},
          ram_gb: 8,
          storage_gb: 256,
          battery_mah: 5000,
        },
        'smartphones'
      );
      assert.equal(HAS_LONE_SURROGATE_RE.test(line), false);
      assert.equal(buildKeySpecLine(makeRevokedProxy({}) as never), '');
    });
  });

  describe('product-variant-links.ts', () => {
    it('guards masterSiblingKeyPrefix, siblingsInCategory, and buildProductVariantLinks', () => {
      assert.equal(
        masterSiblingKeyPrefix('apple:iphone-16:128gb'),
        'apple:iphone-16:'
      );
      assert.equal(
        masterSiblingKeyPrefix(`apple:${'a'.repeat(500)}:128gb`),
        ''
      );
      assert.equal(masterSiblingKeyPrefix('apple:iphone-16\uD800:128gb'), '');

      const revokedMap = makeRevokedProxy(new Map<string, string>());
      assert.equal(
        siblingsInCategory(
          [
            {
              slug: 'iphone-16',
              category_id: 'c1',
              metadata: { category_slug: 'smartphones' },
            },
          ],
          'smartphones',
          revokedMap
        ).length,
        1
      );

      const watch = createHoleWatch();
      const sparseSiblings = new Array<Record<string, unknown>>(10_000_000);
      sparseSiblings[5] = {
        slug: 'iphone-16-256gb',
        name: 'iPhone 16 256GB',
        model_key: 'apple:iphone-16:256gb',
        storage_gb: 256,
        min_price: 22_000_000,
      };
      sparseSiblings[6] = makeThrowingObject(['slug', 'name', 'model_key']);
      sparseSiblings[7] = makeRevokedProxy({});

      const links = buildProductVariantLinks(
        {
          slug: 'iphone-16-128gb',
          name: 'iPhone 16 128GB',
          model_key: 'apple:iphone-16:128gb',
          storage_gb: 128,
          min_price: 19_000_000,
        },
        watch.track(sparseSiblings) as never
      );
      assert.ok(links);
      assert.equal(links.length, 2);
      assert.equal(links[0]?.slug, 'iphone-16-128gb');
      assert.equal(links[1]?.slug, 'iphone-16-256gb');
      watch.assertNoHoleScan();
    });
  });

  describe('product-market-stats.ts', () => {
    it('guards against revoked proxies, sparse arrays, control chars, and non-finite numbers', () => {
      assert.deepEqual(productMarketStats(makeRevokedProxy({})), {
        minPrice: 0,
        maxPrice: 0,
        sellerCount: 0,
      });
      assert.deepEqual(
        productMarketStats({
          min_price: '1000000\u0000',
          max_price: Number.POSITIVE_INFINITY,
          merchant_count: Number.NaN,
        }),
        { minPrice: 0, maxPrice: 0, sellerCount: 0 }
      );
      assert.equal(toOfferAvailability('in_stock'), 'in_stock');
      assert.equal(toOfferAvailability('__proto__'), null);
      assert.equal(isOfferUnavailable(makeRevokedProxy({})), false);
      assert.equal(isOfferStale(makeRevokedProxy({}), Date.now()), false);
      assert.equal(isOfferCurrent(makeRevokedProxy({}), Date.now()), false);
      assert.equal(
        isOfferStale(
          {
            availability: 'in_stock',
            observed_at: '2020-01-01T00:00:00Z',
          },
          Number.NaN
        ),
        false
      );

      const now = Date.parse('2026-12-07T00:00:00Z');
      const watch = createHoleWatch();
      const sparseOffers = new Array<Record<string, unknown>>(10_000_000);
      sparseOffers[10] = {
        availability: 'in_stock',
        observed_at: '2026-01-01T00:00:00Z',
        price_current: 10_000_000,
      };
      sparseOffers[20] = {
        availability: 'in_stock',
        observed_at: '2026-12-06T00:00:00Z',
        price_current: 12_000_000,
        merchant: { id: 'm1' },
      };
      const stats = freshMarketStats(
        { minPrice: 10_000_000, maxPrice: 12_000_000, sellerCount: 2 },
        watch.track(sparseOffers) as never,
        now
      );
      assert.deepEqual(stats, {
        minPrice: 12_000_000,
        maxPrice: 12_000_000,
        sellerCount: 1,
      });
      watch.assertNoHoleScan();
    });
  });

  describe('versus-verdict.ts', () => {
    it('guards against revoked proxies, unsafe persona keys, lone surrogates, and long strings', () => {
      assert.equal(isVersusScoreTie(Number.NaN, Number.NaN), false);
      assert.equal(isVersusScoreTie(4.35, 4.4), true);

      assert.deepEqual(versusVerdictCopy(makeRevokedProxy({}) as never, 'en'), {
        key: 'versusAutoVerdictNoScore',
        values: {},
        weightsLabel: null,
      });

      const copy = versusVerdictFor(
        {
          tie: false,
          finalA: 4.5,
          finalB: 4.1,
          winner: {
            slug: 'a',
            name: `${'😀'.repeat(300)}\uD800`,
            expertScore10: 8.6,
          },
        },
        'a',
        '__proto__',
        { custom: 'Custom Weights' },
        'en'
      );
      assert.equal(copy.key, 'versusAutoVerdict');
      if (copy.key === 'versusAutoVerdict') {
        assert.equal(HAS_LONE_SURROGATE_RE.test(copy.values.winner), false);
        assert.ok(copy.values.winner.length <= 512);
        assert.equal(copy.values.expertSuffix, ' (Expert ★ 4.3)');
      }
      assert.equal(copy.weightsLabel, 'Custom Weights');

      assert.equal(
        versusPersonaLeadCopy(
          makeRevokedProxy({}) as never,
          'a',
          'gaming',
          { custom: 'Custom' },
          'vi'
        ),
        null
      );
    });
  });

  describe('rating-display.ts (strict 5-star policy)', () => {
    it('preserves exact 5-star conversion and half-up rounding while rejecting hostile inputs', () => {
      assert.equal(displayRating(4.6), 4.6);
      assert.equal(displayRating(7), 5);
      assert.equal(displayRating(-0), null);
      assert.equal(displayRating(Number.NaN), null);
      assert.equal(displayRating(Number.POSITIVE_INFINITY), null);
      assert.equal(displayRating('4.5\u0000'), null);
      assert.equal(displayRating('4.5\uD800'), null);
      assert.equal(displayRating('0x4'), null);

      // Exact half-up decimal rounding
      assert.equal(formatScoreFixed(4.35, 1), '4.4');
      assert.equal(formatScoreFixed(1.005, 2), '1.01');
      assert.equal(roundScore(4.35, 1), 4.4);
      assert.equal(displayedScore5(4.35), 4.4);
      assert.equal(displayedScore5(-0), 0);
      assert.equal(Object.is(displayedScore5(-0), -0), false);

      // Strict 5-star conversion from 10-point stored expert score
      assert.equal(expertScore10ToStars5(6.2), 3.1);
      assert.equal(expertScore10ToStars5(8.7), 4.4);
      assert.equal(expertScore10ToStars5(12), 5);
      assert.equal(expertScore10ToStars5(0), null);
      assert.equal(expertScore10ToStars5(-5), null);
      assert.equal(expertScore10ToStars5(Number.NaN), null);
      assert.equal(expertScore10ToStars5('6.2\uD800'), null);

      assert.equal(ratingTone(3.96), 'good');
      assert.equal(ratingTone(Number.NaN), 'poor');
      assert.equal(ratingFillPercent(4.0), 80);
      assert.equal(ratingFillPercent(-5), 0);
      assert.equal(ratingFillPercent(Number.POSITIVE_INFINITY), 0);

      assert.equal(formatStarsText(4.8, 'en'), '★ 4.8');
      assert.equal(formatExpertStarsText(6.2, 'en'), '★ 3.1');
      assert.equal(formatRatingValue(4.6, 'cs'), '4,6');
      assert.equal(formatRatingAttr(4.6, 'vi\uD800'), '4.6');
      assert.equal(formatRatingCount(Number.POSITIVE_INFINITY, 'en'), '0');
      assert.equal(formatRatingCount(-10, 'en'), '0');
      assert.equal(
        formatRatingCount(1e300, 'en'),
        Number.MAX_SAFE_INTEGER.toLocaleString('en-US', {
          maximumFractionDigits: 0,
        })
      );
    });
  });

  describe('jreviews-user-score.ts', () => {
    it('guards against revoked proxies, throwing getters, sparse arrays, and weight overflow', () => {
      assert.deepEqual(
        computeJReviewsUserScores(
          makeRevokedProxy([]) as never,
          Number.NaN,
          Number.POSITIVE_INFINITY
        ),
        {
          user: null,
          bayesianUser: null,
          bayesianConfidence: 0,
          userWeightSum: 0,
        }
      );

      const watch = createHoleWatch();
      const sparseReviews = new Array<Record<string, unknown>>(10_000_000);
      sparseReviews[1] = {
        reviewer_type: 'user',
        include_in_rating: true,
        helpfulness_weight: 2,
        rating_star: 5,
      };
      sparseReviews[2] = {
        reviewer_type: 'expert',
        include_in_rating: true,
        helpfulness_weight: 10,
        rating_star: 1,
      };
      sparseReviews[3] = {
        reviewer_type: 'user',
        include_in_rating: true,
        helpfulness_weight: 1e308,
        rating_star: 5,
      };
      sparseReviews[4] = makeThrowingObject([
        'reviewer_type',
        'include_in_rating',
        'helpfulness_weight',
        'rating_star',
      ]);
      sparseReviews[5] = makeRevokedProxy({});

      const watchedRes = computeJReviewsUserScores(
        watch.track(sparseReviews) as never,
        null,
        0
      );
      assert.equal(watchedRes.user, 5);
      assert.equal(watchedRes.userWeightSum, 2);
      assert.equal(watchedRes.bayesianUser, 4.52);
      assert.equal(watchedRes.bayesianConfidence, 0.4);
      watch.assertNoHoleScan();

      withPollutedObjectPrototype(() => {
        const res = computeJReviewsUserScores(sparseReviews as never, null, 0);
        assert.equal(res.user, 5);
        assert.equal(res.userWeightSum, 2);
        assert.equal(res.bayesianUser, 4.52);
        assert.equal(res.bayesianConfidence, 0.4);
      });
    });
  });
});
