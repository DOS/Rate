import assert from 'node:assert/strict';
import {
  LLM_REVIEW_SUMMARY_PREFIX,
  REVIEW_DEPTH_LENGTH,
  hasReviewScoreClaim,
  isScopedLlmReviewSummary,
  reviewDepth,
  reviewDepthText,
  reviewPaddingLength,
  scopeLlmReviewSummary,
  type ReviewDepthInput,
} from '../rules/index.js';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function testFrozenConstants(): void {
  assert.equal(Object.isFrozen(REVIEW_DEPTH_LENGTH), true);
  assert.equal(REVIEW_DEPTH_LENGTH.specificShort, 30);
  assert.equal(REVIEW_DEPTH_LENGTH.detailed, 90);
  assert.equal(REVIEW_DEPTH_LENGTH.expert, 240);
}

function testValidReviewDepthAndSummary(): void {
  const v2: ReviewDepthInput = {
    verdict: 'Máy mượt, đáng tiền trong tầm giá.',
    points: [
      { body: 'Pin dùng cả ngày' },
      { body: 'Sạc hơi chậm', method: 'writer' },
      { body: 'Camera AI extracted line', method: 'ai' },
    ],
  };
  assert.equal(
    reviewDepthText(v2),
    'Máy mượt, đáng tiền trong tầm giá.\nPin dùng cả ngày\nSạc hơi chậm'
  );
  assert.equal(reviewDepth(v2), 'specific_short');
  assert.equal(reviewDepth({ comment: 'Pin 5000mAh' }), 'expert_depth');
  assert.equal(
    reviewDepth({ comment: 'Máy ổn', flagCategory: 'low_value_coin_spam' }),
    'filler'
  );
  assert.equal(
    reviewDepth({ comment: 'ok', reviewerType: 'expert' }),
    'expert_depth'
  );
  assert.equal(reviewPaddingLength('pin ok pin ok pin ok'), 14);
  assert.equal(reviewPaddingLength('Pin dùng được cả ngày, màn đẹp.'), 0);

  const plain = 'Pin trâu, camera đêm tốt, máy mát khi sử dụng hàng ngày.';
  const scoped = scopeLlmReviewSummary(`  ${plain}  `);
  assert.equal(scoped, `${LLM_REVIEW_SUMMARY_PREFIX}${plain}`);
  assert.equal(isScopedLlmReviewSummary(scoped), true);
  assert.equal(scopeLlmReviewSummary(scoped), scoped);
  assert.equal(hasReviewScoreClaim('Đạt 4.8/5.'), true);
  assert.equal(hasReviewScoreClaim('Pin 5000mAh, sạc 65W.'), false);
  assert.equal(scopeLlmReviewSummary('Đạt 4.8/5.'), null);
}

function testObjectPrototypePollution(): void {
  const objProto = Object.prototype as Record<string, unknown>;
  const pollutedEntries: [string, unknown][] = [
    ['comment', 'Pin 5000mAh rất trâu và màn hình sáng rõ ngoài trời'],
    ['verdict', 'Máy mượt, đáng tiền trong tầm giá.'],
    ['points', [{ body: 'Pin dùng cả ngày' }]],
    ['reviewerType', 'expert'],
    ['flagCategory', 'low_value_coin_spam'],
    ['body', 'Pin dùng được 9 tiếng liên tục'],
    ['method', 'ai'],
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
    assert.equal(reviewDepthText({}), '');
    assert.equal(reviewDepth({}), 'stars_only');

    // Valid comment without own flagCategory/reviewerType must not inherit them.
    assert.equal(
      reviewDepth({ comment: 'Pin dùng được cả ngày, màn đẹp.' }),
      'specific_short'
    );

    // Valid point without own `method` must not inherit `method: 'ai'`.
    assert.equal(
      reviewDepthText({ points: [{ body: 'Pin dùng cả ngày' }] }),
      'Pin dùng cả ngày'
    );

    // Empty point object must not inherit `body` from Object.prototype.
    assert.equal(reviewDepthText({ points: [{}] }), '');
    assert.equal(reviewDepth({ points: [{}] }), 'stars_only');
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
    assert.equal(
      reviewDepthText({
        comment: 'Pin trâu',
        verdict: 'Máy mượt, đáng tiền trong tầm giá.',
        points: [{ body: 'Sạc nhanh' }],
      }),
      'Pin trâu\nMáy mượt, đáng tiền trong tầm giá.\nSạc nhanh'
    );
    assert.equal(
      reviewDepth({
        verdict: 'Máy mượt, đáng tiền trong tầm giá.',
        points: [{ body: 'Pin dùng cả ngày' }],
      }),
      'specific_short'
    );
  } finally {
    delete objProto.get;
    delete objProto.set;
  }
}

function testSparseArraysAndArrayPrototypePollution(): void {
  // Sparse array with holes skips holes and preserves dense own elements.
  const sparse: unknown[] = [];
  sparse[0] = 'Pin dùng cả ngày';
  sparse[5] = { body: 'Màn hình sáng rõ ngoài trời' };
  assert.equal(
    reviewDepthText({ points: sparse }),
    'Pin dùng cả ngày\nMàn hình sáng rõ ngoài trời'
  );
  assert.equal(reviewDepth({ points: sparse }), 'specific_short');

  // Huge sparse array must not hang or blow up memory.
  const hugeSparse = new Array<unknown>(1_000_000_000);
  assert.equal(reviewDepthText({ points: hugeSparse }), '');
  assert.equal(reviewDepth({ points: hugeSparse }), 'stars_only');

  // Non-index properties attached to the points array must be ignored.
  const withExtraProp = [] as unknown[] & { extra?: unknown };
  withExtraProp.extra = { body: 'Pin 5000mAh' };
  assert.equal(reviewDepthText({ points: withExtraProp }), '');
  assert.equal(reviewDepth({ points: withExtraProp }), 'stars_only');

  // Polluting Array.prototype with a value, throwing getter, or throwing setter must be ignored.
  const arrProto = Array.prototype as unknown as Record<string, unknown>;
  Object.defineProperty(arrProto, '0', {
    value: 'Pin 5000mAh',
    configurable: true,
    writable: true,
    enumerable: false,
  });
  Object.defineProperty(arrProto, '1', {
    get() {
      throw new Error('Array.prototype getter should not be invoked');
    },
    set() {
      throw new Error('Array.prototype setter should not be invoked');
    },
    configurable: true,
    enumerable: false,
  });

  try {
    const holes = new Array<unknown>(3);
    holes[2] = 'Sạc hơi chậm';
    assert.equal(reviewDepthText({ points: holes }), 'Sạc hơi chậm');
    assert.equal(reviewDepth({ points: holes }), 'low_effort');
  } finally {
    delete arrProto['0'];
    delete arrProto['1'];
  }
}

function testThrowingGettersAndHostileValues(): void {
  const hostileInput: Record<string, unknown> = {};
  for (const field of [
    'comment',
    'verdict',
    'points',
    'reviewerType',
    'flagCategory',
  ]) {
    Object.defineProperty(hostileInput, field, {
      enumerable: true,
      get() {
        throw new Error(`boom:${field}`);
      },
    });
  }
  assert.equal(reviewDepthText(hostileInput as ReviewDepthInput), '');
  assert.equal(reviewDepth(hostileInput as ReviewDepthInput), 'stars_only');

  // Throwing getter on one slot of points array skips that slot and keeps valid slots.
  const hostilePoints: unknown[] = [
    'Pin dùng cả ngày',
    'placeholder',
    'Màn hình sáng rõ ngoài trời',
  ];
  Object.defineProperty(hostilePoints, '1', {
    enumerable: true,
    get() {
      throw new Error('boom:slot1');
    },
  });
  assert.equal(
    reviewDepthText({ points: hostilePoints }),
    'Pin dùng cả ngày\nMàn hình sáng rõ ngoài trời'
  );
  assert.equal(reviewDepth({ points: hostilePoints }), 'specific_short');

  // Throwing getters on individual point properties skip that point cleanly.
  const throwingBody: Record<string, unknown> = {};
  Object.defineProperty(throwingBody, 'body', {
    enumerable: true,
    get() {
      throw new Error('boom:body');
    },
  });
  const throwingMethod: Record<string, unknown> = { body: 'Pin dùng cả ngày' };
  Object.defineProperty(throwingMethod, 'method', {
    enumerable: true,
    get() {
      throw new Error('boom:method');
    },
  });
  assert.equal(
    reviewDepthText({ points: [throwingBody, throwingMethod] }),
    'Pin dùng cả ngày'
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
    reviewDepth({
      comment: throwingStringable,
      verdict: nullProtoObj,
      points: [throwingStringable, nullProtoObj, { body: throwingStringable }],
      reviewerType: throwingStringable,
      flagCategory: nullProtoObj,
    }),
    'stars_only'
  );
  assert.equal(reviewPaddingLength(throwingStringable as never), 0);
  assert.equal(reviewPaddingLength(nullProtoObj as never), 0);
  assert.equal(hasReviewScoreClaim(throwingStringable as never), false);
  assert.equal(hasReviewScoreClaim(nullProtoObj as never), false);
  assert.equal(isScopedLlmReviewSummary(throwingStringable), false);
  assert.equal(isScopedLlmReviewSummary(nullProtoObj), false);
  assert.equal(scopeLlmReviewSummary(throwingStringable), null);
  assert.equal(scopeLlmReviewSummary(nullProtoObj), null);
}

function testNonPlainInputsNonFiniteNumbersAndRevokedProxies(): void {
  const inheritedInput = Object.create({
    comment: 'Pin 5000mAh',
    reviewerType: 'expert',
    flagCategory: 'low_value_coin_spam',
  });
  const revokedObj = Proxy.revocable({}, {});
  revokedObj.revoke();
  const revokedArr = Proxy.revocable([], {});
  revokedArr.revoke();

  const nonPlainAndNonFinite: unknown[] = [
    null,
    undefined,
    0,
    -0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    'Pin 5000mAh',
    true,
    false,
    Symbol('x'),
    [],
    new Date(),
    new Map(),
    new Set(),
    inheritedInput,
    revokedObj.proxy,
    revokedArr.proxy,
  ];

  for (const bad of nonPlainAndNonFinite) {
    assert.equal(reviewDepthText(bad as ReviewDepthInput), '');
    assert.equal(reviewDepth(bad as ReviewDepthInput), 'stars_only');
    if (typeof bad !== 'string') {
      assert.equal(reviewPaddingLength(bad as never), 0);
      assert.equal(hasReviewScoreClaim(bad as never), false);
      assert.equal(isScopedLlmReviewSummary(bad), false);
      assert.equal(scopeLlmReviewSummary(bad), null);
    }
  }

  // Non-plain point objects and revoked Proxies in points are ignored cleanly.
  const inheritedPoint = Object.create({ body: 'Pin 5000mAh' });
  assert.equal(
    reviewDepthText({
      points: [
        inheritedPoint,
        new Date(),
        new Map(),
        new Set(),
        [],
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        revokedObj.proxy,
        revokedArr.proxy,
        { body: 'Pin dùng cả ngày' },
      ],
    }),
    'Pin dùng cả ngày'
  );
  assert.equal(
    reviewDepthText({ points: revokedArr.proxy as unknown as unknown[] }),
    ''
  );
  assert.equal(
    reviewDepth({
      comment: Number.NaN,
      verdict: Number.POSITIVE_INFINITY,
      points: revokedObj.proxy as unknown as unknown[],
      reviewerType: Number.NEGATIVE_INFINITY,
      flagCategory: Number.NaN,
    }),
    'stars_only'
  );

  // Null-prototype plain records are valid inputs and behave identically.
  const nullProtoPoint = Object.assign(
    Object.create(null) as { body: string },
    { body: 'Pin dùng cả ngày' }
  );
  const nullProtoInput = Object.assign(
    Object.create(null) as ReviewDepthInput,
    {
      verdict: 'Máy mượt, đáng tiền trong tầm giá.',
      points: [nullProtoPoint],
    }
  );
  assert.equal(
    reviewDepthText(nullProtoInput),
    'Máy mượt, đáng tiền trong tầm giá.\nPin dùng cả ngày'
  );
  assert.equal(reviewDepth(nullProtoInput), 'specific_short');
}

function testLoneSurrogates(): void {
  // reviewDepthText and reviewDepth strip lone surrogates while keeping valid astral pairs.
  const depthText = reviewDepthText({
    comment: 'Pin \uD800dùng được cả ngày 😀',
    verdict: 'Màn \uDC00hình đẹp',
    points: ['\uD83D', { body: 'Sạc nhanh\uDC00' }],
  });
  assert.equal(LONE_SURROGATE_RE.test(depthText), false);
  assert.equal(depthText, 'Pin dùng được cả ngày 😀\nMàn hình đẹp\nSạc nhanh');
  assert.equal(
    reviewDepth({ comment: '\uD800\uD800\uDC00'.slice(0, 2) }),
    'stars_only'
  );
  assert.equal(reviewDepth({ comment: '\uDC00\uD800' }), 'stars_only');
  assert.equal(
    reviewDepth({
      comment: 'Pin \uD800dùng được cả ngày, màn hình sáng đẹp 😀',
    }),
    'specific_short'
  );

  // reviewPaddingLength handles lone surrogates cleanly.
  assert.equal(reviewPaddingLength('\uD800'), 0);
  assert.equal(reviewPaddingLength('\uDC00\uD800'), 0);
  assert.equal(
    reviewPaddingLength('pin \uD800ok pin \uD800ok pin \uD800ok'),
    14
  );

  // hasReviewScoreClaim must not be bypassed by lone surrogates split inside a claim.
  assert.equal(hasReviewScoreClaim('Đạt 4\uD800.8/5.'), true);
  assert.equal(hasReviewScoreClaim('4.8\uDC00 sao'), true);
  assert.equal(hasReviewScoreClaim('điểm\uD800 4,8'), true);
  assert.equal(hasReviewScoreClaim('\uD800'), false);
  assert.equal(hasReviewScoreClaim('\uDC00\uD800'), false);

  // isScopedLlmReviewSummary ignores leading lone surrogates.
  assert.equal(
    isScopedLlmReviewSummary(`\uD800${LLM_REVIEW_SUMMARY_PREFIX}Pin tốt.`),
    true
  );
  assert.equal(
    isScopedLlmReviewSummary(`\uDC00  ${LLM_REVIEW_SUMMARY_PREFIX}Pin tốt.`),
    true
  );

  // scopeLlmReviewSummary strips lone surrogates and drops lone-surrogate-only text.
  assert.equal(scopeLlmReviewSummary('\uD800'), null);
  assert.equal(scopeLlmReviewSummary('\uDC00\uD800'), null);
  assert.equal(scopeLlmReviewSummary('4.8\uD800 sao'), null);
  const cleanedSummary = scopeLlmReviewSummary(
    'Pin \uD800trâu, màn \uDC00đẹp 😀'
  );
  assert.equal(
    cleanedSummary,
    `${LLM_REVIEW_SUMMARY_PREFIX}Pin trâu, màn đẹp 😀`
  );
  assert.equal(LONE_SURROGATE_RE.test(cleanedSummary ?? ''), false);
}

testFrozenConstants();
testValidReviewDepthAndSummary();
testObjectPrototypePollution();
testSparseArraysAndArrayPrototypePollution();
testThrowingGettersAndHostileValues();
testNonPlainInputsNonFiniteNumbersAndRevokedProxies();
testLoneSurrogates();
console.warn('shared-data review-depth and review-summary tests passed');
