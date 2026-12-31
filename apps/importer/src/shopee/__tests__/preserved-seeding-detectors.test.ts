import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AiReviewAnalyzer,
  ANALYZER_PRESERVED_DETECTORS,
  BURST_AUDITOR_DETECTOR,
  COMMUNITY_REVIEW_DETECTORS,
  CROSS_REVIEW_SEEDING_DETECTOR,
  REVIEW_LAYER1_GATE_DETECTOR,
  type ReviewInputItem,
} from '../ai-review-analyzer.js';
import type { RateSupabaseClient } from '../types.js';

interface StoredFlagRow {
  review_id: string;
  detector: string;
  verdict: 'authentic' | 'suspicious' | 'fake' | 'unanalyzed';
  flag_category:
    | 'authentic'
    | 'low_value_coin_spam'
    | 'seeding_fake'
    | 'competitor_sabotage'
    | 'review_bombing';
  include_in_rating: boolean;
  fake_probability: number;
}

const REVIEWS: ReviewInputItem[] = [
  {
    id: '00000000-0000-4000-8000-000000000101',
    rating_star: 5,
    comment: 'Detailed buyer review #1: battery lasts all day and the screen is sharp.',
  },
  {
    id: '00000000-0000-4000-8000-000000000102',
    rating_star: 5,
    comment: 'Detailed buyer review #2: camera performs well in low light and audio is clear.',
  },
  {
    id: '00000000-0000-4000-8000-000000000103',
    rating_star: 5,
    comment: 'Detailed buyer review #3: solid build quality after two weeks of daily use.',
  },
];

function makeClient(storedFlags: StoredFlagRow[]) {
  const flagReads: Array<{ ids: string[]; detectors: string[] }> = [];
  const upsertedFlags: Array<{ review_id: string; detector: string }> = [];
  const weightUpdates: Array<{ review_id: string; helpfulness_weight: number }> = [];
  const analysisUpserts: Array<{
    total_reviews_analyzed: number;
    authenticity_score: number;
  }> = [];

  const client = {
    from(table: string) {
      if (table === 'review_flags') {
        return {
          select() {
            let ids: string[] = [];
            let detectors: string[] = [];
            const builder = {
              in(col: string, vals: string[]) {
                if (col === 'review_id') ids = [...vals];
                if (col === 'detector') detectors = [...vals];
                return builder;
              },
              order: () => builder,
              range: () => builder,
              then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
                flagReads.push({ ids, detectors });
                const idSet = new Set(ids);
                const detSet = new Set(detectors);
                const rows = storedFlags.filter(
                  r => idSet.has(r.review_id) && detSet.has(r.detector)
                );
                return Promise.resolve({
                  data: rows,
                  error: null,
                  count: rows.length,
                  status: 200,
                }).then(resolve, reject);
              },
            };
            return builder;
          },
          async upsert(rows: Array<{ review_id: string; detector: string }>) {
            upsertedFlags.push(...rows);
            return { data: null, error: null, status: 204 };
          },
        };
      }
      if (table === 'reviews') {
        return {
          update(payload: { helpfulness_weight: number }) {
            return {
              async eq(_col: string, val: string) {
                weightUpdates.push({
                  review_id: val,
                  helpfulness_weight: payload.helpfulness_weight,
                });
                return { data: null, error: null, status: 204 };
              },
            };
          },
        };
      }
      if (table === 'review_analysis') {
        return {
          async upsert(payload: {
            total_reviews_analyzed: number;
            authenticity_score: number;
          }) {
            analysisUpserts.push(payload);
            return { data: null, error: null, status: 204 };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
    async rpc() {
      return { data: null, error: null, status: 204 };
    },
  } as unknown as RateSupabaseClient;

  return { client, flagReads, upsertedFlags, weightUpdates, analysisUpserts };
}

test('ANALYZER_PRESERVED_DETECTORS includes cross_review_seeding_auditor and review_layer1_gate', () => {
  assert.equal(CROSS_REVIEW_SEEDING_DETECTOR, 'cross_review_seeding_auditor');
  assert.equal(REVIEW_LAYER1_GATE_DETECTOR, 'review_layer1_gate');
  assert.ok(ANALYZER_PRESERVED_DETECTORS.includes(BURST_AUDITOR_DETECTOR));
  assert.ok(ANALYZER_PRESERVED_DETECTORS.includes(CROSS_REVIEW_SEEDING_DETECTOR));
  assert.ok(ANALYZER_PRESERVED_DETECTORS.includes(REVIEW_LAYER1_GATE_DETECTOR));
  for (const detector of COMMUNITY_REVIEW_DETECTORS) {
    assert.ok(ANALYZER_PRESERVED_DETECTORS.includes(detector));
  }
});

test('persistAnalysisToSupabase preserves cross_review_seeding_auditor and review_layer1_gate flags and zeroes helpfulness_weight', async () => {
  const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: '' });
  const baselineClient = makeClient([]);
  const baseline = await analyzer.persistAnalysisToSupabase(baselineClient.client, {
    productId: 'prod-baseline',
    reviews: REVIEWS,
  });
  assert.equal(baseline.summary.authentic_review_count, 3);
  assert.equal(baseline.summary.authenticity_score, 100);

  const storedFlags: StoredFlagRow[] = [
    {
      review_id: REVIEWS[0]!.id,
      detector: CROSS_REVIEW_SEEDING_DETECTOR,
      verdict: 'fake',
      flag_category: 'seeding_fake',
      include_in_rating: false,
      fake_probability: 0.92,
    },
    {
      review_id: REVIEWS[1]!.id,
      detector: REVIEW_LAYER1_GATE_DETECTOR,
      verdict: 'suspicious',
      flag_category: 'low_value_coin_spam',
      include_in_rating: false,
      fake_probability: 0.85,
    },
  ];
  const { client, flagReads, upsertedFlags, weightUpdates, analysisUpserts } =
    makeClient(storedFlags);

  const result = await analyzer.persistAnalysisToSupabase(client, {
    productId: 'prod-preserved',
    reviews: REVIEWS,
  });

  assert.ok(flagReads[0]!.detectors.includes(CROSS_REVIEW_SEEDING_DETECTOR));
  assert.ok(flagReads[0]!.detectors.includes(REVIEW_LAYER1_GATE_DETECTOR));

  assert.deepEqual(
    upsertedFlags.map(r => r.review_id),
    [REVIEWS[2]!.id],
    'only the unflagged review may be upserted into review_flags'
  );

  const weightById = new Map(weightUpdates.map(u => [u.review_id, u.helpfulness_weight]));
  assert.equal(weightById.get(REVIEWS[0]!.id), 0);
  assert.equal(weightById.get(REVIEWS[1]!.id), 0);
  assert.ok((weightById.get(REVIEWS[2]!.id) ?? 0) > 0);

  assert.equal(result.summary.total_reviews_analyzed, 3);
  assert.equal(
    result.summary.authentic_review_count,
    baseline.summary.authentic_review_count - 2
  );
  assert.equal(result.summary.breakdown_by_category.seeding_fake, 1);
  assert.equal(result.summary.breakdown_by_category.low_value_coin_spam, 1);
  assert.ok(result.summary.authenticity_score < baseline.summary.authenticity_score);
  assert.equal(analysisUpserts[0]!.authenticity_score, result.summary.authenticity_score);
  assert.equal(analysisUpserts[0]!.total_reviews_analyzed, 3);
});

test('persistAnalysisToSupabase preserves non-fake suspicious cross_review_seeding_auditor flags and skips upsert when all rows are preserved', async () => {
  const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: '' });
  const storedFlags: StoredFlagRow[] = [
    {
      review_id: REVIEWS[0]!.id,
      detector: CROSS_REVIEW_SEEDING_DETECTOR,
      verdict: 'suspicious',
      flag_category: 'competitor_sabotage',
      include_in_rating: false,
      fake_probability: 0.78,
    },
    {
      review_id: REVIEWS[1]!.id,
      detector: REVIEW_LAYER1_GATE_DETECTOR,
      verdict: 'suspicious',
      flag_category: 'low_value_coin_spam',
      include_in_rating: false,
      fake_probability: 0.85,
    },
    {
      review_id: REVIEWS[2]!.id,
      detector: CROSS_REVIEW_SEEDING_DETECTOR,
      verdict: 'fake',
      flag_category: 'seeding_fake',
      include_in_rating: false,
      fake_probability: 0.94,
    },
  ];
  const { client, upsertedFlags, weightUpdates } = makeClient(storedFlags);

  const result = await analyzer.persistAnalysisToSupabase(client, {
    productId: 'prod-all-preserved',
    reviews: REVIEWS,
  });

  assert.equal(upsertedFlags.length, 0, 'no review_flags upsert when all rows are preserved');
  assert.equal(weightUpdates.length, 3);
  for (const update of weightUpdates) {
    assert.equal(update.helpfulness_weight, 0);
  }
  assert.equal(result.summary.authentic_review_count, 0);
  assert.equal(result.summary.breakdown_by_category.competitor_sabotage, 1);
  assert.equal(result.summary.breakdown_by_category.low_value_coin_spam, 1);
  assert.equal(result.summary.breakdown_by_category.seeding_fake, 1);
});
