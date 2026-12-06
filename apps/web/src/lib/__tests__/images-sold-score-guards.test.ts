import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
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
import {
  computeJReviewsUserScores,
  type JReviewsUserScoreReview,
} from '../jreviews-user-score';
import { formatSoldCount, hasSoldCount } from '../sold-count';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class HeightBox {
  phone = 190;
  other = 350;
}

class CreditBox {
  'sample-phone': DeviceImageCredit = {
    author: 'Box Author',
    sourceUrl: 'https://commons.wikimedia.org/wiki/File:Box.jpg',
    license: 'CC BY-SA 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
  };
}

class ReviewBox implements JReviewsUserScoreReview {
  reviewer_type = 'user';
  include_in_rating = true;
  helpfulness_weight = 1;
  rating_star = 5;
}

describe('images, sold-count, and jreviews-user-score guards (DOS/Rate#3176)', () => {
  it('stays client-safe, free of non-ASCII dashes, and enforces 5-star policy', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../device-images.ts',
      '../image-placeholder.ts',
      '../sold-count.ts',
      '../jreviews-user-score.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:*`);
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"][^'"]*server\/rate/,
        `${rel} must not import server/rate`
      );
      assert.equal(
        src.includes('\u2014'),
        false,
        `${rel} must not contain em-dash`
      );
      assert.equal(
        src.includes('\u2013'),
        false,
        `${rel} must not contain en-dash`
      );
      assert.equal(
        src.includes('&mdash;'),
        false,
        `${rel} must not contain &mdash;`
      );
    }

    const scoreSrc = readFileSync(
      path.resolve(dir, '../jreviews-user-score.ts'),
      'utf8'
    );
    assert.equal(
      scoreSrc.includes('/10'),
      false,
      'jreviews-user-score.ts must never reference a 10-point display scale'
    );
  });

  it('resists Object.prototype throwing getters/setters and rejects prototype keys', () => {
    const pollutedKeys = [
      'get',
      'set',
      '0',
      '1',
      '2',
      'ok',
      'value',
      'present',
      'hash',
      'widths',
      'aspect',
      'phone',
      'other',
      'author',
      'authorLang',
      'sourceUrl',
      'license',
      'licenseUrl',
      'creator',
      'contentUrl',
      'creditText',
      'acquireLicensePage',
      'notation',
      'maximumFractionDigits',
      'style',
      'currency',
      'localeMatcher',
      'reviewer_type',
      'include_in_rating',
      'helpfulness_weight',
      'rating_star',
      'user',
      'bayesianUser',
      'bayesianConfidence',
      'userWeightSum',
      'polluted',
      'test-polluted-slug',
    ];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
      defineRaw(Object.prototype, key, {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error(`polluted Object.prototype.${key} getter`);
        },
        set() {
          throw new Error(`polluted Object.prototype.${key} setter`);
        },
      });
    }

    try {
      // DEVICE_IMAGE_RENDITIONS must reject prototype and unsafe keys
      for (const badSlug of [
        'constructor',
        'prototype',
        '__proto__',
        'toString',
        'polluted',
        'test-polluted-slug',
      ]) {
        const badPath = `/img/devices/${badSlug}.jpg`;
        assert.equal(deviceImageSrcSet(badPath), null, badSlug);
        assert.equal(
          deviceImageSizesForHeight(badPath, { phone: 190, other: 350 }),
          undefined,
          badSlug
        );
        assert.equal(deviceImageCredit(badPath), null, badSlug);
        assert.equal(
          deviceImageJsonLd(badPath, `https://rate.vn${badPath}`),
          `https://rate.vn${badPath}`,
          badSlug
        );
      }

      // Valid device-images lookups still succeed under pollution
      const srcSet = deviceImageSrcSet(
        '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg'
      );
      assert.ok(srcSet && srcSet.includes('200w') && srcSet.includes('800w'));
      assert.equal(
        deviceImageSizesForHeight(
          '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg',
          { phone: 190, other: 350 }
        ),
        '(max-width: 767.98px) 190px, 350px'
      );

      const sampleCredits: Record<string, DeviceImageCredit> = {
        'sample-phone': {
          author: 'Sample Author',
          sourceUrl: 'https://commons.wikimedia.org/wiki/File:Sample_phone.jpg',
          license: 'CC BY-SA 4.0',
          licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
        },
      };
      assert.equal(
        deviceImageCredit('/img/devices/sample-phone.jpg', sampleCredits),
        sampleCredits['sample-phone']
      );
      const ld = deviceImageJsonLd(
        '/img/devices/sample-phone.jpg',
        'https://rate.vn/img/devices/sample-phone.jpg',
        sampleCredits
      );
      assert.equal(typeof ld, 'object');
      assert.equal((ld as Record<string, unknown>)['@type'], 'ImageObject');

      // image-placeholder under pollution
      assert.equal(categoryKeyOf('/cafes/hanoi?x=1'), 'cafes');
      assert.equal(imagePlaceholderKind('constructor', 'prototype'), 'generic');
      assert.equal(imagePlaceholderKind('__proto__', 'polluted'), 'generic');
      assert.equal(imagePlaceholderKind('/cafes'), 'cafe');
      assert.equal(imagePlaceholderKind('unknown', 'service'), 'service');
      const candidates = imageCandidates('https://cdn.example.com/a.jpg', [
        'https://cdn.example.com/b.jpg',
        '/img/local.webp',
      ]);
      assert.equal(candidates.length, 3);
      assert.equal(candidates[0], 'https://cdn.example.com/a.jpg');
      assert.equal(
        nextUnfailedImage(candidates, ['https://cdn.example.com/a.jpg']),
        'https://cdn.example.com/b.jpg'
      );

      // sold-count under pollution (including Intl.NumberFormat options)
      assert.equal(formatSoldCount(20_000, '20k+', 'en'), '20K+');
      assert.equal(formatSoldCount(20_000, '20k+', 'vi'), '20k+');
      assert.equal(formatSoldCount(23_873, null, 'en'), '23,873');
      assert.equal(hasSoldCount(20_000), true);

      // jreviews-user-score under pollution
      const scores = computeJReviewsUserScores(
        [
          {
            reviewer_type: 'user',
            include_in_rating: true,
            helpfulness_weight: 1,
            rating_star: 5,
          },
        ],
        null,
        0
      );
      assert.equal(scores.user, 5);
      assert.equal(scores.bayesianUser, 4.4);
      assert.equal(scores.bayesianConfidence, 0.25);
      assert.equal(scores.userWeightSum, 1);
    } finally {
      for (const [key, desc] of saved.entries()) {
        if (desc) {
          defineRaw(Object.prototype, key, desc);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }
  });

  it('handles revoked Proxies, non-plain instances, and throwing getters safely', () => {
    const revokedObj = Proxy.revocable({}, {});
    revokedObj.revoke();
    const revokedArr = Proxy.revocable<unknown[]>([], {});
    revokedArr.revoke();

    // device-images
    assert.equal(
      deviceImageSizesForHeight(
        '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg',
        revokedObj.proxy as unknown as { phone: number; other: number }
      ),
      undefined
    );
    assert.equal(
      deviceImageSizesForHeight(
        '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg',
        new HeightBox()
      ),
      undefined
    );
    const throwingHeights = {};
    defineRaw(throwingHeights, 'phone', {
      enumerable: true,
      get() {
        throw new Error('boom phone');
      },
    });
    defineRaw(throwingHeights, 'other', { value: 350, enumerable: true });
    assert.equal(
      deviceImageSizesForHeight(
        '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg',
        throwingHeights as { phone: number; other: number }
      ),
      undefined
    );

    assert.equal(
      deviceImageCredit(
        '/img/devices/sample-phone.jpg',
        revokedObj.proxy as unknown as Record<string, DeviceImageCredit>
      ),
      null
    );
    assert.equal(
      deviceImageCredit(
        '/img/devices/sample-phone.jpg',
        new CreditBox() as unknown as Record<string, DeviceImageCredit>
      ),
      null
    );
    const throwingCredits: Record<string, DeviceImageCredit> = {};
    defineRaw(throwingCredits, 'sample-phone', {
      enumerable: true,
      get() {
        throw new Error('boom credit');
      },
    });
    assert.equal(
      deviceImageCredit('/img/devices/sample-phone.jpg', throwingCredits),
      null
    );
    const throwingCreditField: Record<string, unknown> = {
      sourceUrl: 'https://commons.wikimedia.org/wiki/File:X.jpg',
      license: 'CC BY-SA 4.0',
      licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
    };
    defineRaw(throwingCreditField, 'author', {
      enumerable: true,
      get() {
        throw new Error('boom author');
      },
    });
    assert.equal(
      deviceImageCredit('/img/devices/sample-phone.jpg', {
        'sample-phone': throwingCreditField as unknown as DeviceImageCredit,
      }),
      null
    );

    // image-placeholder
    assert.deepEqual(
      imageCandidates('https://cdn.example.com/a.jpg', revokedArr.proxy),
      ['https://cdn.example.com/a.jpg']
    );
    const throwingImages: unknown[] = ['https://cdn.example.com/ok.jpg'];
    defineRaw(throwingImages, 1, {
      enumerable: true,
      get() {
        throw new Error('boom image');
      },
    });
    throwingImages[2] = 'https://cdn.example.com/ok2.jpg';
    assert.deepEqual(imageCandidates(null, throwingImages), [
      'https://cdn.example.com/ok.jpg',
      'https://cdn.example.com/ok2.jpg',
    ]);

    assert.equal(
      nextUnfailedImage(
        revokedArr.proxy as unknown as string[],
        revokedArr.proxy as unknown as string[]
      ),
      null
    );
    assert.equal(
      nextUnfailedImage(throwingImages as string[], [
        'https://cdn.example.com/ok.jpg',
      ]),
      'https://cdn.example.com/ok2.jpg'
    );

    // sold-count
    assert.equal(
      formatSoldCount(
        revokedObj.proxy as unknown as number,
        revokedObj.proxy as unknown as string,
        revokedObj.proxy as unknown as string
      ),
      '0'
    );
    assert.equal(hasSoldCount(revokedObj.proxy), false);
    const throwingToString = {
      toString() {
        throw new Error('boom toString');
      },
      valueOf() {
        throw new Error('boom valueOf');
      },
    };
    assert.equal(hasSoldCount(throwingToString), false);

    // jreviews-user-score
    assert.deepEqual(
      computeJReviewsUserScores(
        revokedArr.proxy as unknown as JReviewsUserScoreReview[],
        null,
        0
      ),
      {
        user: null,
        bayesianUser: null,
        bayesianConfidence: 0,
        userWeightSum: 0,
      }
    );

    const throwingReview = {};
    defineRaw(throwingReview, 'reviewer_type', {
      enumerable: true,
      get() {
        throw new Error('boom reviewer_type');
      },
    });
    defineRaw(throwingReview, 'include_in_rating', {
      value: true,
      enumerable: true,
    });
    defineRaw(throwingReview, 'helpfulness_weight', {
      value: 1,
      enumerable: true,
    });
    defineRaw(throwingReview, 'rating_star', { value: 5, enumerable: true });

    const mixedReviews: unknown[] = [
      revokedObj.proxy,
      new ReviewBox(),
      throwingReview,
      {
        reviewer_type: 'user',
        include_in_rating: true,
        helpfulness_weight: 2,
        rating_star: 4,
      },
    ];
    defineRaw(mixedReviews, 4, {
      enumerable: true,
      get() {
        throw new Error('boom array slot');
      },
    });

    const mixedResult = computeJReviewsUserScores(
      mixedReviews as JReviewsUserScoreReview[],
      null,
      0
    );
    assert.equal(mixedResult.user, 4);
    assert.equal(mixedResult.userWeightSum, 2);
    assert.equal(mixedResult.bayesianUser, 4.12);
    assert.equal(mixedResult.bayesianConfidence, 0.4);
  });

  it('never scans holes of huge sparse arrays', () => {
    const watch = createHoleWatch();

    const sparseImages = new Array<unknown>(10_000_000);
    sparseImages[12] = 'https://cdn.example.com/first.jpg';
    sparseImages[9_999_999] = 'https://cdn.example.com/last.jpg';
    assert.deepEqual(imageCandidates(null, watch.track(sparseImages)), [
      'https://cdn.example.com/first.jpg',
      'https://cdn.example.com/last.jpg',
    ]);

    const sparseCandidates = new Array<string>(10_000_000);
    sparseCandidates[5] = 'https://cdn.example.com/fail.jpg';
    sparseCandidates[9_999_990] = 'https://cdn.example.com/good.jpg';
    const sparseFailed = new Array<string>(10_000_000);
    sparseFailed[3] = 'https://cdn.example.com/fail.jpg';
    assert.equal(
      nextUnfailedImage(
        watch.track(sparseCandidates),
        watch.track(sparseFailed)
      ),
      'https://cdn.example.com/good.jpg'
    );

    const sparseReviews = new Array<JReviewsUserScoreReview>(10_000_000);
    sparseReviews[7] = {
      reviewer_type: 'user',
      include_in_rating: true,
      helpfulness_weight: 1,
      rating_star: 5,
    };
    sparseReviews[9_999_995] = {
      reviewer_type: 'user',
      include_in_rating: true,
      helpfulness_weight: 1,
      rating_star: 3,
    };
    const sparseScores = computeJReviewsUserScores(
      watch.track(sparseReviews),
      null,
      0
    );
    assert.equal(sparseScores.user, 4);
    assert.equal(sparseScores.userWeightSum, 2);

    watch.assertNoHoleScan();
  });

  it('guards -0, NaN, Infinity, out-of-range, and radix number strings while preserving 5-star Bayesian math', () => {
    // device-images
    assert.equal(
      deviceImageSizesForHeight(
        '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg',
        { phone: -0, other: -0 }
      ),
      '(max-width: 767.98px) 0px, 0px'
    );
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -Infinity, -1]) {
      assert.equal(
        deviceImageSizesForHeight(
          '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg',
          { phone: bad, other: 350 }
        ),
        undefined
      );
      assert.equal(
        deviceImageSizesForHeight(
          '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg',
          { phone: 190, other: bad }
        ),
        undefined
      );
    }

    // sold-count
    assert.equal(formatSoldCount(-0, null, 'en'), '0');
    assert.equal(formatSoldCount(Number.POSITIVE_INFINITY, '20k+', 'en'), '0');
    assert.equal(formatSoldCount(Number.NEGATIVE_INFINITY, '20k+', 'en'), '0');
    for (const badSold of [
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '0x10',
      '0XFF',
      '0b1010',
      '0o77',
      '+0x10',
      '1e5',
      '-0',
      100_000_001,
    ]) {
      assert.equal(hasSoldCount(badSold), false, String(badSold));
    }
    assert.equal(hasSoldCount('12345'), true);

    // jreviews-user-score: exact 5-star Bayesian math (DOS/Rate#1144)
    const nineRatingOnly: JReviewsUserScoreReview[] = Array.from(
      { length: 9 },
      () => ({
        reviewer_type: 'user',
        include_in_rating: true,
        helpfulness_weight: 0.25,
        rating_star: 5,
      })
    );
    const bayesian = computeJReviewsUserScores(nineRatingOnly, 5, 5);
    assert.equal(bayesian.user, 5);
    assert.equal(bayesian.bayesianUser, 4.54);
    assert.equal(bayesian.bayesianConfidence, 0.43);
    assert.equal(bayesian.userWeightSum, 2.25);

    // Invalid numbers & -0 normalized
    const invalidNumeric = computeJReviewsUserScores(
      [
        {
          reviewer_type: 'user',
          include_in_rating: true,
          helpfulness_weight: Number.NaN,
          rating_star: 5,
        },
        {
          reviewer_type: 'user',
          include_in_rating: true,
          helpfulness_weight: Number.POSITIVE_INFINITY,
          rating_star: 5,
        },
        {
          reviewer_type: 'user',
          include_in_rating: true,
          helpfulness_weight: -0,
          rating_star: 5,
        },
        {
          reviewer_type: 'user',
          include_in_rating: true,
          helpfulness_weight: 1,
          rating_star: Number.NaN,
        },
        {
          reviewer_type: 'user',
          include_in_rating: true,
          helpfulness_weight: 1,
          rating_star: 6,
        },
        {
          reviewer_type: 'user',
          include_in_rating: true,
          helpfulness_weight: 1,
          rating_star: -1,
        },
      ],
      -0,
      Number.NaN
    );
    assert.equal(invalidNumeric.user, null);
    assert.equal(invalidNumeric.bayesianUser, null);
    assert.equal(Object.is(invalidNumeric.bayesianConfidence, -0), false);
    assert.equal(Object.is(invalidNumeric.userWeightSum, -0), false);
    assert.equal(invalidNumeric.bayesianConfidence, 0);
    assert.equal(invalidNumeric.userWeightSum, 0);

    // Out-of-range fallback ratings rejected
    const outOfRangeFallback = computeJReviewsUserScores([], 9.5, 10);
    assert.equal(outOfRangeFallback.user, null);
    assert.equal(outOfRangeFallback.bayesianUser, null);
  });

  it('sanitizes lone UTF-16 surrogates across all four modules', () => {
    const sampleCredits: Record<string, DeviceImageCredit> = {
      'sample-phone': {
        author: 'Author\uD800Name',
        sourceUrl: 'https://commons.wikimedia.org/wiki/File:S\uDC00.jpg',
        license: 'CC BY-SA 4.0',
        licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/\uD800',
      },
    };
    const ld = deviceImageJsonLd(
      '/img/devices/sample-phone.jpg',
      'https://rate.vn/img/devices/sample-phone.jpg\uD800',
      sampleCredits
    ) as Record<string, unknown>;
    assert.equal(LONE_SURROGATE_RE.test(JSON.stringify(ld)), false);

    assert.equal(categoryKeyOf('/cafes\uD800/slug'), 'cafes');
    assert.equal(imagePlaceholderKind('cafes\uDC00'), 'cafe');
    assert.equal(imagePlaceholderKind('unknown', 'place\uD800'), 'place');
    const cands = imageCandidates('https://cdn.example.com/a\uD800.jpg', [
      'https://cdn.example.com/b\uDC00.jpg',
    ]);
    assert.deepEqual(cands, [
      'https://cdn.example.com/a.jpg',
      'https://cdn.example.com/b.jpg',
    ]);
    assert.equal(
      nextUnfailedImage(
        ['https://cdn.example.com/a\uD800.jpg'],
        ['https://cdn.example.com/a.jpg']
      ),
      null
    );

    const soldLabel = formatSoldCount(20_000, '20k+\uD800', 'vi\uDC00');
    assert.equal(soldLabel, '20k+');
    assert.equal(LONE_SURROGATE_RE.test(soldLabel), false);
    assert.equal(hasSoldCount('20000\uD800'), true);

    const expertWithSurrogate = computeJReviewsUserScores(
      [
        {
          reviewer_type: 'expert\uD800',
          include_in_rating: true,
          helpfulness_weight: 2,
          rating_star: 5,
        },
        {
          reviewer_type: 'user\uDC00',
          include_in_rating: true,
          helpfulness_weight: 1,
          rating_star: 4,
        },
      ],
      null,
      0
    );
    assert.equal(expertWithSurrogate.user, 4);
    assert.equal(expertWithSurrogate.userWeightSum, 1);
  });

  it('keeps regex checks stateless across consecutive calls', () => {
    for (let i = 0; i < 5; i += 1) {
      assert.ok(
        deviceImageSrcSet(
          '/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg'
        )
      );
      assert.equal(categoryKeyOf('/cafes/slug?q=1#top'), 'cafes');
      assert.deepEqual(
        imageCandidates('https://cdn.example.com/a.jpg', ['/img/b.webp']),
        ['https://cdn.example.com/a.jpg', '/img/b.webp']
      );
      assert.equal(formatSoldCount(20_000, '20k+', 'vi'), '20k+');
      assert.equal(hasSoldCount('20000'), true);
      assert.equal(hasSoldCount('0x20'), false);
    }
  });
});
