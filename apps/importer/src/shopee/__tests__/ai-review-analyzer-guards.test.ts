/**
 * Hardening tests for DOS/Rate#3240:
 * - Plain-record checks, safe own-property reads, null-prototype descriptors,
 *   and unsafe-key stripping across review normalization, LLM JSON parsing,
 *   prompt builders, and fraud/seeding scoring.
 * - Isolation of null/primitives/non-plain objects, throwing getters,
 *   revoked Proxies, and Object.prototype / Array.prototype pollution.
 * - Deterministic Proxy hole-watch assertions verifying dense own-index
 *   array iteration with zero hole probing (zero wall-clock thresholds).
 * - Bounded string lengths, lone UTF-16 surrogate healing, surrogate-pair
 *   preservation when slicing, and NaN / Infinity / -0 numeric guards.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  AiReviewAnalyzer,
  accountAgeBucket,
  assessReview6Axes,
  compute6AxisWeightBreakdown,
  computeBayesianProductRating,
  computeReviewWeight,
  computeTextShingleSimilarity,
  computeVoterWeight,
  computeWilsonLowerBound,
  extractAiChatCompletionContent,
  hasStarSentimentContradiction,
  isRatingOnlyComment,
  isShippingOnlyComment,
  merchantRiskBreakdown,
  reviewAuthorIdentity,
  reviewerHistoryScore,
  type MerchantRiskEvaluation,
  type MerchantRiskInput,
  type ReviewInputItem,
} from '../ai-review-analyzer.js';
import {
  batchCostUsd,
  checkReviewPoints,
  evidenceForm,
  reserveUsd,
  reviewAiInstructions,
  reviewAiOutputSchema,
  reviewAiUserMessage,
  substantiveText,
  type ReviewAiModel,
} from '../review-ai-prompt.js';
import type { RateSupabaseClient } from '../types.js';

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

function withThrowingGetter<T extends object>(target: T, key: PropertyKey): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`getter ${String(key)} exploded`);
    },
  });
  return target;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function createHoleWatchedSparseArray<T>(
  length: number,
  entries: ReadonlyArray<readonly [number, T]>
): { proxy: T[]; holeProbes: string[] } {
  const arr = new Array<T>(length);
  const populated = new Set<string>();
  for (const [idx, val] of entries) {
    arr[idx] = val;
    populated.add(String(idx));
  }
  const holeProbes: string[] = [];
  const isNumericIndex = (prop: PropertyKey): prop is string =>
    typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);

  const proxy = new Proxy(arr, {
    get(target, prop, receiver) {
      if (isNumericIndex(prop) && !populated.has(prop)) {
        holeProbes.push(`get:${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (isNumericIndex(prop) && !populated.has(prop)) {
        holeProbes.push(`has:${prop}`);
      }
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (isNumericIndex(prop) && !populated.has(prop)) {
        holeProbes.push(`desc:${prop}`);
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });

  return { proxy, holeProbes };
}

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  if (Object.hasOwn(objectEntries, 'then')) {
    throw new Error('Never define "then" on Object.prototype across await/node:test.');
  }
  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    prevObj.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  for (const key of Reflect.ownKeys(arrayEntries)) {
    prevArr.set(key, Object.getOwnPropertyDescriptor(Array.prototype, key));
  }

  const toSafeDescriptor = (raw: unknown): PropertyDescriptor => {
    const d = Object.create(null) as PropertyDescriptor;
    if (
      raw &&
      typeof raw === 'object' &&
      (Object.hasOwn(raw, 'value') || Object.hasOwn(raw, 'get') || Object.hasOwn(raw, 'set'))
    ) {
      const src = raw as PropertyDescriptor;
      if (Object.hasOwn(src, 'configurable')) d.configurable = src.configurable;
      if (Object.hasOwn(src, 'enumerable')) d.enumerable = src.enumerable;
      if (Object.hasOwn(src, 'writable')) d.writable = src.writable;
      if (Object.hasOwn(src, 'value')) d.value = src.value;
      if (Object.hasOwn(src, 'get')) d.get = src.get;
      if (Object.hasOwn(src, 'set')) d.set = src.set;
      return d;
    }
    d.value = raw;
    d.configurable = true;
    d.writable = true;
    return d;
  };

  try {
    for (const key of Reflect.ownKeys(arrayEntries)) {
      Object.defineProperty(
        Array.prototype,
        key,
        toSafeDescriptor((arrayEntries as Record<PropertyKey, unknown>)[key])
      );
    }
    for (const key of Reflect.ownKeys(objectEntries)) {
      Object.defineProperty(
        Object.prototype,
        key,
        toSafeDescriptor((objectEntries as Record<PropertyKey, unknown>)[key])
      );
    }
    return await fn();
  } finally {
    for (const key of prevObj.keys()) {
      const prev = prevObj.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
    for (const key of prevArr.keys()) {
      const prev = prevArr.get(key);
      if (prev) {
        Object.defineProperty(Array.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Array.prototype, key);
      }
    }
  }
}

test('revoked Proxies, throwing getters, primitives, and non-plain objects are isolated across standalone helpers', () => {
  const revokedObj = makeRevokedProxy({ id: 'r1', rating_star: 5 });
  const revokedArr = makeRevokedProxy([{ rating_star: 5, weight: 1 }]);
  const throwingObj = withThrowingGetter(
    withThrowingGetter({ id: 'r1' }, 'comment'),
    'rating_star'
  );
  const nonPlain = Object.create({
    author_key: 'inherited-key',
    author_name: 'inherited-name',
    rating_star: 5,
    weight: 2,
    flagCategory: 'authentic',
    verdict: 'authentic',
    accountAgeDays: 100,
    verifiedReviewCount: 5,
    trustScore: 0.9,
  });

  const hostileInputs: unknown[] = [
    null,
    undefined,
    42,
    'bad',
    true,
    new Date(),
    new Map(),
    [],
    revokedObj,
    revokedArr,
    nonPlain,
  ];

  for (const hostile of hostileInputs) {
    assert.equal(reviewAuthorIdentity(hostile as ReviewInputItem, 'rev-1'), 'id:rev-1');
    assert.equal(accountAgeBucket(hostile as ReviewInputItem), 'unknown');
    assert.equal(reviewerHistoryScore(hostile as ReviewInputItem), 0.7);
    assert.equal(computeReviewWeight(hostile as Parameters<typeof computeReviewWeight>[0]), 0);
    assert.equal(computeVoterWeight(hostile as Parameters<typeof computeVoterWeight>[0]), 0.1);
    assert.equal(extractAiChatCompletionContent(hostile), null);

    const breakdown = compute6AxisWeightBreakdown(
      hostile as Parameters<typeof compute6AxisWeightBreakdown>[0]
    );
    assert.equal(breakdown.gate, 0);
    assert.equal(breakdown.weight, 0);

    const riskOut = merchantRiskBreakdown(hostile as MerchantRiskEvaluation);
    assert.equal(riskOut.risk_level, 'low');
    assert.equal(riskOut.trust_score, 85);
    assert.deepEqual(riskOut.reasons, []);

    const bayes = computeBayesianProductRating(
      hostile as Parameters<typeof computeBayesianProductRating>[0],
      hostile as Parameters<typeof computeBayesianProductRating>[1]
    );
    assert.equal(bayes.effective_weight_sum, 0);
    assert.equal(bayes.prior_mean, 4.2);
    assert.equal(bayes.prior_strength, 3);

    const assessed = assessReview6Axes(
      hostile as ReviewInputItem,
      hostile as Parameters<typeof assessReview6Axes>[1]
    );
    assert.equal(assessed.authenticity, 'genuine');
  }

  // Throwing getters on plain objects do not crash any helper.
  assert.equal(
    reviewAuthorIdentity(throwingObj as unknown as ReviewInputItem, 'rev-2'),
    'id:rev-2'
  );
  assert.equal(accountAgeBucket(throwingObj as unknown as ReviewInputItem), 'unknown');
  assert.equal(reviewerHistoryScore(throwingObj as unknown as ReviewInputItem), 0.7);
  assert.equal(extractAiChatCompletionContent(withThrowingGetter({}, 'choices')), null);
  assert.equal(
    extractAiChatCompletionContent({
      choices: [withThrowingGetter({}, 'message')],
    }),
    null
  );
  assert.equal(
    extractAiChatCompletionContent({
      choices: [{ message: withThrowingGetter({}, 'content') }],
    }),
    null
  );

  // Revoked Proxy in review-ai-prompt helpers fails closed cleanly.
  assert.equal(reviewAiUserMessage(revokedArr as unknown as []), 'Các review cần đọc (JSON):\n[]');
  assert.deepEqual(checkReviewPoints('Pin xai tot', 'smartphones', revokedArr).points, []);
  assert.equal(batchCostUsd('dos', revokedObj as unknown as Record<string, number>), 0);
  assert.equal(reserveUsd('dos', revokedArr as unknown as []), 0);
});

test('Object.prototype and Array.prototype pollution (including throwing setters) cannot hijack analyzer or prompt outputs', async () => {
  const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: '' });
  const review: ReviewInputItem = nullProto({
    id: 'rev-clean',
    author_name: 'Buyer One',
    rating_star: 5,
    comment: 'Pin dùng cả ngày vẫn còn dư, màn hình sáng rõ nét, giao hàng nhanh.',
    is_verified_buyer: true,
    upvotes: 2,
    downvotes: 0,
    report_count: 0,
  });

  await withPollutedPrototypes(
    {
      author_key: 'polluted-key',
      rating_star: 1,
      weight: 99,
      flagCategory: 'seeding_fake',
      verdict: 'fake',
      flag_category: 'seeding_fake',
      include_in_rating: true,
      helpfulness_weight: 99,
      isOfficial: true,
      listingPrice: 1,
      canonicalMinPrice: 50_000_000,
      priorMean: 1.0,
      priorStrength: 100,
      isCompetitorSabotage: true,
      isCoinSpam: true,
      // Throwing setters on Object.prototype must not break setOwnProperty-backed objects.
      shipping: {
        configurable: true,
        set() {
          throw new Error('polluted shipping setter triggered');
        },
      },
      battery: {
        configurable: true,
        set() {
          throw new Error('polluted battery setter triggered');
        },
      },
      authentic: {
        configurable: true,
        set() {
          throw new Error('polluted authentic setter triggered');
        },
      },
      ref: {
        configurable: true,
        set() {
          throw new Error('polluted ref setter triggered');
        },
      },
      body: {
        configurable: true,
        set() {
          throw new Error('polluted body setter triggered');
        },
      },
    },
    {
      0: { id: 'polluted-0', rating_star: 1, comment: 'polluted array item' },
    },
    () => {
      // Throwing setters do not trip assessReview6Axes or computeJReviewsSummary.
      const assessed = assessReview6Axes(review);
      assert.equal(assessed.authenticity, 'genuine');
      assert.equal(assessed.aspects.battery?.routesTo, 'product');
      assert.equal(assessed.aspects.shipping?.routesTo, 'merchant');

      const results = analyzer.analyzeWithHeuristics([review]);
      assert.equal(results.length, 1);
      assert.equal(results[0]!.flag_category, 'authentic');

      const summary = analyzer.computeJReviewsSummary([review], results);
      assert.equal(summary.total_reviews_analyzed, 1);
      assert.equal(summary.authentic_review_count, 1);
      assert.equal(summary.breakdown_by_category.authentic, 1);

      const risk = analyzer.evaluateMerchantRisk({
        platform: 'shopee',
        isOfficial: false,
        reviewResults: results,
        rawReviews: [review],
      });
      assert.equal(risk.price_anomaly_detected, false);
      assert.equal(risk.seeding_fake_count, 0);

      // review-ai-prompt with throwing setters on Object.prototype.
      const msg = reviewAiUserMessage([{ ref: 1, text: 'Pin dung tot ca ngay dai.' }]);
      assert.match(msg, /"ref":1/);
      const checked = checkReviewPoints(
        'Pin xài cả ngày vẫn còn 30%, màn hình sáng rõ nét ngoài nắng.',
        'smartphones',
        [
          {
            kind: 'pro',
            criterion_key: 'battery',
            body: 'Pin dùng cả ngày vẫn còn dư',
            evidence: 'Pin xài cả ngày',
          },
        ]
      );
      assert.equal(checked.points.length, 1);
      assert.equal(checked.points[0]!.criterion_key, 'battery');
    }
  );
});

test('dense own-index array iteration never probes sparse holes (deterministic Proxy hole-watch)', () => {
  const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: '' });
  const SPARSE_LEN = 100_000;
  const HIGH_IDX = 99_999;

  // 1. computeBayesianProductRating
  const bayesWatch = createHoleWatchedSparseArray(SPARSE_LEN, [
    [HIGH_IDX, { rating_star: 5, weight: 2 }],
  ]);
  const bayes = computeBayesianProductRating(bayesWatch.proxy);
  assert.deepEqual(bayesWatch.holeProbes, []);
  assert.equal(bayes.effective_weight_sum, 2);
  assert.equal(bayes.raw_weighted_average, 5);

  // 2. merchantRiskBreakdown (reasons)
  const reasonsWatch = createHoleWatchedSparseArray(SPARSE_LEN, [[HIGH_IDX, 'Valid risk reason']]);
  const riskBd = merchantRiskBreakdown({
    risk_score: 20,
    trust_score: 80,
    risk_level: 'low',
    seeding_ratio: 0,
    coin_spam_ratio: 0,
    sabotage_ratio: 0,
    total_reviews: 1,
    authentic_count: 1,
    coin_spam_count: 0,
    seeding_fake_count: 0,
    sabotage_or_bombing_count: 0,
    suspicious_ratio_pct: 0,
    price_anomaly_detected: false,
    reasons: reasonsWatch.proxy,
  });
  assert.deepEqual(reasonsWatch.holeProbes, []);
  assert.deepEqual(riskBd.reasons, ['Valid risk reason']);

  // 3. assessReview6Axes (images)
  const imagesWatch = createHoleWatchedSparseArray(SPARSE_LEN, [
    [HIGH_IDX, 'https://example.com/photo.jpg'],
  ]);
  const assessed = assessReview6Axes({
    id: 'r-img',
    rating_star: 5,
    comment: 'Pin dung rat tot, man hinh dep va muot khi su dung hang ngay.',
    images: imagesWatch.proxy,
  });
  assert.deepEqual(imagesWatch.holeProbes, []);
  assert.ok(assessed.breakdown.depth > 0);

  // 4. extractAiChatCompletionContent (choices with hole at 0 and entry at high index)
  const choicesWatch = createHoleWatchedSparseArray(SPARSE_LEN, [
    [0, { message: { content: '{"ok":true}' } }],
  ]);
  assert.equal(extractAiChatCompletionContent({ choices: choicesWatch.proxy }), '{"ok":true}');
  assert.deepEqual(choicesWatch.holeProbes, []);

  // 5. analyzeWithHeuristics
  const validReview: ReviewInputItem = {
    id: 'r-sparse-1',
    author_name: 'Alice',
    rating_star: 5,
    comment: 'Pin dung ca ngay, man hinh sang dep, chat luong tot trong tam gia.',
    is_verified_buyer: true,
  };
  const reviewsWatch = createHoleWatchedSparseArray(SPARSE_LEN, [[HIGH_IDX, validReview]]);
  const heurResults = analyzer.analyzeWithHeuristics(reviewsWatch.proxy);
  assert.deepEqual(reviewsWatch.holeProbes, []);
  assert.equal(heurResults.length, 1);
  assert.equal(heurResults[0]!.review_id, 'r-sparse-1');

  // 6. computeJReviewsSummary (sparse reviews, sparse results, sparse aiPros, sparse aiCons)
  const sumReviewsWatch = createHoleWatchedSparseArray(SPARSE_LEN, [[HIGH_IDX, validReview]]);
  const sumResultsWatch = createHoleWatchedSparseArray(SPARSE_LEN, [[HIGH_IDX, heurResults[0]!]]);
  const prosWatch = createHoleWatchedSparseArray(SPARSE_LEN, [[HIGH_IDX, 'Pin ben bi']]);
  const consWatch = createHoleWatchedSparseArray(SPARSE_LEN, [[HIGH_IDX, 'Hoi nang']]);
  const summary = analyzer.computeJReviewsSummary(
    sumReviewsWatch.proxy,
    sumResultsWatch.proxy,
    null,
    prosWatch.proxy,
    consWatch.proxy,
    ''
  );
  assert.deepEqual(sumReviewsWatch.holeProbes, []);
  assert.deepEqual(sumResultsWatch.holeProbes, []);
  assert.deepEqual(prosWatch.holeProbes, []);
  assert.deepEqual(consWatch.holeProbes, []);
  assert.equal(summary.total_reviews_analyzed, 1);
  assert.equal(summary.authentic_review_count, 1);
  assert.deepEqual(summary.pros, ['Pin ben bi']);
  assert.deepEqual(summary.cons, ['Hoi nang']);

  // 7. evaluateMerchantRisk (sparse reviewResults + sparse rawReviews)
  const riskResultsWatch = createHoleWatchedSparseArray(SPARSE_LEN, [[HIGH_IDX, heurResults[0]!]]);
  const riskRawWatch = createHoleWatchedSparseArray(SPARSE_LEN, [[HIGH_IDX, validReview]]);
  const riskEval = analyzer.evaluateMerchantRisk({
    platform: 'shopee',
    isOfficial: false,
    reviewResults: riskResultsWatch.proxy,
    rawReviews: riskRawWatch.proxy,
  } as MerchantRiskInput);
  assert.deepEqual(riskResultsWatch.holeProbes, []);
  assert.deepEqual(riskRawWatch.holeProbes, []);
  assert.equal(riskEval.total_reviews, 1);

  // 8. reviewAiUserMessage, checkReviewPoints, reserveUsd
  const msgWatch = createHoleWatchedSparseArray(SPARSE_LEN, [
    [HIGH_IDX, { ref: 1, text: 'Pin dung ca ngay rat tot.' }],
  ]);
  const userMsg = reviewAiUserMessage(msgWatch.proxy);
  assert.deepEqual(msgWatch.holeProbes, []);
  assert.match(userMsg, /"ref":1/);

  const pointsWatch = createHoleWatchedSparseArray(SPARSE_LEN, [
    [
      HIGH_IDX,
      {
        kind: 'pro',
        criterion_key: 'battery',
        body: 'Pin dùng cả ngày rất tốt',
        evidence: 'Pin dùng cả ngày',
      },
    ],
  ]);
  const checked = checkReviewPoints(
    'Pin dùng cả ngày vẫn còn nhiều, rất hài lòng với máy này.',
    'smartphones',
    pointsWatch.proxy
  );
  assert.deepEqual(pointsWatch.holeProbes, []);
  assert.equal(checked.points.length, 1);

  const reqsWatch = createHoleWatchedSparseArray(SPARSE_LEN, [
    [HIGH_IDX, { instructions: 'abcd', message: 'efgh' }],
  ]);
  const reserved = reserveUsd('dos', reqsWatch.proxy);
  assert.deepEqual(reqsWatch.holeProbes, []);
  assert.ok(reserved > 0);
});

test('bounded string lengths, lone UTF-16 surrogate healing, and surrogate-pair preservation on slice', () => {
  const isWellFormed = (s: string): boolean =>
    (s as string & { isWellFormed(): boolean }).isWellFormed();

  // Surrogate pair right at slice boundary (119 ASCII chars + 2-unit emoji = 121 units, sliced to 120).
  const boundaryComment = `${'a'.repeat(119)}😀 pin tot lam`;
  const assessed = assessReview6Axes({
    id: 'r-surrogate',
    rating_star: 5,
    comment: boundaryComment,
  });
  const batteryEvidence = assessed.aspects.battery?.evidence ?? '';
  assert.equal(isWellFormed(batteryEvidence), true);
  assert.equal(batteryEvidence.length, 119);

  // Gate override reason with lone surrogate and boundary emoji.
  const bd = compute6AxisWeightBreakdown({
    authenticity: 'genuine',
    independence: 'organic',
    depth: 'detailed',
    gateOverrideReason: `${'x'.repeat(119)}😀\uD800`,
  });
  assert.equal(isWellFormed(bd.gateReason ?? ''), true);
  assert.equal((bd.gateReason ?? '').length, 119);

  // Author identity heals lone surrogates and bounds length.
  const authorId = reviewAuthorIdentity(
    { author_name: `${'A'.repeat(300)}\uD800`, author_key: null },
    'rev-1'
  );
  assert.equal(isWellFormed(authorId), true);
  assert.ok(authorId.length <= 261);

  // Oversized strings in text classifiers and prompt helpers stay bounded and well-formed.
  const hugeComment = `${'pin tot '.repeat(4000)}😀\uD800`;
  assert.equal(isRatingOnlyComment(hugeComment), false);
  assert.equal(isShippingOnlyComment(hugeComment), false);
  assert.equal(hasStarSentimentContradiction(5, hugeComment), false);
  assert.equal(computeTextShingleSimilarity(hugeComment, hugeComment), 1);

  const subText = substantiveText(`${'a'.repeat(16_383)}😀 extra`);
  assert.equal(isWellFormed(subText), true);
  const evForm = evidenceForm(`${'a'.repeat(16_383)}😀 extra`);
  assert.equal(isWellFormed(evForm), true);

  // Oversized categorySlug falls back safely in reviewAiInstructions and reviewAiOutputSchema.
  const hugeSlug = 's'.repeat(500);
  assert.equal(reviewAiInstructions(hugeSlug), reviewAiInstructions(''));
  assert.deepEqual(reviewAiOutputSchema(hugeSlug), reviewAiOutputSchema(''));
});

test('NaN, Infinity, and -0 numeric guards produce finite non-negative-zero outputs', () => {
  assert.equal(
    Object.is(
      computeReviewWeight({
        upvotes: -0,
        downvotes: Number.NaN,
        reportCount: Number.POSITIVE_INFINITY,
        flagCategory: 'seeding_fake',
        verdict: 'fake',
      }),
      0
    ),
    true
  );

  assert.equal(
    Object.is(computeWilsonLowerBound(-0, Number.NaN, Number.POSITIVE_INFINITY), 0),
    true
  );
  assert.equal(
    Object.is(
      computeVoterWeight({
        accountAgeDays: -0,
        verifiedReviewCount: Number.NaN,
        trustScore: Number.POSITIVE_INFINITY,
      }),
      0
    ),
    true
  );

  const bd = compute6AxisWeightBreakdown({
    authenticity: 'fabricated',
    independence: 'organic',
    depth: 'detailed',
    reviewerMultiplier: Number.NaN,
    contextMultiplier: Number.POSITIVE_INFINITY,
    upvotes: -0,
    downvotes: Number.NEGATIVE_INFINITY,
    reportCount: Number.NaN,
  });
  assert.equal(Object.is(bd.weight, 0), true);
  assert.equal(Object.is(bd.base_weight, 0), true);

  const riskBd = merchantRiskBreakdown({
    risk_score: -0,
    trust_score: -0,
    risk_level: 'low',
    seeding_ratio: -0,
    coin_spam_ratio: Number.NaN,
    sabotage_ratio: Number.POSITIVE_INFINITY,
    total_reviews: -0,
    authentic_count: Number.NaN,
    coin_spam_count: -0,
    seeding_fake_count: -0,
    sabotage_or_bombing_count: -0,
    suspicious_ratio_pct: -0,
    price_anomaly_detected: false,
    reasons: [],
  });
  assert.equal(Object.is(riskBd.trust_score, 0), true);
  assert.equal(Object.is(riskBd.seeding_ratio, 0), true);
  assert.equal(Object.is(riskBd.coin_spam_ratio, 0), true);
  assert.equal(Object.is(riskBd.sabotage_ratio, 0), true);
  assert.equal(Object.is(riskBd.total_reviews, 0), true);
  assert.equal(Object.is(riskBd.suspicious_ratio_pct, 0), true);

  // review-ai-prompt -0 guards
  assert.equal(Object.is(batchCostUsd('dos', { input_tokens: -0, output_tokens: -0 }), 0), true);
  assert.equal(Object.is(reserveUsd('dos', []), 0), true);
  const negZeroMsg = reviewAiUserMessage([{ ref: -0, text: 'Pin dung tot ca ngay.' }]);
  assert.match(negZeroMsg, /"ref":0/);
});

test('LLM JSON parsing strips unsafe keys and guards malformed fields in refineBatchWithAi', async () => {
  const server = http.createServer((_req, res) => {
    const hostileJson =
      '{"__proto__":{"polluted":true},"constructor":{"bad":1},"reviews":[' +
      '{"__proto__":{"x":1},"review_id":"r-llm-1","flag_category":"authentic","verdict":"authentic",' +
      '"fake_probability":0.12,"authenticity":"genuine","independence":"organic","depth":"detailed",' +
      '"relevance":0.9,"reason":"Danh gia chan that tu nguoi dung \\uD800"}' +
      '],"pros":["Pin trau \\uD800"],"cons":["Gia hoi cao"],"ai_summary":"Nguoi mua khen pin ben."}';

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: hostileJson } }],
      })
    );
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    const analyzer = new AiReviewAnalyzer({
      provider: 'openai',
      apiKey: 'test-key-123',
      baseUrl,
      model: 'gpt-4o-mini',
    });

    const sparseReviews = new Array<ReviewInputItem>(500);
    sparseReviews[499] = {
      id: 'r-llm-1',
      author_name: 'Buyer LLM',
      rating_star: 5,
      comment: 'Pin dung ca ngay van con du, man hinh dep, hieu nang on dinh.',
      is_verified_buyer: true,
    };

    const { results, summary } = await analyzer.analyzeReviews(sparseReviews, {
      entityName: 'Test Phone',
      entityType: 'product',
      categorySlug: 'smartphones',
      platform: 'shopee',
    });

    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(results.length, 1);
    assert.equal(results[0]!.review_id, 'r-llm-1');
    assert.equal(results[0]!.flag_category, 'authentic');
    assert.equal((results[0]!.reason as string & { isWellFormed(): boolean }).isWellFormed(), true);
    assert.equal(summary.total_reviews_analyzed, 1);
    assert.equal(summary.authentic_review_count, 1);
    assert.equal((summary.pros[0]! as string & { isWellFormed(): boolean }).isWellFormed(), true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('persistAnalysisToSupabase and castReviewVote reject lone surrogates and revoked Proxies in params', async () => {
  const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: '' });
  const stubSupabase = {} as RateSupabaseClient;

  await assert.rejects(
    () =>
      analyzer.persistAnalysisToSupabase(
        stubSupabase,
        makeRevokedProxy({ productId: 'prod-1', reviews: [] })
      ),
    /productId must be a valid non-empty string/
  );

  await assert.rejects(
    () =>
      analyzer.persistAnalysisToSupabase(stubSupabase, {
        productId: 'prod-\uD800-bad',
        reviews: [],
      }),
    /productId must be a valid non-empty string/
  );

  await assert.rejects(
    () =>
      analyzer.castReviewVote(
        stubSupabase,
        makeRevokedProxy({ reviewId: 'r1', voterId: 'v1', vote: 'up' })
      ),
    /reviewId and voterId must be non-empty strings/
  );

  await assert.rejects(
    () =>
      analyzer.castReviewVote(stubSupabase, {
        reviewId: 'rev-\uDC00',
        voterId: 'voter-1',
        vote: 'up',
      }),
    /reviewId and voterId must be non-empty strings/
  );
});

test('batchCostUsd rejects unsafe model keys and reserveUsd stays finite under hostile inputs', () => {
  assert.equal(batchCostUsd('constructor' as ReviewAiModel, { input_tokens: 1000 }), 0);
  assert.equal(batchCostUsd('prototype' as ReviewAiModel, { output_tokens: 1000 }), 0);
  assert.equal(reserveUsd('toString' as ReviewAiModel, [{ instructions: 'a', message: 'b' }]), 0);
});
