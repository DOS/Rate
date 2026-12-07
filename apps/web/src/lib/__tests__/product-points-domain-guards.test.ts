import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  eligiblePointReviewWeight,
  isEligiblePointReview,
  isPointLineBeforeCutoff,
  mapLegacyPointCriterionKey,
  normalizePointCriterionKey,
  pointCriterionMessageKey,
  preferProductPointsMethod,
  resolvePointCriterionLabel,
  selectProductPoints,
  type PointEligibleReviewCandidate,
  type PointReviewLineCandidate,
  type StoredProductPointRow,
} from '../product-points-display';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  computeBayesianRatingSummary,
  isCanonicalCategorySlug,
  productRatingScore5,
  rankMasterProductsForLeaderboard,
  resolveCompareBatteryMah,
  resolveCompareDisplaySizeInch,
  resolveCompareExpertRating10,
  resolveCompareExpertRating5,
  resolveCompareExpertRating5Shown,
  resolveCompareMemoryScore,
  resolveCompareRamGb,
  resolveCompareStorageGb,
} from '../rate-domain';
import { createHoleWatch } from './sparse-guard';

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

class CustomPointRow {
  id = 'custom-1';
  criterion_key = 'battery';
  kind = 'pro';
  label = 'Custom class point';
  support = 5;
  reviewer_count = 4;
  has_expert = false;
  method = 'ai';
  updated_at = '2026-11-01T00:00:00Z';
}

class CustomProductRecord {
  rating_score = 4.6;
  expert_rating = 8.4;
  screen_size_inch = 6.7;
  ram_gb = 12;
  storage_gb = 256;
  battery_mah = 5000;
}

function makeValidPointRow(
  id: string,
  overrides: Partial<StoredProductPointRow> = {}
): StoredProductPointRow {
  return {
    id,
    criterion_key: 'battery',
    kind: 'pro',
    label: `Solid battery life ${id}`,
    support: 6.5,
    reviewer_count: 8,
    has_expert: false,
    last_seen: '2026-11-01T00:00:00Z',
    method: 'ai',
    updated_at: '2026-11-02T00:00:00Z',
    ...overrides,
  };
}

describe('product-points-display guards', () => {
  it('guards criterion key helpers against unsafe keys, non-strings, overlong inputs, and throwing translators', () => {
    for (const unsafe of ['__proto__', 'constructor', 'prototype']) {
      assert.equal(pointCriterionMessageKey(unsafe), null);
      assert.equal(mapLegacyPointCriterionKey('smartphones', unsafe), null);
      assert.equal(mapLegacyPointCriterionKey(unsafe, 'battery'), 'battery');
      assert.equal(normalizePointCriterionKey(unsafe), null);
      assert.equal(resolvePointCriterionLabel(unsafe, 'smartphones', 'en'), '');
    }

    assert.equal(pointCriterionMessageKey(123 as unknown as string), null);
    assert.equal(pointCriterionMessageKey('a'.repeat(100)), null);
    assert.equal(
      mapLegacyPointCriterionKey('smartphones', 123 as unknown as string),
      null
    );
    assert.equal(
      mapLegacyPointCriterionKey('smartphones', 'a'.repeat(100)),
      null
    );
    assert.equal(normalizePointCriterionKey(null), null);
    assert.equal(normalizePointCriterionKey('a'.repeat(100)), null);
    assert.equal(
      normalizePointCriterionKey('screen\uD800\u0007', 'earbuds\uDC00'),
      'sound'
    );

    const labelFromThrowingTranslator = resolvePointCriterionLabel(
      'battery\uD800',
      'unknown-category',
      'en\uDC00',
      () => {
        throw new Error('translator boom');
      }
    );
    assert.equal(typeof labelFromThrowingTranslator, 'string');
    assert.ok(labelFromThrowingTranslator.length > 0);
    assert.equal(
      resolvePointCriterionLabel(
        'battery',
        'smartphones',
        null as unknown as string
      ).length > 0,
      true
    );
  });

  it('isolates non-plain records, revoked proxies, throwing getters, and malformed numerics in point selection', () => {
    const revokedArray = Proxy.revocable<StoredProductPointRow[]>([], {});
    revokedArray.revoke();
    assert.deepEqual(preferProductPointsMethod(revokedArray.proxy), []);
    assert.equal(selectProductPoints(revokedArray.proxy), null);

    const revokedRow = Proxy.revocable<StoredProductPointRow>(
      makeValidPointRow('revoked-row'),
      {}
    );
    revokedRow.revoke();

    const revokedOptions = Proxy.revocable<Record<string, unknown>>({}, {});
    revokedOptions.revoke();

    const throwingRow: Record<string, unknown> = {};
    for (const key of [
      'id',
      'method',
      'kind',
      'label',
      'reviewer_count',
      'support',
      'has_expert',
      'has_own_words',
      'updated_at',
      'last_seen',
      'criterion_key',
    ]) {
      defineRaw(throwingRow, key, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }

    const throwingValueOf = {
      valueOf() {
        throw new Error('valueOf boom');
      },
    };

    const validRow = makeValidPointRow('clean\uD800\u0007-1', {
      label: 'Great\uD800 screen\u0000 quality\uDC00',
      support: -0,
      reviewer_count: 3,
      updated_at: '2026-11-05T10:00:00Z\uD800',
    });

    const mixedInput = [
      null,
      undefined,
      42,
      'row',
      new CustomPointRow(),
      new Date(),
      revokedRow.proxy,
      throwingRow,
      makeValidPointRow('nan-reviewers', {
        reviewer_count: Number.NaN,
        has_expert: false,
      }),
      makeValidPointRow('inf-reviewers', {
        reviewer_count: Number.POSITIVE_INFINITY,
        has_expert: false,
      }),
      makeValidPointRow('radix-reviewers', {
        reviewer_count: '0x10',
        has_expert: false,
      }),
      makeValidPointRow('sym-reviewers', {
        reviewer_count: Symbol('bad') as unknown as number,
        has_expert: false,
      }),
      makeValidPointRow('obj-reviewers', {
        reviewer_count: throwingValueOf as unknown as number,
        has_expert: false,
      }),
      validRow,
    ] as unknown as StoredProductPointRow[];

    const preferred = preferProductPointsMethod(mixedInput);
    assert.equal(preferred.length, 1);
    assert.equal(preferred[0], validRow);

    const selected = selectProductPoints(
      mixedInput,
      revokedOptions.proxy as never
    );
    assert.ok(selected);
    assert.equal(selected.pros.length, 1);
    assert.equal(selected.pros[0]!.id, 'clean-1');
    assert.equal(selected.pros[0]!.label, 'Great screen quality');
    assert.equal(Object.is(selected.pros[0]!.support, 0), true);
    assert.equal(selected.pros[0]!.updatedAt, '2026-11-05T10:00:00Z');
    assert.equal(selected.reviewCount, 3);

    const throwingOptions: Record<string, unknown> = {};
    defineRaw(throwingOptions, 'categorySlug', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('category boom');
      },
    });
    defineRaw(throwingOptions, 'pointsReviewCount', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('count boom');
      },
    });
    const selectedWithThrowingOpts = selectProductPoints(
      [validRow],
      throwingOptions as never
    );
    assert.ok(selectedWithThrowingOpts);
    assert.equal(selectedWithThrowingOpts.reviewCount, 3);
  });

  it('guards review eligibility and sparse arrays without scanning holes', () => {
    const watch = createHoleWatch();
    const sparseRows = new Array<StoredProductPointRow>(10_000_000);
    sparseRows[9_999_999] = makeValidPointRow('tail-point', {
      reviewer_count: 5,
    });
    const trackedRows = watch.track(sparseRows);

    const preferred = preferProductPointsMethod(trackedRows);
    assert.equal(preferred.length, 1);
    const selected = selectProductPoints(trackedRows, {
      categorySlug: 'smartphones',
      pointsReviewCount: Number.POSITIVE_INFINITY,
    });
    assert.ok(selected);
    assert.equal(selected.pros.length, 1);
    assert.equal(selected.reviewCount, 5);

    const sparseReviewPoints = new Array<PointReviewLineCandidate>(10_000_000);
    sparseReviewPoints[8_888_888] = {
      id: 'pt-1',
      kind: 'pro',
      method: 'writer',
      created_at: '2026-10-01T00:00:00Z',
    };
    const trackedReviewPoints = watch.track(sparseReviewPoints);

    const review: PointEligibleReviewCandidate = {
      id: 'rev-1',
      reviewer_type: 'user',
      helpfulness_weight: 1.5,
      created_at: '2026-10-01T00:00:00Z',
      review_points: trackedReviewPoints,
      review_flags: { include_in_rating: true },
    };
    assert.equal(
      eligiblePointReviewWeight(review, Date.parse('2026-11-01T00:00:00Z')),
      1.5
    );
    assert.equal(isEligiblePointReview(review, Number.NaN), true);

    watch.assertNoHoleScan();

    const revokedLine = Proxy.revocable<PointReviewLineCandidate>({}, {});
    revokedLine.revoke();
    assert.equal(isPointLineBeforeCutoff(revokedLine.proxy), false);

    const revokedReview = Proxy.revocable<PointEligibleReviewCandidate>(
      { id: 'r' },
      {}
    );
    revokedReview.revoke();
    assert.equal(eligiblePointReviewWeight(revokedReview.proxy), 0);
    assert.equal(isEligiblePointReview(revokedReview.proxy), false);

    const throwingReview: Record<string, unknown> = {};
    defineRaw(throwingReview, 'id', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('id boom');
      },
    });
    assert.equal(
      eligiblePointReviewWeight(
        throwingReview as unknown as PointEligibleReviewCandidate
      ),
      0
    );

    const badWeightReview: PointEligibleReviewCandidate = {
      id: 'rev-bad-weight',
      reviewer_type: 'user',
      helpfulness_weight: Symbol('bad') as unknown as number,
      review_flags: { include_in_rating: true },
    };
    assert.equal(eligiblePointReviewWeight(badWeightReview), 0);
  });

  it('survives Object.prototype descriptor pollution cleanly', () => {
    const safeRow = makeValidPointRow('safe-1');
    const pollutedGetter = () => 'polluted';
    const pollutedSetter = () => {
      throw new Error('polluted setter');
    };
    defineRaw(Object.prototype, 'get', {
      configurable: true,
      writable: true,
      value: pollutedGetter,
    });
    defineRaw(Object.prototype, 'set', {
      configurable: true,
      writable: true,
      value: pollutedSetter,
    });
    defineRaw(Object.prototype, 'method', {
      configurable: true,
      get: pollutedGetter,
    });
    defineRaw(Object.prototype, '0', {
      configurable: true,
      value: { include_in_rating: true },
    });
    try {
      const selected = selectProductPoints([safeRow], {
        categorySlug: 'smartphones',
      });
      assert.ok(selected);
      assert.equal(selected.pros.length, 1);
      assert.equal(selected.pros[0]!.id, 'safe-1');

      const sparseFlags = new Array<{ include_in_rating?: boolean }>(3);
      assert.equal(
        eligiblePointReviewWeight({
          id: 'rev-sparse-flags',
          reviewer_type: 'user',
          helpfulness_weight: 2,
          review_flags: sparseFlags,
        }),
        0
      );
    } finally {
      delete (Object.prototype as Record<string, unknown>).get;
      delete (Object.prototype as Record<string, unknown>).set;
      delete (Object.prototype as Record<string, unknown>).method;
      delete (Object.prototype as Record<string, unknown>)['0'];
    }
  });
});

describe('rate-domain guards', () => {
  it('preserves core re-exports and category helpers', () => {
    assert.ok(Array.isArray(ALL_CANONICAL_CATEGORY_SLUGS));
    assert.ok(ALL_CANONICAL_CATEGORY_SLUGS.length > 0);
    assert.equal(isCanonicalCategorySlug('smartphones'), true);
    assert.equal(typeof computeBayesianRatingSummary, 'function');
    assert.equal(typeof rankMasterProductsForLeaderboard, 'function');
  });

  it('isolates null, primitives, non-plain objects, revoked proxies, and throwing getters', () => {
    const revoked = Proxy.revocable<Record<string, unknown>>({}, {});
    revoked.revoke();

    const throwingProduct: Record<string, unknown> = {};
    for (const key of [
      'rating_score',
      'user_rating_weighted',
      'average_rating',
      'total_reviews',
      'expert_rating',
      'screen_size_inch',
      'ram_gb',
      'storage_gb',
      'battery_mah',
      'specifications',
      'key_specs',
    ]) {
      defineRaw(throwingProduct, key, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }

    const badInputs: unknown[] = [
      null,
      undefined,
      0,
      'product',
      [],
      new Date(),
      new Map(),
      new CustomProductRecord(),
      revoked.proxy,
      throwingProduct,
    ];

    for (const bad of badInputs) {
      assert.equal(productRatingScore5(bad as never), null);
      assert.equal(resolveCompareExpertRating5(bad as never), null);
      assert.equal(resolveCompareExpertRating5Shown(bad as never), null);
      assert.equal(resolveCompareExpertRating10(bad as never), null);
      assert.equal(resolveCompareDisplaySizeInch(bad as never), null);
      assert.equal(resolveCompareRamGb(bad as never), null);
      assert.equal(resolveCompareStorageGb(bad as never), null);
      assert.equal(resolveCompareMemoryScore(bad as never), 0);
      assert.equal(resolveCompareBatteryMah(bad as never), null);
    }
  });

  it('sanitizes lone surrogates and guards numeric bounds, NaN, Infinity, and -0', () => {
    assert.equal(
      resolveCompareExpertRating5({ expert_rating: Number.NaN }),
      null
    );
    assert.equal(
      resolveCompareExpertRating5({ expert_rating: Number.POSITIVE_INFINITY }),
      null
    );
    assert.equal(resolveCompareExpertRating5({ expert_rating: -0 }), null);
    assert.equal(resolveCompareExpertRating5({ expert_rating: 101 }), null);
    assert.equal(resolveCompareExpertRating5({ expert_rating: 8.6 }), 4.3);
    assert.equal(resolveCompareExpertRating5Shown({ expert_rating: 8.6 }), 4.3);
    assert.equal(resolveCompareExpertRating10({ expert_rating: 8.6 }), 8.6);
    assert.equal(resolveCompareExpertRating10({ expert_rating: 86 }), 8.6);
    assert.equal(resolveCompareExpertRating10({ expert_rating: 4.3 }), 8.6);

    const keySpecProduct = {
      screen_size_inch: Number.NaN,
      ram_gb: -0,
      storage_gb: Number.POSITIVE_INFINITY,
      battery_mah: -500,
      specifications: null,
      key_specs: {
        screen: 'AMOLED\uD800 6.78\u0007 inch\uDC00',
        ram: 'LPDDR5X\uD800 16GB\u0000',
        storage: 'UFS 4.0\uD800 1 TB\uDC00',
        battery: 'Si/C\uD800 5.500 mAh\u0007',
      },
    };
    assert.equal(resolveCompareDisplaySizeInch(keySpecProduct as never), 6.78);
    assert.equal(resolveCompareRamGb(keySpecProduct as never), 16);
    assert.equal(resolveCompareStorageGb(keySpecProduct as never), 1024);
    assert.equal(resolveCompareMemoryScore(keySpecProduct as never), 17024);
    assert.equal(resolveCompareBatteryMah(keySpecProduct as never), 5500);

    const revokedNested = Proxy.revocable<Record<string, unknown>>({}, {});
    revokedNested.revoke();
    const withRevokedNested = {
      screen_size_inch: 6.1,
      ram_gb: 8,
      storage_gb: 128,
      battery_mah: 4200,
      specifications: revokedNested.proxy,
      key_specs: revokedNested.proxy,
    };
    assert.equal(
      resolveCompareDisplaySizeInch(withRevokedNested as never),
      6.1
    );
    assert.equal(resolveCompareRamGb(withRevokedNested as never), 8);
    assert.equal(resolveCompareStorageGb(withRevokedNested as never), 128);
    assert.equal(resolveCompareBatteryMah(withRevokedNested as never), 4200);
  });

  it('ignores prototype-polluted product fields', () => {
    defineRaw(Object.prototype, 'expert_rating', {
      configurable: true,
      value: 9.2,
    });
    defineRaw(Object.prototype, 'ram_gb', {
      configurable: true,
      value: 32,
    });
    defineRaw(Object.prototype, 'storage_gb', {
      configurable: true,
      value: 512,
    });
    defineRaw(Object.prototype, 'battery_mah', {
      configurable: true,
      value: 6000,
    });
    defineRaw(Object.prototype, 'screen_size_inch', {
      configurable: true,
      value: 6.9,
    });
    try {
      const empty = {};
      assert.equal(resolveCompareExpertRating5(empty as never), null);
      assert.equal(resolveCompareExpertRating10(empty as never), null);
      assert.equal(resolveCompareDisplaySizeInch(empty as never), null);
      assert.equal(resolveCompareRamGb(empty as never), null);
      assert.equal(resolveCompareStorageGb(empty as never), null);
      assert.equal(resolveCompareMemoryScore(empty as never), 0);
      assert.equal(resolveCompareBatteryMah(empty as never), null);
    } finally {
      delete (Object.prototype as Record<string, unknown>).expert_rating;
      delete (Object.prototype as Record<string, unknown>).ram_gb;
      delete (Object.prototype as Record<string, unknown>).storage_gb;
      delete (Object.prototype as Record<string, unknown>).battery_mah;
      delete (Object.prototype as Record<string, unknown>).screen_size_inch;
    }
  });
});
