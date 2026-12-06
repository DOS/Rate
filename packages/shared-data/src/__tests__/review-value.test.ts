import assert from 'node:assert/strict';
import {
  REVIEW_COMPLETENESS_POINTS,
  REVIEW_SPECIFICITY_POINTS,
  REVIEW_VALUE_MAX,
  completenessWeightFactor,
  getRatingCriteria,
  reviewRatingWeight,
  reviewValue,
  wilsonLowerBound,
  type ReviewValueInput,
  type ReviewValuePoint,
} from '../rules/index.js';

const allRatedFor = (
  slug: string,
  version?: number | null
): Record<string, number> =>
  Object.fromEntries(
    getRatingCriteria(slug, version).map((criterion) => [criterion.key, 4])
  );

const GENERAL_POINTS: readonly ReviewValuePoint[] = [
  { kind: 'pro', criterionKey: null, body: 'Pin dùng cả ngày' },
  { kind: 'con', criterionKey: null, body: 'Sạc hơi chậm' },
];

const CRITERION_POINTS: readonly ReviewValuePoint[] = [
  { kind: 'pro', criterionKey: 'camera', body: 'Chụp đêm rõ nét' },
  { kind: 'con', criterionKey: 'display', body: 'Màn hơi tối ngoài nắng' },
];

const BASE_INPUT: ReviewValueInput = {
  categorySlug: 'smartphones',
  gated: false,
  depth: 'detailed',
  criteriaRatings: allRatedFor('smartphones'),
  verdict: 'Máy mượt, pin dùng hết ngày, đáng tiền trong tầm giá.',
  points: GENERAL_POINTS,
  hasRealPhoto: false,
  verifiedPurchase: false,
  helpfulVotes: 0,
  unhelpfulVotes: 0,
  authorTrust: null,
};

function testFrozenConstants(): void {
  assert.equal(Object.isFrozen(REVIEW_VALUE_MAX), true);
  assert.equal(Object.isFrozen(REVIEW_COMPLETENESS_POINTS), true);
  assert.equal(Object.isFrozen(REVIEW_SPECIFICITY_POINTS), true);
}

function testObjectPrototypePollution(): void {
  const objProto = Object.prototype as Record<string, unknown>;
  const phoneRatings = allRatedFor('smartphones');
  const pollutedEntries: [string, unknown][] = [
    ['gated', true],
    ['verifiedPurchase', true],
    ['hasRealPhoto', true],
    ['depth', 'expert_depth'],
    ['categorySlug', 'smartphones'],
    ['criteriaVersion', 2],
    ['criteriaRatings', phoneRatings],
    ['verdict', BASE_INPUT.verdict],
    ['points', [...GENERAL_POINTS, ...CRITERION_POINTS]],
    ['helpfulVotes', 500],
    ['unhelpfulVotes', 0],
    ['authorTrust', 1],
    ['kind', 'pro'],
    ['body', 'Pin dùng cả ngày dài'],
    ['criterionKey', 'camera'],
    ['method', 'ai'],
    ['polluted_depth', 20],
    ...Object.entries(phoneRatings),
  ];

  for (const [key, val] of pollutedEntries) {
    Object.defineProperty(objProto, key, {
      value: val,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }

  try {
    // Empty plain input must not inherit any polluted fields.
    const empty = reviewValue({} as unknown as ReviewValueInput);
    assert.equal(empty.gated, false);
    assert.equal(empty.score, 5);
    assert.equal(empty.completeness, 0);
    assert.equal(empty.specificity, 0);
    assert.equal(empty.verified, 0);
    assert.equal(empty.helpful, 0);
    assert.equal(empty.trust, 5);
    assert.equal(empty.tier, 'basic');

    // Polluted depth key must not match REVIEW_SPECIFICITY_POINTS.
    const bogusDepth = reviewValue({
      ...BASE_INPUT,
      depth: 'polluted_depth' as never,
    });
    assert.equal(bogusDepth.specificity, 0);
    assert.equal(bogusDepth.completeness, 0);
    assert.equal(bogusDepth.gaps[0], 'detail');

    // Empty criteriaRatings must not inherit criterion scores from Object.prototype.
    const noRatings = reviewValue({
      ...BASE_INPUT,
      criteriaRatings: {},
    });
    assert.equal(noRatings.completeness, 15);
    assert.ok(noRatings.gaps.includes('criteria'));

    // Valid writer points without own `method` must not inherit `method: 'ai'`,
    // and general points without own `criterionKey` must not inherit `'camera'`.
    const withoutOptionalProps = reviewValue({
      ...BASE_INPUT,
      points: [
        { kind: 'pro', body: 'Pin dùng cả ngày' } as ReviewValuePoint,
        { kind: 'con', body: 'Sạc hơi chậm' } as ReviewValuePoint,
      ],
    });
    assert.equal(withoutOptionalProps.completeness, 25);

    // Empty point objects must not inherit `kind` or `body` from Object.prototype.
    const emptyPoints = reviewValue({
      ...BASE_INPUT,
      points: [{} as ReviewValuePoint, {} as ReviewValuePoint],
    });
    assert.equal(emptyPoints.completeness, 15);
    assert.ok(emptyPoints.gaps.includes('pros_cons'));
  } finally {
    for (const [key] of pollutedEntries) {
      delete objProto[key];
    }
  }

  // Polluting Object.prototype with `get`/`set` must not break appendItem's
  // Object.defineProperty descriptor allocation.
  const defineNullDesc = (value: unknown): PropertyDescriptor => {
    const desc = Object.create(null) as PropertyDescriptor;
    desc.value = value;
    desc.configurable = true;
    desc.writable = true;
    desc.enumerable = false;
    return desc;
  };
  try {
    Object.defineProperty(
      objProto,
      'get',
      defineNullDesc(() => 'polluted')
    );
    Object.defineProperty(
      objProto,
      'set',
      defineNullDesc(() => undefined)
    );
    const withAccessorProto = reviewValue({
      ...BASE_INPUT,
      points: [...GENERAL_POINTS, ...CRITERION_POINTS],
    });
    assert.equal(withAccessorProto.completeness, 30);
    assert.deepEqual(withAccessorProto.gaps, ['photo', 'verified']);
  } finally {
    delete objProto.get;
    delete objProto.set;
  }
}

function testSparseArraysAndArrayPrototypePollution(): void {
  // Sparse array with holes should skip holes and score dense own elements.
  const sparse: ReviewValuePoint[] = [];
  sparse[0] = GENERAL_POINTS[0]!;
  sparse[4] = GENERAL_POINTS[1]!;
  assert.equal(reviewValue({ ...BASE_INPUT, points: sparse }).completeness, 25);

  // Huge sparse array must not hang or blow up memory.
  const hugeSparse = new Array<ReviewValuePoint>(1_000_000_000);
  assert.equal(
    reviewValue({ ...BASE_INPUT, points: hugeSparse }).completeness,
    15
  );

  // Non-index properties attached to the points array must be ignored.
  const withExtraProp = [] as unknown as ReviewValuePoint[] & {
    extra?: ReviewValuePoint;
  };
  withExtraProp.extra = GENERAL_POINTS[0]!;
  assert.equal(
    reviewValue({ ...BASE_INPUT, points: withExtraProp }).completeness,
    15
  );

  // Polluting Array.prototype with a valid point and a throwing getter must be ignored.
  const arrProto = Array.prototype as unknown as Record<string, unknown>;
  Object.defineProperty(arrProto, '0', {
    value: GENERAL_POINTS[0]!,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  Object.defineProperty(arrProto, '1', {
    get() {
      throw new Error('Array.prototype getter should not be invoked');
    },
    configurable: true,
    enumerable: false,
  });

  try {
    const holes = new Array<ReviewValuePoint>(3);
    holes[2] = GENERAL_POINTS[1]!;
    const result = reviewValue({ ...BASE_INPUT, points: holes });
    // Only con at index 2 is present; pro on Array.prototype[0] is ignored.
    assert.equal(result.completeness, 15);
    assert.ok(result.gaps.includes('pros_cons'));
  } finally {
    delete arrProto['0'];
    delete arrProto['1'];
  }
}

function testThrowingGetters(): void {
  // Throwing getters on top-level input fields must not throw.
  const hostileInput: Record<string, unknown> = {};
  for (const field of [
    'gated',
    'depth',
    'categorySlug',
    'criteriaVersion',
    'criteriaRatings',
    'verdict',
    'points',
    'hasRealPhoto',
    'verifiedPurchase',
    'helpfulVotes',
    'unhelpfulVotes',
    'authorTrust',
  ]) {
    Object.defineProperty(hostileInput, field, {
      enumerable: true,
      get() {
        throw new Error(`boom:${field}`);
      },
    });
  }
  const fromHostile = reviewValue(hostileInput as unknown as ReviewValueInput);
  assert.equal(fromHostile.gated, false);
  assert.equal(fromHostile.score, 5);
  assert.equal(fromHostile.tier, 'basic');

  // Throwing getter on one key inside criteriaRatings loses criteria credit without throwing.
  const hostileRatings: Record<string, unknown> = {
    ...allRatedFor('smartphones'),
  };
  Object.defineProperty(hostileRatings, 'battery', {
    enumerable: true,
    get() {
      throw new Error('boom:battery');
    },
  });
  assert.equal(
    reviewValue({ ...BASE_INPUT, criteriaRatings: hostileRatings })
      .completeness,
    15
  );

  // Throwing getter on one slot of points array skips that slot and keeps valid slots.
  const hostilePoints: ReviewValuePoint[] = [
    GENERAL_POINTS[0]!,
    GENERAL_POINTS[1]!,
    GENERAL_POINTS[1]!,
  ];
  Object.defineProperty(hostilePoints, '1', {
    enumerable: true,
    get() {
      throw new Error('boom:slot1');
    },
  });
  assert.equal(
    reviewValue({ ...BASE_INPUT, points: hostilePoints }).completeness,
    25
  );

  // Throwing getters on individual point properties skip that point cleanly.
  const throwingPoint: Record<string, unknown> = { kind: 'pro' };
  Object.defineProperty(throwingPoint, 'body', {
    enumerable: true,
    get() {
      throw new Error('boom:body');
    },
  });
  assert.equal(
    reviewValue({
      ...BASE_INPUT,
      points: [
        throwingPoint as unknown as ReviewValuePoint,
        GENERAL_POINTS[1]!,
      ],
    }).completeness,
    15
  );

  // Throwing toString/valueOf and null-prototype objects as string fields must not throw.
  const throwingStringable = {
    toString() {
      throw new Error('boom:toString');
    },
    valueOf() {
      throw new Error('boom:valueOf');
    },
  };
  const nullProtoObj = Object.create(null) as unknown;
  assert.equal(
    reviewValue({
      ...BASE_INPUT,
      depth: throwingStringable as never,
      verdict: throwingStringable as never,
      points: [
        {
          kind: 'pro',
          criterionKey: null,
          body: throwingStringable as never,
        },
        {
          kind: 'con',
          criterionKey: null,
          body: nullProtoObj as never,
        },
      ],
    }).score,
    5
  );
  assert.equal(
    reviewValue({
      ...BASE_INPUT,
      verdict: nullProtoObj as never,
    }).completeness,
    20
  );
}

function testNonPlainInputsAndUnsafeKeys(): void {
  // Non-plain top-level inputs read as empty reviews.
  const inheritedInput = Object.create({
    gated: true,
    verifiedPurchase: true,
    depth: 'expert_depth',
    hasRealPhoto: true,
  });
  for (const bad of [
    null,
    undefined,
    0,
    'smartphones',
    true,
    Symbol('x'),
    [],
    new Date(),
    new Map(),
    new Set(),
    inheritedInput,
  ]) {
    const res = reviewValue(bad as unknown as ReviewValueInput);
    assert.equal(res.gated, false);
    assert.equal(res.score, 5);
    assert.equal(res.tier, 'basic');
  }

  // Null-prototype plain records are valid inputs and score identically.
  const nullProtoRatings = Object.assign(
    Object.create(null) as Record<string, number>,
    allRatedFor('smartphones')
  );
  const nullProtoPoint = (point: ReviewValuePoint): ReviewValuePoint =>
    Object.assign(Object.create(null) as ReviewValuePoint, point);
  const nullProtoInput = Object.assign(
    Object.create(null) as ReviewValueInput,
    {
      ...BASE_INPUT,
      criteriaRatings: nullProtoRatings,
      points: GENERAL_POINTS.map(nullProtoPoint),
    }
  );
  assert.equal(reviewValue(nullProtoInput).completeness, 25);

  // Non-plain criteriaRatings (custom prototype, Date, Map) are rejected.
  const inheritedRatings = Object.create(allRatedFor('smartphones'));
  assert.equal(
    reviewValue({ ...BASE_INPUT, criteriaRatings: inheritedRatings })
      .completeness,
    15
  );
  assert.equal(
    reviewValue({ ...BASE_INPUT, criteriaRatings: new Date() }).completeness,
    15
  );
  assert.equal(
    reviewValue({
      ...BASE_INPUT,
      criteriaRatings: new Map(Object.entries(allRatedFor('smartphones'))),
    }).completeness,
    15
  );

  // Non-plain point objects (custom prototype) are rejected.
  const inheritedPoint = Object.create(GENERAL_POINTS[0]!);
  assert.equal(
    reviewValue({
      ...BASE_INPUT,
      points: [inheritedPoint, GENERAL_POINTS[1]!],
    }).completeness,
    15
  );

  // Unsafe keys in categorySlug, depth, and point.criterionKey are rejected cleanly.
  for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(
      reviewValue({ ...BASE_INPUT, categorySlug: unsafeKey }).completeness,
      15
    );
    assert.equal(
      reviewValue({ ...BASE_INPUT, depth: unsafeKey as never }).specificity,
      0
    );
    assert.equal(
      reviewValue({
        ...BASE_INPUT,
        points: [
          ...GENERAL_POINTS,
          { kind: 'pro', criterionKey: unsafeKey, body: 'Chụp đêm rõ nét' },
          {
            kind: 'con',
            criterionKey: 'display',
            body: 'Màn hơi tối ngoài nắng',
          },
        ],
      }).completeness,
      25
    );
  }
  // Revoked Proxy objects and arrays must never throw via Array.isArray or traps.
  const revokedObj = Proxy.revocable({}, {});
  revokedObj.revoke();
  const revokedArr = Proxy.revocable([], {});
  revokedArr.revoke();

  const fromRevokedObj = reviewValue(revokedObj.proxy as ReviewValueInput);
  assert.equal(fromRevokedObj.score, 5);
  assert.equal(fromRevokedObj.tier, 'basic');
  const fromRevokedArr = reviewValue(
    revokedArr.proxy as unknown as ReviewValueInput
  );
  assert.equal(fromRevokedArr.score, 5);
  assert.equal(fromRevokedArr.tier, 'basic');
  assert.equal(
    reviewValue({
      ...BASE_INPUT,
      criteriaRatings: revokedObj.proxy,
      points: revokedArr.proxy as unknown as ReviewValuePoint[],
    }).completeness,
    5
  );
  assert.equal(
    reviewValue({
      ...BASE_INPUT,
      points: [
        revokedObj.proxy as unknown as ReviewValuePoint,
        revokedArr.proxy as unknown as ReviewValuePoint,
        ...GENERAL_POINTS,
      ],
    }).completeness,
    25
  );
}

function testCriteriaVersionAndNumericEdgeCases(): void {
  // Invalid criteriaVersion values fall back to newest criteria list,
  // while valid integer criteriaVersion preserves DOS/Rate#2111 semantics.
  const tvV2Ratings = allRatedFor('tvs', 2);
  const tvV2Base: ReviewValueInput = {
    ...BASE_INPUT,
    categorySlug: 'tvs',
    criteriaRatings: tvV2Ratings,
    hasRealPhoto: true,
    points: [
      ...GENERAL_POINTS,
      {
        kind: 'pro',
        criterionKey: 'display',
        body: 'Hình ảnh sắc nét rõ ràng',
      },
      {
        kind: 'con',
        criterionKey: 'software',
        body: 'Hệ điều hành phản hồi hơi chậm',
      },
    ],
  };
  assert.equal(
    reviewValue({ ...tvV2Base, criteriaVersion: 2 }).completeness,
    35
  );
  for (const badVersion of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -2,
    2.5,
    '2' as unknown as number,
  ]) {
    assert.equal(
      reviewValue({ ...tvV2Base, criteriaVersion: badVersion }).completeness,
      25
    );
  }

  // Wilson lower bound numeric edge cases (including tiny subnormal n -> 0, never NaN).
  assert.equal(wilsonLowerBound(1e-308, 0), 0);
  assert.equal(wilsonLowerBound(Number.POSITIVE_INFINITY, 0), 0);
  assert.equal(wilsonLowerBound(Number.NEGATIVE_INFINITY, 5), 0);
  assert.equal(wilsonLowerBound(Number.NaN, Number.NaN), 0);
  assert.equal(wilsonLowerBound(-0, -0), 0);
  assert.equal(wilsonLowerBound('10' as never, '0' as never), 0);

  // completenessWeightFactor edge cases.
  assert.equal(completenessWeightFactor(Number.NaN), 1);
  assert.equal(completenessWeightFactor(Number.POSITIVE_INFINITY), 1);
  assert.equal(completenessWeightFactor(Number.NEGATIVE_INFINITY), 1);
  assert.equal(completenessWeightFactor(-0), 1);
  assert.equal(completenessWeightFactor({}), 1);
  assert.equal(completenessWeightFactor(Symbol('x')), 1);

  // reviewRatingWeight edge cases (preserving Infinity -> 3 while rejecting non-numbers).
  assert.equal(reviewRatingWeight(Number.POSITIVE_INFINITY, 0), 3);
  assert.equal(reviewRatingWeight(Number.NEGATIVE_INFINITY, 35), 0);
  assert.equal(reviewRatingWeight(Number.NaN, 35), 0);
  assert.equal(reviewRatingWeight('2' as never, 35), 0);
  assert.equal(reviewRatingWeight(true as never, 35), 0);
  assert.equal(
    reviewRatingWeight(
      {
        valueOf() {
          throw new Error('boom:valueOf');
        },
      } as never,
      35
    ),
    0
  );
}

testFrozenConstants();
testObjectPrototypePollution();
testSparseArraysAndArrayPrototypePollution();
testThrowingGetters();
testNonPlainInputsAndUnsafeKeys();
testCriteriaVersionAndNumericEdgeCases();
console.warn('shared-data review-value tests passed');
