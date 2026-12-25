import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AiReviewAnalyzer,
  ANALYZER_PRESERVED_DETECTORS,
  type ReviewInputItem,
} from '../ai-review-analyzer.js';
import type { RateSupabaseClient } from '../types.js';

interface MockFlagRow {
  review_id: string;
  detector: string;
  verdict: 'authentic' | 'suspicious' | 'fake' | 'unanalyzed';
  flag_category:
    'authentic' | 'low_value_coin_spam' | 'seeding_fake' | 'competitor_sabotage' | 'review_bombing';
  include_in_rating: boolean;
  fake_probability: number;
}

interface RecordedFlagQuery {
  reviewIdsCount: number;
  detectors: string[];
  orders: Array<{ column: string; ascending: boolean }>;
  range: [number, number] | null;
}

function makeReview(index: number): ReviewInputItem {
  return {
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    rating_star: 5,
    comment: `Detailed authentic buyer review #${index + 1}: battery lasts all day and screen is sharp.`,
  };
}

function createPagedFlagsClient(opts: {
  flagRows: MockFlagRow[];
  failOnOffset?: number;
  errorOnOffset?: { message: string; code?: string };
  ignoreRange?: boolean;
  serverMaxRows?: number;
  includeCount?: boolean;
}) {
  const queries: RecordedFlagQuery[] = [];
  const upsertedFlagReviewIds: string[] = [];
  const maxRows = opts.serverMaxRows ?? 1_000;
  const includeCount = opts.includeCount ?? true;

  const client = {
    from(table: string) {
      if (table === 'review_flags') {
        return {
          select(_cols: string, selectOpts?: { count?: string }) {
            let reviewIds: string[] = [];
            let detectors: string[] = [];
            const orders: Array<{ column: string; ascending: boolean }> = [];
            let range: [number, number] | null = null;

            const builder = {
              in(col: string, vals: string[]) {
                if (col === 'review_id') reviewIds = [...vals];
                if (col === 'detector') detectors = [...vals];
                return builder;
              },
              order(col: string, orderOpts?: { ascending?: boolean }) {
                orders.push({ column: col, ascending: orderOpts?.ascending !== false });
                return builder;
              },
              range(from: number, to: number) {
                range = [from, to];
                return builder;
              },
              then(
                resolve: (value: {
                  data: MockFlagRow[] | null;
                  error: { message: string; code?: string } | null;
                  count?: number | null;
                }) => unknown
              ) {
                queries.push({
                  reviewIdsCount: reviewIds.length,
                  detectors: [...detectors],
                  orders: [...orders],
                  range,
                });
                const from = range ? range[0] : 0;
                const to = range ? range[1] : Number.MAX_SAFE_INTEGER;
                if (opts.failOnOffset !== undefined && from === opts.failOnOffset) {
                  return Promise.resolve({
                    data: null,
                    error: opts.errorOnOffset ?? { message: 'flag page read timeout' },
                  }).then(resolve);
                }
                const idSet = new Set(reviewIds);
                const detSet = new Set(detectors);
                const filtered = opts.flagRows.filter(
                  r => idSet.has(r.review_id) && detSet.has(r.detector)
                );
                if (orders.length > 0) {
                  filtered.sort((a, b) => {
                    for (const ord of orders) {
                      const av = String(
                        (a as unknown as Record<string, unknown>)[ord.column] ?? ''
                      );
                      const bv = String(
                        (b as unknown as Record<string, unknown>)[ord.column] ?? ''
                      );
                      if (av !== bv) {
                        const cmp = av < bv ? -1 : 1;
                        return ord.ascending ? cmp : -cmp;
                      }
                    }
                    return 0;
                  });
                }
                const page = opts.ignoreRange
                  ? filtered.slice(0, maxRows)
                  : filtered.slice(from, Math.min(to + 1, from + maxRows));
                const count =
                  includeCount && selectOpts?.count === 'exact' ? filtered.length : null;
                return Promise.resolve({ data: page, error: null, count }).then(resolve);
              },
            };
            return builder;
          },
          async upsert(rows: Array<{ review_id: string }>) {
            for (const row of rows) {
              upsertedFlagReviewIds.push(row.review_id);
            }
            return { error: null };
          },
        };
      }
      if (table === 'reviews') {
        return {
          update() {
            return {
              async eq() {
                return { error: null };
              },
            };
          },
        };
      }
      if (table === 'review_analysis') {
        return {
          async upsert() {
            return { error: null };
          },
        };
      }
      return {
        update() {
          return {
            async eq() {
              return { error: null };
            },
          };
        },
      };
    },
    async rpc() {
      return { data: null, error: null };
    },
  } as unknown as RateSupabaseClient;

  return { client, queries, upsertedFlagReviewIds };
}

test('loadPreservedFlags chunks >150 review IDs to <=100 and paginates >1,000 rows per chunk deterministically (DOS/Rate#4911)', async () => {
  const reviews = Array.from({ length: 240 }, (_, i) => makeReview(i));
  const preservedDetectorA = ANALYZER_PRESERVED_DETECTORS[0]!;
  const preservedDetectorB = ANALYZER_PRESERVED_DETECTORS[1] ?? preservedDetectorA;

  // Build 1,220 rows matching chunk 1 (reviews[0..99]) to span 2 pages (0..999 and 1000..1999),
  // with reviews[99] ONLY appearing in rows past offset 1,000 so truncation would lose it!
  const flagRows: MockFlagRow[] = [];
  for (let i = 0; i < 1_215; i += 1) {
    const revIdx = i % 99; // reviews[0..98]
    flagRows.push({
      review_id: reviews[revIdx]!.id,
      detector: preservedDetectorA,
      verdict: 'fake',
      flag_category: 'seeding_fake',
      include_in_rating: false,
      fake_probability: 0.91,
    });
  }
  // Put reviews[99] at the tail past 1,000 rows, plus a tie-break row on a second detector.
  flagRows.push({
    review_id: reviews[99]!.id,
    detector: preservedDetectorA,
    verdict: 'fake',
    flag_category: 'review_bombing',
    include_in_rating: false,
    fake_probability: 0.95,
  });
  flagRows.push({
    review_id: reviews[99]!.id,
    detector: preservedDetectorB,
    verdict: 'suspicious',
    flag_category: 'competitor_sabotage',
    include_in_rating: false,
    fake_probability: 0.77,
  });
  // Also preserve one review in chunk 2 (index 150) and one in chunk 3 (index 239).
  flagRows.push({
    review_id: reviews[150]!.id,
    detector: preservedDetectorA,
    verdict: 'fake',
    flag_category: 'seeding_fake',
    include_in_rating: false,
    fake_probability: 0.92,
  });
  flagRows.push({
    review_id: reviews[239]!.id,
    detector: preservedDetectorA,
    verdict: 'fake',
    flag_category: 'seeding_fake',
    include_in_rating: false,
    fake_probability: 0.93,
  });

  // Reverse input so the mock proves deterministic (review_id ASC, detector ASC) ordering.
  const { client, queries, upsertedFlagReviewIds } = createPagedFlagsClient({
    flagRows: [...flagRows].reverse(),
  });

  const analyzer = new AiReviewAnalyzer({ apiKey: '' });
  await analyzer.persistAnalysisToSupabase(client, {
    productId: 'prod-4911',
    reviews,
  });

  // Every .in('review_id', ...) call must be <= 100 UUIDs.
  assert.ok(queries.length > 0);
  for (const q of queries) {
    assert.ok(q.reviewIdsCount <= 100, `expected chunk <= 100, got ${q.reviewIdsCount}`);
    assert.deepEqual(q.orders, [
      { column: 'review_id', ascending: true },
      { column: 'detector', ascending: true },
    ]);
    assert.ok(q.range !== null);
  }

  // Chunk 1 (100 IDs) must fetch 2 pages (0..999 and 1000..1999),
  // chunk 2 (100 IDs) 1 page, chunk 3 (40 IDs) 1 page.
  assert.deepEqual(
    queries.map(q => [q.reviewIdsCount, q.range]),
    [
      [100, [0, 999]],
      [100, [1000, 1999]],
      [100, [0, 999]],
      [40, [0, 999]],
    ]
  );

  // Preserved reviews (0..99, 150, 239 = 102 reviews) must NOT be overwritten in review_flags upsert.
  const upsertedSet = new Set(upsertedFlagReviewIds);
  assert.equal(upsertedSet.has(reviews[0]!.id), false);
  assert.equal(
    upsertedSet.has(reviews[99]!.id),
    false,
    'review 99 past row 1,000 must remain preserved'
  );
  assert.equal(upsertedSet.has(reviews[150]!.id), false);
  assert.equal(upsertedSet.has(reviews[239]!.id), false);
  // Non-preserved reviews (240 - 102 = 138) must be upserted.
  assert.equal(upsertedFlagReviewIds.length, 138);
});

test('loadPreservedFlags handles exact 2,000-row chunk boundary and PGRST103 mid-read shrink cleanly', async () => {
  const reviews = [makeReview(0), makeReview(1)];
  const detector = ANALYZER_PRESERVED_DETECTORS[0]!;
  const exactRows: MockFlagRow[] = Array.from({ length: 2_000 }, (_, i) => ({
    review_id: i < 1_999 ? reviews[0]!.id : reviews[1]!.id,
    detector,
    verdict: 'fake',
    flag_category: 'seeding_fake',
    include_in_rating: false,
    fake_probability: 0.9,
  }));

  const exactRun = createPagedFlagsClient({ flagRows: exactRows, includeCount: false });
  const analyzer = new AiReviewAnalyzer({ apiKey: '' });
  await analyzer.persistAnalysisToSupabase(exactRun.client, {
    productId: 'prod-4911-exact',
    reviews,
  });
  assert.deepEqual(
    exactRun.queries.map(q => q.range),
    [
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ]
  );
  assert.equal(
    exactRun.upsertedFlagReviewIds.length,
    0,
    'both reviews preserved across 2,000 rows'
  );

  // PGRST103 on offset > 0 terminates pagination cleanly without throwing.
  const shrinkRun = createPagedFlagsClient({
    flagRows: exactRows.slice(0, 1_000),
    includeCount: false,
    failOnOffset: 1_000,
    errorOnOffset: { code: 'PGRST103', message: 'Requested range not satisfiable' },
  });
  await analyzer.persistAnalysisToSupabase(shrinkRun.client, {
    productId: 'prod-4911-shrink',
    reviews,
  });
  assert.equal(shrinkRun.queries.length, 2);

  // Lowered PostgREST db-max-rows=500 must NOT truncate rows 501+ (both with and without count).
  const max500Rows: MockFlagRow[] = Array.from({ length: 1_250 }, (_, i) => ({
    review_id: i < 1_249 ? reviews[0]!.id : reviews[1]!.id,
    detector,
    verdict: 'fake',
    flag_category: 'seeding_fake',
    include_in_rating: false,
    fake_probability: 0.9,
  }));
  for (const includeCount of [true, false]) {
    const run500 = createPagedFlagsClient({
      flagRows: max500Rows,
      serverMaxRows: 500,
      includeCount,
    });
    await analyzer.persistAnalysisToSupabase(run500.client, {
      productId: 'prod-4911-max500',
      reviews: [reviews[0]!, reviews[1]!, reviews[0]!],
    });
    assert.equal(
      run500.upsertedFlagReviewIds.length,
      0,
      `both reviews must stay preserved under db-max-rows=500 (includeCount=${includeCount})`
    );
    assert.deepEqual(
      run500.queries.map(q => q.range?.[0]),
      includeCount ? [0, 500, 1000] : [0, 500, 1000, 1250]
    );
  }
});

test('loadPreservedFlags throws on PGRST103 at offset 0, resists Object.prototype.code pollution, and handles page 2 errors/overflow', async () => {
  const reviews = [makeReview(0)];
  const detector = ANALYZER_PRESERVED_DETECTORS[0]!;
  const rows: MockFlagRow[] = Array.from({ length: 1_050 }, () => ({
    review_id: reviews[0]!.id,
    detector,
    verdict: 'fake',
    flag_category: 'seeding_fake',
    include_in_rating: false,
    fake_probability: 0.9,
  }));
  const analyzer = new AiReviewAnalyzer({ apiKey: '' });

  // PGRST103 on offset 0 is a genuine error, never a clean empty read.
  const fail416Offset0 = createPagedFlagsClient({
    flagRows: rows,
    failOnOffset: 0,
    errorOnOffset: { code: 'PGRST103', message: 'Requested range not satisfiable' },
  });
  await assert.rejects(
    () =>
      analyzer.persistAnalysisToSupabase(fail416Offset0.client, {
        productId: 'prod-4911-416-offset0',
        reviews,
      }),
    /Failed to read existing review_flags: Requested range not satisfiable/
  );
  assert.equal(fail416Offset0.upsertedFlagReviewIds.length, 0);

  // Inherited Object.prototype.code = 'PGRST103' must never mask a page 2 DB error.
  const proto = Object.prototype as Record<string, unknown>;
  const hadOwnCode = Object.hasOwn(proto, 'code');
  const prevProtoCode = proto.code;
  proto.code = 'PGRST103';
  try {
    const failPage2 = createPagedFlagsClient({
      flagRows: rows,
      includeCount: false,
      failOnOffset: 1_000,
      errorOnOffset: { message: 'page 2 connection reset' },
    });
    await assert.rejects(
      () =>
        analyzer.persistAnalysisToSupabase(failPage2.client, {
          productId: 'prod-4911-err',
          reviews,
        }),
      /Failed to read existing review_flags: page 2 connection reset/
    );
    assert.equal(failPage2.upsertedFlagReviewIds.length, 0);
  } finally {
    if (hadOwnCode) proto.code = prevProtoCode;
    else delete proto.code;
  }

  const infinitePage = createPagedFlagsClient({
    flagRows: rows,
    includeCount: false,
    ignoreRange: true,
  });
  await assert.rejects(
    () =>
      analyzer.persistAnalysisToSupabase(infinitePage.client, {
        productId: 'prod-4911-loop',
        reviews,
      }),
    /exceeded 500 pages/
  );
  assert.equal(infinitePage.upsertedFlagReviewIds.length, 0);
});
