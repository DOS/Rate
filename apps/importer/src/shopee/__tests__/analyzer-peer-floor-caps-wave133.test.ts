/**
 * Wave 133 regression tests for DOS/Rate#5174:
 * - Catalog-scale review and cluster-peer scans process items past index 50,000
 *   without silent truncation (up to 2,000,000) while preserving zero sparse-hole probes.
 * - Arrays exceeding 2,000,000 elements fail closed by throwing instead of silently dropping rows.
 * - Small bounded helper limits (images 50, reasons 20, pros/cons 50, merchant embed 1,000)
 *   remain non-throwing and bounded.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AiReviewAnalyzer,
  assessReview6Axes,
  computeBayesianProductRating,
  merchantRiskBreakdown,
  type AnalyzedReviewResult,
  type MerchantRiskInput,
  type ReviewInputItem,
} from '../ai-review-analyzer.js';
import {
  MAX_CLUSTER_PEER_ROWS,
  resolveClusterPeerFloorPrice,
  type ClusterPeerPriceCandidate,
} from '../cluster-peer-floor.js';
import type { RateSupabaseClient } from '../types.js';

const CATALOG_CAP = 2_000_000;
const OVER_CATALOG_CAP = CATALOG_CAP + 1;

function createHoleWatchedSparseArray<T>(
  length: number,
  entries: ReadonlyArray<readonly [number, T]>
): { array: T[]; holeProbes: string[] } {
  const raw = new Array<T>(length);
  const populated = new Set<string>();
  for (const [idx, val] of entries) {
    raw[idx] = val;
    populated.add(String(idx));
  }
  const holeProbes: string[] = [];
  const isHoleKey = (prop: PropertyKey): prop is string =>
    typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop) && !populated.has(prop);

  const proxy = new Proxy(raw, {
    get(target, prop, receiver) {
      if (isHoleKey(prop)) {
        holeProbes.push(`get:${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (isHoleKey(prop)) {
        holeProbes.push(`has:${prop}`);
      }
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (isHoleKey(prop)) {
        holeProbes.push(`gopd:${prop}`);
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });

  return { array: proxy, holeProbes };
}

function makeAnalyzedResult(
  id: string,
  overrides: Partial<AnalyzedReviewResult> = {}
): AnalyzedReviewResult {
  return {
    review_id: id,
    verdict: 'authentic',
    flag_category: 'authentic',
    fake_probability: 0.05,
    include_in_rating: true,
    helpfulness_weight: 1,
    reason: 'Authentic buyer review',
    signals: {
      burst_pattern_score: 0.05,
      duplicate_text_ratio: 0,
      account_age_bucket: 'high',
      reviewer_history_score: 0.85,
      language_marker_score: 0.05,
    },
    ...overrides,
  };
}

function createPersistMockSupabase(options: {
  preservedFlagsData: unknown;
  preservedExactCount?: number | null;
}): {
  client: RateSupabaseClient;
  upsertedFlagReviewIds: string[];
  queriedReviewIds: string[];
} {
  const upsertedFlagReviewIds: string[] = [];
  const queriedReviewIds: string[] = [];

  const client = {
    from(table: string) {
      if (table === 'review_flags') {
        return {
          select() {
            const builder = {
              in(col: string, vals: string[]) {
                if (col === 'review_id') {
                  queriedReviewIds.push(...vals);
                }
                return builder;
              },
              order() {
                return builder;
              },
              async range(from: number) {
                if (from > 0) {
                  return { data: [], error: null, count: options.preservedExactCount ?? 0 };
                }
                return {
                  data: options.preservedFlagsData,
                  error: null,
                  count: options.preservedExactCount ?? null,
                };
              },
            };
            return builder;
          },
          async upsert(rows: Array<{ review_id: string }>) {
            for (const row of rows) {
              upsertedFlagReviewIds.push(row.review_id);
            }
            return { data: null, error: null };
          },
        };
      }
      if (table === 'reviews') {
        return {
          update() {
            return {
              async eq() {
                return { data: null, error: null };
              },
            };
          },
        };
      }
      if (table === 'review_analysis') {
        return {
          async upsert() {
            return { data: null, error: null };
          },
        };
      }
      return {
        update() {
          return {
            async eq() {
              return { data: null, error: null };
            },
          };
        },
      };
    },
    async rpc() {
      return { data: null, error: null };
    },
  } as unknown as RateSupabaseClient;

  return { client, upsertedFlagReviewIds, queriedReviewIds };
}

test('AiReviewAnalyzer processes sparse arrays past index 50,000 with zero hole probes', async () => {
  const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: '' });
  const SPARSE_LEN = 50_010;
  const LATE_IDX = 50_005;

  // 1. computeBayesianProductRating includes entries past index 50,000.
  const bayesWatch = createHoleWatchedSparseArray<{ rating_star: number; weight: number }>(
    SPARSE_LEN,
    [
      [0, { rating_star: 5, weight: 1 }],
      [LATE_IDX, { rating_star: 1, weight: 3 }],
    ]
  );
  const bayes = computeBayesianProductRating(bayesWatch.array);
  assert.deepEqual(bayesWatch.holeProbes, []);
  assert.equal(bayes.effective_weight_sum, 4);
  assert.equal(bayes.raw_weighted_average, 2);

  // 2. analyzeWithHeuristics processes reviews past index 50,000 (including cross-index dedupe).
  const duplicatedComment = 'San pham tuyet voi dung rat muot pin ben lau dang mua lam';
  const reviewAt0: ReviewInputItem = {
    id: 'rev-0',
    author_name: 'Buyer Zero',
    rating_star: 5,
    comment: duplicatedComment,
    is_verified_buyer: true,
  };
  const reviewAtLate: ReviewInputItem = {
    id: 'rev-50005',
    author_name: 'Buyer Late',
    rating_star: 5,
    comment: duplicatedComment,
    is_verified_buyer: true,
  };
  const heurWatch = createHoleWatchedSparseArray<ReviewInputItem>(SPARSE_LEN, [
    [0, reviewAt0],
    [LATE_IDX, reviewAtLate],
  ]);
  const heurResults = analyzer.analyzeWithHeuristics(heurWatch.array);
  assert.deepEqual(heurWatch.holeProbes, []);
  assert.equal(heurResults.length, 2);
  assert.equal(heurResults[1]!.review_id, 'rev-50005');
  assert.equal(heurResults[1]!.flag_category, 'seeding_fake');

  // 3. analyzeReviews processes reviews past index 50,000.
  const uniqueReview0: ReviewInputItem = {
    id: 'rev-a-0',
    author_name: 'Alice',
    rating_star: 5,
    comment: 'Man hinh dep va sang, dung ngoai troi rat ro net.',
    is_verified_buyer: true,
  };
  const uniqueReviewLate: ReviewInputItem = {
    id: 'rev-a-50005',
    author_name: 'Bob',
    rating_star: 1,
    comment: 'May bi nong va pin tut nhanh sau hai ngay su dung.',
    is_verified_buyer: true,
  };
  const analyzeWatch = createHoleWatchedSparseArray<ReviewInputItem>(SPARSE_LEN, [
    [0, uniqueReview0],
    [LATE_IDX, uniqueReviewLate],
  ]);
  const analyzed = await analyzer.analyzeReviews(analyzeWatch.array);
  assert.deepEqual(analyzeWatch.holeProbes, []);
  assert.equal(analyzed.results.length, 2);
  assert.equal(analyzed.summary.total_reviews_analyzed, 2);
  assert.equal(analyzed.summary.raw_average_rating, 3);

  // 4. computeJReviewsSummary processes sparse reviews + results past index 50,000.
  const sumReviewsWatch = createHoleWatchedSparseArray<ReviewInputItem>(SPARSE_LEN, [
    [0, uniqueReview0],
    [LATE_IDX, uniqueReviewLate],
  ]);
  const sumResultsWatch = createHoleWatchedSparseArray<AnalyzedReviewResult>(SPARSE_LEN, [
    [0, makeAnalyzedResult('rev-a-0', { helpfulness_weight: 1 })],
    [LATE_IDX, makeAnalyzedResult('rev-a-50005', { helpfulness_weight: 3 })],
  ]);
  const summary = analyzer.computeJReviewsSummary(sumReviewsWatch.array, sumResultsWatch.array);
  assert.deepEqual(sumReviewsWatch.holeProbes, []);
  assert.deepEqual(sumResultsWatch.holeProbes, []);
  assert.equal(summary.total_reviews_analyzed, 2);
  assert.equal(summary.authentic_review_count, 2);
  assert.equal(summary.user_rating_weighted, 2);

  // 5. evaluateMerchantRisk processes sparse reviewResults + rawReviews past index 50,000.
  const riskResultsWatch = createHoleWatchedSparseArray<AnalyzedReviewResult>(SPARSE_LEN, [
    [0, makeAnalyzedResult('rev-m-0')],
    [LATE_IDX, makeAnalyzedResult('rev-m-50005')],
  ]);
  const riskRawWatch = createHoleWatchedSparseArray<ReviewInputItem>(SPARSE_LEN, [
    [0, uniqueReview0],
    [LATE_IDX, uniqueReviewLate],
  ]);
  const riskEval = analyzer.evaluateMerchantRisk({
    platform: 'shopee',
    isOfficial: false,
    reviewResults: riskResultsWatch.array,
    rawReviews: riskRawWatch.array,
  });
  assert.deepEqual(riskResultsWatch.holeProbes, []);
  assert.deepEqual(riskRawWatch.holeProbes, []);
  assert.equal(riskEval.total_reviews, 2);
  // 1 of 2 authentic reviews is a 1-star complaint (50% >= 20%): +round(0.5 * 45) = +23 risk over baseline 15.
  assert.equal(riskEval.risk_score, 38);

  // 6. loadPreservedFlags & persistAnalysisToSupabase process sparse arrays past index 50,000.
  const preservedDataWatch = createHoleWatchedSparseArray<Record<string, unknown>>(SPARSE_LEN, [
    [
      LATE_IDX,
      {
        review_id: 'rev-p-50005',
        verdict: 'fake',
        flag_category: 'seeding_fake',
        include_in_rating: false,
        fake_probability: 0.95,
      },
    ],
  ]);
  const persistReviewsWatch = createHoleWatchedSparseArray<ReviewInputItem>(SPARSE_LEN, [
    [
      LATE_IDX,
      {
        id: 'rev-p-50005',
        author_name: 'Buyer Persist',
        rating_star: 5,
        comment: 'Camera sac net, loa nghe hay, may chay muot trong tam gia.',
        is_verified_buyer: true,
      },
    ],
  ]);
  const mockPersist = createPersistMockSupabase({
    preservedFlagsData: preservedDataWatch.array,
    preservedExactCount: 1,
  });
  const persisted = await analyzer.persistAnalysisToSupabase(mockPersist.client, {
    productId: 'prod-wave133',
    merchantId: 'merch-wave133',
    reviews: persistReviewsWatch.array,
  });
  assert.deepEqual(persistReviewsWatch.holeProbes, []);
  assert.deepEqual(preservedDataWatch.holeProbes, []);
  assert.deepEqual(mockPersist.queriedReviewIds, ['rev-p-50005']);
  assert.deepEqual(mockPersist.upsertedFlagReviewIds, []);
  assert.equal(persisted.summary.total_reviews_analyzed, 1);
  assert.equal(persisted.summary.breakdown_by_category.seeding_fake, 1);
  assert.equal(persisted.merchantRisk?.seeding_fake_count, 1);

  // Direct loadPreservedFlags check with sparse reviewIds past index 50,000.
  const sparseIdsWatch = createHoleWatchedSparseArray<string>(SPARSE_LEN, [
    [LATE_IDX, 'rev-direct-50005'],
  ]);
  const directFlagsDataWatch = createHoleWatchedSparseArray<Record<string, unknown>>(SPARSE_LEN, [
    [
      LATE_IDX,
      {
        review_id: 'rev-direct-50005',
        verdict: 'fake',
        flag_category: 'seeding_fake',
        include_in_rating: false,
        fake_probability: 0.9,
      },
    ],
  ]);
  const directMock = createPersistMockSupabase({
    preservedFlagsData: directFlagsDataWatch.array,
    preservedExactCount: 1,
  });
  const loadPreservedFlags = (
    analyzer as unknown as {
      loadPreservedFlags(
        supabase: RateSupabaseClient,
        reviewIds: readonly string[]
      ): Promise<Map<string, { flag_category: string }>>;
    }
  ).loadPreservedFlags.bind(analyzer);
  const directPreserved = await loadPreservedFlags(directMock.client, sparseIdsWatch.array);
  assert.deepEqual(sparseIdsWatch.holeProbes, []);
  assert.deepEqual(directFlagsDataWatch.holeProbes, []);
  assert.equal(directPreserved.get('rev-direct-50005')?.flag_category, 'seeding_fake');
});

test('resolveClusterPeerFloorPrice processes peers past index 50,000 with zero hole probes', () => {
  assert.equal(MAX_CLUSTER_PEER_ROWS, CATALOG_CAP);

  const SPARSE_LEN = 50_010;
  const LATE_IDX = 50_005;
  const peersWatch = createHoleWatchedSparseArray<ClusterPeerPriceCandidate>(SPARSE_LEN, [
    [
      0,
      {
        id: 'peer-0',
        cluster_id: 'v-256',
        price_current: 28_000_000,
        merchants: { is_official: false },
      },
    ],
    [
      LATE_IDX,
      {
        id: 'peer-50005',
        cluster_id: 'v-256',
        price_current: 24_500_000,
        merchants: { is_official: true },
      },
    ],
  ]);
  const floor = resolveClusterPeerFloorPrice(peersWatch.array, 'self', 30_000_000, 'v-256');
  assert.equal(floor, 24_500_000);
  assert.deepEqual(peersWatch.holeProbes, []);

  // Dense arrays above 50,000 items are also processed completely without silent truncation.
  const denseCount = 50_005;
  const densePeers: ClusterPeerPriceCandidate[] = Array.from({ length: denseCount }, (_, idx) => ({
    id: `dense-peer-${idx}`,
    cluster_id: 'v-dense',
    price_current: idx === denseCount - 1 ? 21_000_000 : 29_000_000,
    merchants: { is_official: idx === denseCount - 1 },
  }));
  assert.equal(resolveClusterPeerFloorPrice(densePeers, 'self', 30_000_000, 'v-dense'), 21_000_000);

  const denseBayes = Array.from({ length: denseCount }, (_, idx) => ({
    rating_star: idx === denseCount - 1 ? 1 : 5,
    weight: 1,
  }));
  const denseBayesRes = computeBayesianProductRating(denseBayes);
  assert.equal(denseBayesRes.effective_weight_sum, denseCount);

  const denseRiskResults: AnalyzedReviewResult[] = Array.from({ length: denseCount }, (_, idx) =>
    makeAnalyzedResult(`dense-r-${idx}`, {
      verdict: idx === denseCount - 1 ? 'fake' : 'authentic',
      flag_category: idx === denseCount - 1 ? 'seeding_fake' : 'authentic',
      include_in_rating: idx !== denseCount - 1,
    })
  );
  const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: '' });
  const denseRisk = analyzer.evaluateMerchantRisk({
    platform: 'shopee',
    isOfficial: false,
    reviewResults: denseRiskResults,
  });
  assert.equal(denseRisk.total_reviews, denseCount);
  assert.equal(denseRisk.seeding_fake_count, 1);
});

test('AiReviewAnalyzer and resolveClusterPeerFloorPrice fail closed at length 2,000,001 with zero hole probes', async () => {
  const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: '' });

  // 1. computeBayesianProductRating
  const overBayes = createHoleWatchedSparseArray<{ rating_star: number; weight: number }>(
    OVER_CATALOG_CAP,
    [[CATALOG_CAP, { rating_star: 5, weight: 1 }]]
  );
  assert.throws(
    () => computeBayesianProductRating(overBayes.array),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.deepEqual(overBayes.holeProbes, []);

  // 2. analyzeWithHeuristics
  const sampleReview: ReviewInputItem = {
    id: 'r-over',
    rating_star: 5,
    comment: 'Pin ben, man hinh dep, giao hang dung hen.',
  };
  const overHeur = createHoleWatchedSparseArray<ReviewInputItem>(OVER_CATALOG_CAP, [
    [CATALOG_CAP, sampleReview],
  ]);
  assert.throws(
    () => analyzer.analyzeWithHeuristics(overHeur.array),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.deepEqual(overHeur.holeProbes, []);

  // 3. analyzeReviews
  const overAnalyze = createHoleWatchedSparseArray<ReviewInputItem>(OVER_CATALOG_CAP, [
    [CATALOG_CAP, sampleReview],
  ]);
  await assert.rejects(
    () => analyzer.analyzeReviews(overAnalyze.array),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.deepEqual(overAnalyze.holeProbes, []);

  // 4. computeJReviewsSummary
  const overSummary = createHoleWatchedSparseArray<ReviewInputItem>(OVER_CATALOG_CAP, [
    [CATALOG_CAP, sampleReview],
  ]);
  assert.throws(
    () => analyzer.computeJReviewsSummary(overSummary.array, []),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.deepEqual(overSummary.holeProbes, []);

  // 5. evaluateMerchantRisk (both reviewResults and rawReviews)
  const overRiskResults = createHoleWatchedSparseArray<AnalyzedReviewResult>(OVER_CATALOG_CAP, [
    [CATALOG_CAP, makeAnalyzedResult('r-over')],
  ]);
  assert.throws(
    () =>
      analyzer.evaluateMerchantRisk({
        platform: 'shopee',
        isOfficial: false,
        reviewResults: overRiskResults.array,
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.deepEqual(overRiskResults.holeProbes, []);

  const overRawReviews = createHoleWatchedSparseArray<ReviewInputItem>(OVER_CATALOG_CAP, [
    [CATALOG_CAP, sampleReview],
  ]);
  assert.throws(
    () =>
      analyzer.evaluateMerchantRisk({
        platform: 'shopee',
        isOfficial: false,
        reviewResults: [makeAnalyzedResult('r-small')],
        rawReviews: overRawReviews.array,
      } as MerchantRiskInput),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.deepEqual(overRawReviews.holeProbes, []);

  // 6. persistAnalysisToSupabase (both params.reviews and loadPreservedFlags response data)
  const overPersistReviews = createHoleWatchedSparseArray<ReviewInputItem>(OVER_CATALOG_CAP, [
    [CATALOG_CAP, sampleReview],
  ]);
  const emptyMock = createPersistMockSupabase({ preservedFlagsData: [] });
  await assert.rejects(
    () =>
      analyzer.persistAnalysisToSupabase(emptyMock.client, {
        productId: 'prod-over',
        reviews: overPersistReviews.array,
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.deepEqual(overPersistReviews.holeProbes, []);

  const overPreservedData = createHoleWatchedSparseArray<Record<string, unknown>>(
    OVER_CATALOG_CAP,
    [[CATALOG_CAP, { review_id: 'r-small', verdict: 'fake', flag_category: 'seeding_fake' }]]
  );
  const overDataMock = createPersistMockSupabase({
    preservedFlagsData: overPreservedData.array,
  });
  await assert.rejects(
    () =>
      analyzer.persistAnalysisToSupabase(overDataMock.client, {
        productId: 'prod-over-data',
        reviews: [sampleReview],
      }),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.deepEqual(overPreservedData.holeProbes, []);

  // Direct loadPreservedFlags reviewIds over cap
  const overReviewIds = createHoleWatchedSparseArray<string>(OVER_CATALOG_CAP, [
    [CATALOG_CAP, 'r-id-over'],
  ]);
  const loadPreservedFlags = (
    analyzer as unknown as {
      loadPreservedFlags(
        supabase: RateSupabaseClient,
        reviewIds: readonly string[]
      ): Promise<Map<string, unknown>>;
    }
  ).loadPreservedFlags.bind(analyzer);
  await assert.rejects(
    () => loadPreservedFlags(emptyMock.client, overReviewIds.array),
    /Catalog array exceeds maximum length 2000000/
  );
  assert.deepEqual(overReviewIds.holeProbes, []);

  // 7. resolveClusterPeerFloorPrice (length 2,000,001 and Proxy Infinity length)
  const overPeers = createHoleWatchedSparseArray<ClusterPeerPriceCandidate>(OVER_CATALOG_CAP, [
    [
      CATALOG_CAP,
      {
        id: 'peer-over',
        price_current: 10_000_000,
        merchants: { is_official: true },
      },
    ],
  ]);
  assert.throws(
    () => resolveClusterPeerFloorPrice(overPeers.array, 'self', 25_000_000),
    /Cluster peer array exceeds maximum length 2000000/
  );
  assert.deepEqual(overPeers.holeProbes, []);

  const infiniteLengthPeers = new Proxy([] as ClusterPeerPriceCandidate[], {
    get(target, prop, receiver) {
      if (prop === 'length') return Number.POSITIVE_INFINITY;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(
    () => resolveClusterPeerFloorPrice(infiniteLengthPeers, 'self', 25_000_000),
    /Cluster peer array exceeds maximum length 2000000/
  );
});

test('small bounded helper limits remain non-throwing above 2,000,000 and 1,000', () => {
  const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: '' });

  // reasons (cap 20) does not throw
  const hugeReasons = createHoleWatchedSparseArray<string>(OVER_CATALOG_CAP, [
    [0, 'Reason A'],
    [CATALOG_CAP, 'Reason Late'],
  ]);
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
    reasons: hugeReasons.array,
  });
  assert.deepEqual(hugeReasons.holeProbes, []);
  assert.deepEqual(riskBd.reasons, ['Reason A', 'Reason Late']);

  // images (cap 50) does not throw
  const hugeImages = createHoleWatchedSparseArray<string>(OVER_CATALOG_CAP, [
    [0, 'https://example.com/a.jpg'],
  ]);
  const assessed = assessReview6Axes({
    id: 'r-img-bound',
    rating_star: 5,
    comment: 'Pin dung lau, man hinh dep va rat muot trong qua trinh su dung.',
    images: hugeImages.array,
  });
  assert.deepEqual(hugeImages.holeProbes, []);
  assert.ok(assessed.breakdown.depth > 0);

  // pros / cons (cap 50) do not throw
  const hugePros = createHoleWatchedSparseArray<string>(OVER_CATALOG_CAP, [[0, 'Pin tot']]);
  const hugeCons = createHoleWatchedSparseArray<string>(OVER_CATALOG_CAP, [[0, 'Gia cao']]);
  const summary = analyzer.computeJReviewsSummary(
    [{ id: 'r-1', rating_star: 5, comment: 'Tot' }],
    [makeAnalyzedResult('r-1')],
    null,
    hugePros.array,
    hugeCons.array
  );
  assert.deepEqual(hugePros.holeProbes, []);
  assert.deepEqual(hugeCons.holeProbes, []);
  assert.deepEqual(summary.pros, ['Pin tot']);
  assert.deepEqual(summary.cons, ['Gia cao']);

  // Nested merchant embed array in resolveClusterPeerFloorPrice keeps MAX_MERCHANT_EMBED_ROWS = 1,000 non-throwing
  const overEmbedMerchants = createHoleWatchedSparseArray<{ is_official?: boolean }>(1_500, [
    [1_200, { is_official: true }],
  ]);
  const floor = resolveClusterPeerFloorPrice(
    [
      {
        id: 'peer-over-embed',
        price_current: 24_000_000,
        merchants: overEmbedMerchants.array,
      },
      {
        id: 'peer-regular',
        price_current: 20_000_000,
        merchants: { is_official: false },
      },
    ],
    'self'
  );
  assert.deepEqual(overEmbedMerchants.holeProbes, []);
  assert.equal(floor, 20_000_000);
});
