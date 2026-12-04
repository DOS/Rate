import assert from 'node:assert/strict';
import { getRatingCriteria, reviewValue } from '@repo/shared-data/rules';
import {
  BATCH_ROWS,
  batchValues,
  buildReviewValues,
  canonical,
  changedValues,
  expectedMasterRatings,
  masterRatingMatches,
  parseReviewValuesArgs,
  reviewValueInput,
  runReviewValuesJob,
  storeBatch,
  type MasterRatingRow,
  type ReviewValueWrite,
  type ValueListingRow,
  type ValuePointRow,
  type ValueReviewRow,
} from '../jobs/review-values.js';
import type { RateSupabaseClient } from '../types.js';

const PHONES = 'c0000000-0000-4000-8000-000000000001';
const M1 = 'a0000000-0000-4000-8000-000000000001';
const M2 = 'a0000000-0000-4000-8000-000000000002';
const id = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const review = (
  n: number,
  product_id: string,
  extra: Partial<ValueReviewRow> = {}
): ValueReviewRow => ({
  id: id(n),
  product_id,
  origin: 'crawl',
  reviewer_type: 'user',
  helpfulness_weight: 1,
  rating_star: 4,
  rating_exact: null,
  comment: null,
  verdict: null,
  criteria_ratings: null,
  images: null,
  is_verified_buyer: null,
  upvotes: 0,
  downvotes: 0,
  value_tier: null,
  review_flags: { include_in_rating: true, verdict: 'authentic', flag_category: null },
  ...extra,
});
const line = (
  n: number,
  kind: string,
  body: string,
  criterion_key: string | null = null,
  method = 'writer'
): ValuePointRow => ({
  id: `${id(n)}-${(lineNo += 1)}`,
  review_id: id(n),
  kind,
  body,
  criterion_key,
  method,
});
let lineNo = 0;

const categories = [{ id: PHONES, slug: 'smartphones' }];
const masters = [
  { id: M1, category_id: PHONES },
  { id: M2, category_id: PHONES },
];
const listings: ValueListingRow[] = [
  { id: 'l1', cluster_id: M1, origin: 'crawl' },
  { id: 'l2', cluster_id: M2, origin: 'crawl' },
  { id: 'lseed', cluster_id: M1, origin: 'seed' },
];
const allRated = Object.fromEntries(getRatingCriteria('smartphones').map(c => [c.key, 4]));
const reviews = [
  // A marketplace review: a detailed comment, a photo, the purchase mark, votes.
  review(1, 'l1', {
    rating_star: 5,
    comment:
      'Pin dùng hết một ngày rưỡi, màn hình sáng rõ ngoài nắng, camera chụp đêm ổn, máy không nóng khi chơi game lâu.',
    images: ['https://cf.shopee.vn/file/a.jpg'],
    is_verified_buyer: true,
    upvotes: 9,
    downvotes: 1,
  }),
  // A Rate review (form v2): no comment, its text is the verdict and the lines.
  review(2, 'l1', {
    origin: 'community',
    rating_exact: 4,
    criteria_ratings: allRated,
    verdict: 'Máy mượt, pin dùng hết ngày, đáng tiền trong tầm giá.',
  }),
  // Excluded by the analyzer; not analyzed yet; filler.
  review(3, 'l1', {
    comment: 'Pin trâu, màn đẹp, chụp ảnh nét, dùng mượt mà không lag.',
    review_flags: { include_in_rating: false, verdict: 'suspicious', flag_category: null },
  }),
  review(4, 'l1', { comment: 'Pin trâu, màn đẹp.', review_flags: null }),
  review(5, 'l1', {
    comment: 'Shop giao nhanh, đánh giá để nhận xu nhé.',
    review_flags: {
      include_in_rating: true,
      verdict: 'authentic',
      flag_category: 'low_value_coin_spam',
    },
  }),
  // Seed data is never scored.
  review(6, 'l1', { origin: 'seed', comment: 'Pin trâu.' }),
  // An expert review Rate published, not analyzed yet: it is not gated.
  review(7, 'l2', {
    reviewer_type: 'expert',
    helpfulness_weight: 0,
    comment: 'Đo pin 5000 mAh được 9 giờ màn hình bật.',
    review_flags: { include_in_rating: false, verdict: 'unanalyzed', flag_category: null },
  }),
  review(8, 'l2', { rating_star: 3, comment: 'Ổn.' }),
];
const points = [
  line(2, 'pro', 'Pin dùng cả ngày'),
  line(2, 'con', 'Sạc hơi chậm'),
  line(2, 'pro', 'Chụp đêm rõ nét', 'camera'),
  line(2, 'con', 'Màn hơi tối ngoài nắng', 'display'),
  // An AI line from a marketplace comment earns nothing.
  line(1, 'pro', 'Pin trâu', null, 'ai'),
];

async function run() {
  console.log('🧪 Review values job suite (#1547)');

  // Inputs: gates, depth on the whole text, photo, purchase mark and votes.
  const input = (n: number) =>
    reviewValueInput(
      reviews.find(r => r.id === id(n))!,
      points.filter(p => p.review_id === id(n)),
      'smartphones'
    );
  assert.deepEqual(
    [1, 2, 3, 4, 5, 7, 8].map(n => input(n).gated),
    [false, false, true, true, true, false, false]
  );
  assert.equal(input(1).depth, 'detailed', 'a comment on the product');
  assert.equal(input(7).depth, 'expert_depth', 'a measurement');
  assert.equal(input(2).depth, 'detailed', 'the verdict and the lines are its text');
  assert.equal(input(5).depth, 'filler');
  assert.equal(input(1).hasRealPhoto, true);
  assert.equal(input(1).verifiedPurchase, true);
  assert.equal(
    reviewValueInput({ ...reviews[1]!, is_verified_buyer: true }, [], 'smartphones')
      .verifiedPurchase,
    false,
    "a community review's default purchase mark does not count"
  );
  assert.deepEqual([input(1).helpfulVotes, input(1).unhelpfulVotes], [9, 1]);
  assert.equal(input(1).authorTrust, null);
  assert.equal(input(1).points[0]!.method, 'ai');
  assert.equal(input(2).points.length, 4);

  const values = buildReviewValues({ reviews, points, listings, masters, categories });
  assert.deepEqual(
    [...values.keys()],
    [1, 2, 3, 4, 5, 7, 8].map(id),
    'seed reviews are not scored'
  );
  assert.deepEqual(values.get(id(2)), reviewValue(input(2)));
  assert.equal(values.get(id(2))!.completeness, 30, 'everything but a photo');
  assert.equal(values.get(id(1))!.weightCompleteness, 0, 'a photo without pros and cons');
  assert.equal(values.get(id(3))!.score, 0);
  assert.equal(values.get(id(3))!.tier, null);

  // Only what changed is stored: the number, the breakdown (key order aside) or the tier.
  const v1 = values.get(id(1))!;
  const reordered = Object.fromEntries(Object.entries(v1).reverse());
  const stored = [
    { review_id: id(1), value_score: v1.score, value_breakdown: reordered },
    { review_id: id(8), value_score: values.get(id(8))!.score, value_breakdown: values.get(id(8)) },
    { review_id: id(2), value_score: 1, value_breakdown: values.get(id(2)) },
  ];
  const tiers = new Map<string, string | null>([
    [id(1), v1.tier],
    [id(8), 'excellent'],
  ]);
  assert.deepEqual(
    changedValues(values, stored, tiers).map(r => r.id),
    [2, 3, 4, 5, 7, 8].map(id),
    'review 1 is unchanged; 8 has a drifted tier; 2 a different number'
  );
  // Critical Contract 1 (DOS/Rate#1941): edited_at must be echoed so store_review_values
  // accepts edited reviews and guards against stale concurrent edits.
  const editedAt = '2026-11-29T03:00:00.000Z';
  const editedChanges = changedValues(
    values,
    stored,
    tiers,
    new Map(),
    new Map([
      [id(2), editedAt],
      [id(3), '   '],
    ])
  );
  assert.equal(editedChanges.find(r => r.id === id(2))?.edited_at, editedAt);
  assert.equal(editedChanges.find(r => r.id === id(3))?.edited_at, null);

  // Batches: at most BATCH_ROWS rows, and a byte limit.
  const many: ReviewValueWrite[] = Array.from({ length: BATCH_ROWS * 2 + 1 }, (_, i) => ({
    id: id(i),
    score: v1.score,
    breakdown: v1,
  }));
  assert.deepEqual(
    batchValues(many).map(b => b.length),
    [BATCH_ROWS, BATCH_ROWS, 1]
  );
  const big = {
    ...v1,
    gaps: Array.from({ length: 20_000 }, () => 'photo'),
  } as unknown as typeof v1;
  const heavy = Array.from({ length: 40 }, (_, i) => ({ id: id(i), score: 1, breakdown: big }));
  const heavyBatches = batchValues(heavy);
  assert.ok(heavyBatches.length > 1, 'the byte limit splits a batch');
  assert.ok(
    heavyBatches.every(b => Buffer.byteLength(JSON.stringify(b)) <= 1_500_000),
    'every batch fits the byte limit'
  );

  // The rating a master should have (V5): P2's estimate with P6's weight.
  const rated = expectedMasterRatings({
    reviews: [
      review(11, 'l1', { rating_star: 5, criteria_ratings: { battery: 4 } }),
      review(12, 'l1', { rating_exact: 4, rating_star: 4, criteria_ratings: { battery: 5 } }),
      review(13, 'l1', {
        rating_star: 2,
        helpfulness_weight: 0.4,
        criteria_ratings: { battery: 3, 'Bad Key': 5 },
      }),
      // Not counted: excluded, no flag, an expert, weight 0, seed, a seed listing.
      review(14, 'l1', {
        review_flags: { include_in_rating: false, verdict: 'fake', flag_category: null },
      }),
      review(15, 'l1', { review_flags: null }),
      review(16, 'l1', { reviewer_type: 'expert' }),
      review(17, 'l1', { helpfulness_weight: 0 }),
      review(18, 'l1', { origin: 'seed' }),
      review(19, 'lseed'),
      // A NULL include counts.
      review(20, 'l2', {
        rating_star: 3,
        review_flags: { include_in_rating: null, verdict: null, flag_category: null },
      }),
    ],
    listings,
    values: new Map([[id(11), { weightCompleteness: 35 }]]),
  });
  // M1: weights 1.25, 1, 0.4: (12.6 + 6.25 + 4 + 0.8) / 5.65 = 4.186.
  assert.deepEqual(rated.get(M1), {
    rating_score: 4.186,
    rating_weight_sum: 2.65,
    criteria_scores: {
      // (12.6 + 5 + 5 + 1.2) / 5.65; three writers, shown 2.4.
      battery: { score: 4.212, weight_sum: 2.65, writers: 3 },
    },
  });
  assert.deepEqual(rated.get(M2), { rating_score: 3.9, rating_weight_sum: 1, criteria_scores: {} });
  // D9's threshold on weights that sum to exactly 1.5 (0.7 + 0.35 + 0.45): floating point
  // gives 1.4999999999999998 in this order and would drop the criterion.
  const edge = expectedMasterRatings({
    reviews: [0.7, 0.35, 0.45].map((w, i) =>
      review(30 + i, 'l2', { helpfulness_weight: w, criteria_ratings: { battery: 4 } })
    ),
    listings,
    values: new Map(),
  });
  assert.deepEqual(edge.get(M2)!.criteria_scores, {
    battery: { score: 4.133, weight_sum: 1.5, writers: 3 },
  });
  // Hardening (#1853): NaN / Infinity in criteria_ratings, stars, or weights never reach BigInt,
  // and prototype keys (__proto__, constructor, prototype) are ignored.
  const protoCriteria = JSON.parse(
    '{"__proto__":4,"constructor":4,"prototype":4,"battery":4}'
  ) as Record<string, unknown>;
  const malformedRatings = expectedMasterRatings({
    reviews: [
      review(40, 'l2', {
        rating_star: 5,
        criteria_ratings: {
          ...protoCriteria,
          display: Number.NaN,
          camera: Number.POSITIVE_INFINITY,
          sound: Number.NEGATIVE_INFINITY,
        },
      }),
      review(41, 'l2', {
        rating_star: 4,
        criteria_ratings: { ...protoCriteria, display: Number.NaN },
      }),
      review(42, 'l2', {
        rating_star: Number.NaN,
        criteria_ratings: { ...protoCriteria, display: Number.POSITIVE_INFINITY },
      }),
      review(43, 'l2', { rating_exact: 'NaN', rating_star: 5 }),
      review(44, 'l2', { rating_exact: Number.POSITIVE_INFINITY, rating_star: 5 }),
      review(45, 'l2', { helpfulness_weight: Number.POSITIVE_INFINITY, rating_star: 5 }),
      review(46, 'l2', { helpfulness_weight: 'NaN', rating_star: 5 }),
      review(47, 'l2', { helpfulness_weight: Number.MAX_VALUE, rating_star: 5 }),
    ],
    listings,
    values: new Map(),
  });
  const m2Malformed = malformedRatings.get(M2)!;
  assert.equal(Object.getPrototypeOf(m2Malformed.criteria_scores), Object.prototype);
  assert.equal(Object.hasOwn(m2Malformed.criteria_scores, '__proto__'), false);
  assert.equal(Object.hasOwn(m2Malformed.criteria_scores, 'constructor'), false);
  assert.equal(Object.hasOwn(m2Malformed.criteria_scores, 'prototype'), false);
  assert.deepEqual(Object.keys(m2Malformed.criteria_scores), ['battery']);
  assert.equal(m2Malformed.criteria_scores.battery!.writers, 3);
  assert.equal(
    m2Malformed.rating_weight_sum,
    5,
    'only finite 1..5 star reviews count and huge finite weight clamps cleanly to 3'
  );
  assert.ok(
    !masterRatingMatches(
      {
        id: M2,
        rating_score: 4.134,
        rating_weight_sum: 1.5,
        criteria_scores: edge.get(M2)!.criteria_scores,
      },
      edge.get(M2)
    ),
    'one unit in the last place is stale, as V5 compares exactly'
  );
  assert.ok(
    masterRatingMatches(
      {
        id: M1,
        rating_score: '4.186',
        rating_weight_sum: '2.65',
        criteria_scores: { battery: { score: 4.212, weight_sum: 2.65, writers: 3 } },
      },
      rated.get(M1)
    )
  );
  assert.ok(
    !masterRatingMatches(
      { id: M1, rating_score: 4.186, rating_weight_sum: 2.65, criteria_scores: {} },
      rated.get(M1)
    ),
    'a missing criterion is stale'
  );
  assert.ok(
    !masterRatingMatches(
      { id: M2, rating_score: 3.95, rating_weight_sum: 1, criteria_scores: {} },
      rated.get(M2)
    )
  );
  assert.ok(
    masterRatingMatches(
      { id: M2, rating_score: null, rating_weight_sum: 0, criteria_scores: {} },
      undefined
    ),
    'a master with nothing counted has no rating'
  );

  // Hardening (#2739): masterRatingMatches rejects malformed rows, array criteria_scores,
  // nested arrays, and inherited Object.prototype properties.
  assert.equal(
    masterRatingMatches(null as unknown as MasterRatingRow, undefined),
    false,
    'null master row is rejected'
  );
  assert.equal(
    masterRatingMatches([] as unknown as MasterRatingRow, undefined),
    false,
    'array master row is rejected'
  );
  assert.equal(
    masterRatingMatches(
      { id: M2, rating_score: null, rating_weight_sum: 0, criteria_scores: [] },
      undefined
    ),
    false,
    'empty array criteria_scores is rejected'
  );
  assert.equal(
    masterRatingMatches(
      {
        id: M1,
        rating_score: 4.186,
        rating_weight_sum: 2.65,
        criteria_scores: [{ score: 4.212, weight_sum: 2.65, writers: 3 }],
      },
      rated.get(M1)
    ),
    false,
    'non-empty array criteria_scores is rejected'
  );
  assert.equal(
    masterRatingMatches(
      {
        id: M1,
        rating_score: 4.186,
        rating_weight_sum: 2.65,
        criteria_scores: { battery: [4.212, 2.65, 3] },
      },
      rated.get(M1)
    ),
    false,
    'nested array entry inside criteria_scores is rejected'
  );
  assert.equal(
    masterRatingMatches(
      {
        id: M1,
        rating_score: 4.186,
        rating_weight_sum: 2.65,
        criteria_scores: {
          battery: { score: 4.2124, weight_sum: 2.654, writers: 3 },
        },
      },
      rated.get(M1)
    ),
    true,
    'valid tolerance rounding keeps parity (3 decimals for score, 2 for weight_sum)'
  );
  assert.equal(
    masterRatingMatches(
      {
        id: M1,
        rating_score: 4.186,
        rating_weight_sum: 2.65,
        criteria_scores: {
          battery: { score: 4.212, weight_sum: 2.65, writers: 3 },
          display: { score: 4, weight_sum: 2, writers: 3 },
        },
      },
      rated.get(M1)
    ),
    false,
    'extra key in criteria_scores does not match'
  );

  const protoRecord = Object.prototype as Record<string, unknown>;
  try {
    protoRecord.display = { score: 4.212, weight_sum: 2.65, writers: 3 };
    protoRecord.score = 4.212;
    protoRecord.weight_sum = 2.65;
    protoRecord.writers = 3;
    protoRecord.rating_score = 4.186;
    protoRecord.rating_weight_sum = 2.65;
    protoRecord.criteria_scores = { battery: { score: 4.212, weight_sum: 2.65, writers: 3 } };

    assert.equal(
      masterRatingMatches(
        { id: M1, rating_score: 4.186, rating_weight_sum: 2.65, criteria_scores: {} },
        {
          rating_score: 4.186,
          rating_weight_sum: 2.65,
          criteria_scores: { display: { score: 4.212, weight_sum: 2.65, writers: 3 } },
        }
      ),
      false,
      'inherited Object.prototype criterion key is ignored'
    );
    assert.equal(
      masterRatingMatches(
        { id: M1, rating_score: 4.186, rating_weight_sum: 2.65, criteria_scores: { battery: {} } },
        rated.get(M1)
      ),
      false,
      'inherited Object.prototype score, weight_sum, and writers are ignored'
    );
    assert.equal(
      masterRatingMatches({ id: M1 } as unknown as MasterRatingRow, rated.get(M1)),
      false,
      'inherited Object.prototype rating fields on row are ignored'
    );
  } finally {
    delete protoRecord.display;
    delete protoRecord.score;
    delete protoRecord.weight_sum;
    delete protoRecord.writers;
    delete protoRecord.rating_score;
    delete protoRecord.rating_weight_sum;
    delete protoRecord.criteria_scores;
  }

  // canonical handles circular objects/arrays, sibling shared refs, and depth > 16 (#2739).
  const circularObj: Record<string, unknown> = { a: 1 };
  circularObj.self = circularObj;
  assert.equal(canonical(circularObj), '{"a":1,"self":"[Circular]"}');

  const circularArr: unknown[] = [1];
  circularArr.push(circularArr);
  assert.equal(canonical(circularArr), '[1,"[Circular]"]');

  const sharedSibling = { b: 2, a: 1 };
  assert.equal(
    canonical({ first: sharedSibling, second: sharedSibling }),
    '{"first":{"a":1,"b":2},"second":{"a":1,"b":2}}',
    'sibling shared references remain canonical'
  );

  let deepNested: unknown = 'leaf';
  for (let i = 0; i < 18; i += 1) deepNested = { child: deepNested };
  assert.ok(canonical(deepNested).includes('"[DepthLimit]"'), 'depth > 16 returns DepthLimit');

  const circularChanged = changedValues(
    new Map([[id(1), v1]]),
    [{ review_id: id(1), value_score: v1.score, value_breakdown: circularObj }],
    new Map([[id(1), v1.tier]])
  );
  assert.deepEqual(
    circularChanged.map(r => r.id),
    [id(1)],
    'changedValues handles circular stored value_breakdown without throwing'
  );

  // A deadlock is retried; a refusal stops the run.
  let calls = 0;
  const flaky = {
    rpc: () => {
      calls += 1;
      return Promise.resolve(
        calls === 1
          ? { data: null, error: { code: '40P01', message: 'deadlock detected' } }
          : { data: 1, error: null }
      );
    },
  } as unknown as RateSupabaseClient;
  assert.equal(await storeBatch(flaky, many.slice(0, 1), async () => {}), 1);
  assert.equal(calls, 2);
  const refusing = {
    rpc: () =>
      Promise.resolve({
        data: null,
        error: { code: '22023', message: 'row 0 has values out of range' },
      }),
  } as unknown as RateSupabaseClient;
  await assert.rejects(
    storeBatch(refusing, many.slice(0, 1), async () => {}),
    /22023/
  );
  let deadlocks = 0;
  const stuck = {
    rpc: () => {
      deadlocks += 1;
      return Promise.resolve({
        data: null,
        error: { code: '40P01', message: 'deadlock detected' },
      });
    },
  } as unknown as RateSupabaseClient;
  await assert.rejects(
    storeBatch(stuck, many.slice(0, 1), async () => {}),
    /40P01/
  );
  assert.equal(deadlocks, 4, 'four attempts, then the run stops');

  // Item scope (#2118): a master with an Item is rated as rate.master_rating_extras
  // rates it, on every crawled listing of the Item and the Item's own community
  // reviews; a master without an Item stays on its cluster.
  const ITEM = 'e0000000-0000-4000-8000-000000000001';
  const MA = 'a0000000-0000-4000-8000-0000000000a1';
  const MB = 'a0000000-0000-4000-8000-0000000000b1';
  const MC = 'a0000000-0000-4000-8000-0000000000c1';
  const itemListings: ValueListingRow[] = [
    { id: 'la', cluster_id: MA, origin: 'crawl', item_id: ITEM },
    { id: 'lb', cluster_id: MB, origin: 'crawl', item_id: ITEM },
    { id: 'lc', cluster_id: MC, origin: 'crawl', item_id: null },
    { id: 'lseedItem', cluster_id: MA, origin: 'seed', item_id: ITEM },
  ];
  const masterItems = new Map<string, string | null>([
    [MA, ITEM],
    [MB, ITEM],
    [MC, null],
  ]);
  const siblingReviews = [
    review(60, 'la', { rating_star: 5, criteria_ratings: { battery: 4 } }),
    review(61, 'lb', { rating_star: 3, criteria_ratings: { battery: 4 } }),
    review(62, 'lc', { rating_star: 4 }),
    review(63, 'lseedItem', { rating_star: 1 }),
  ];
  const direct = (n: number, extra: Partial<ValueReviewRow> = {}): ValueReviewRow =>
    review(n, 'unused', {
      product_id: null,
      item_id: ITEM,
      origin: 'community',
      rating_exact: 2,
      rating_star: 2,
      criteria_ratings: { battery: 4 },
      ...extra,
    });

  // No item-direct review: both variants share the siblings' reviews, whichever
  // variant a review sits on; the master without an Item keeps its own cluster.
  const shared = expectedMasterRatings({
    reviews: siblingReviews,
    listings: itemListings,
    values: new Map(),
    masterItems,
  });
  // (12.6 + 5 + 3) / 5 = 4.12; two writers on battery, so no criterion shows.
  const itemRating = { rating_score: 4.12, rating_weight_sum: 2, criteria_scores: {} };
  assert.deepEqual(shared.get(MA), itemRating);
  assert.deepEqual(shared.get(MB), itemRating);
  // (12.6 + 4) / 4 = 4.15
  assert.deepEqual(shared.get(MC), {
    rating_score: 4.15,
    rating_weight_sum: 1,
    criteria_scores: {},
  });
  // The cluster scope alone (what the check did before) would give 4.4 and 3.9.
  const clusterOnly = expectedMasterRatings({
    reviews: siblingReviews,
    listings: itemListings,
    values: new Map(),
  });
  assert.equal(clusterOnly.get(MA)!.rating_score, 4.4);
  assert.equal(clusterOnly.get(MB)!.rating_score, 3.9);

  // Item-direct reviews: community, no listing, item_id set. Crawl ones, other
  // Items', excluded ones and non-users do not count.
  const withDirect = expectedMasterRatings({
    reviews: [
      ...siblingReviews,
      direct(64),
      direct(65, { origin: 'crawl', rating_exact: 1, rating_star: 1 }),
      direct(66, { item_id: 'e0000000-0000-4000-8000-000000000002', rating_exact: 1 }),
      direct(67, {
        rating_exact: 1,
        review_flags: { include_in_rating: false, verdict: 'fake', flag_category: null },
      }),
      direct(68, { rating_exact: 1, reviewer_type: 'expert' }),
    ],
    listings: itemListings,
    values: new Map(),
    masterItems,
  });
  // (12.6 + 5 + 3 + 2) / 6 = 3.767; battery has 3 writers and shows 3: (12.6 + 12) / 6 = 4.1.
  const directRating = {
    rating_score: 3.767,
    rating_weight_sum: 3,
    criteria_scores: { battery: { score: 4.1, weight_sum: 3, writers: 3 } },
  };
  assert.deepEqual(withDirect.get(MA), directRating);
  assert.deepEqual(withDirect.get(MB), directRating);
  assert.deepEqual(withDirect.get(MC), shared.get(MC), 'the Item does not reach other masters');
  // A variant with no listing review of its own still takes the Item's rating.
  const siblingless = expectedMasterRatings({
    reviews: [direct(69)],
    listings: itemListings,
    values: new Map(),
    masterItems,
  });
  assert.deepEqual(
    [...siblingless.keys()].sort(),
    [MA, MB],
    'masters of the Item expect a rating from its direct review'
  );

  // The job: stored ratings that equal the Item's rating are not stale, and a
  // wrong one is, whole run or one master.
  const itemMasterRow = (masterId: string, itemId: string | null, rating: object) => ({
    id: masterId,
    category_id: PHONES,
    item_id: itemId,
    ...rating,
  });
  const itemFakeSeed = (mc: object) => ({
    reviews: [...siblingReviews, direct(64)],
    review_points: [],
    review_values: [],
    products: itemListings,
    master_products: [
      itemMasterRow(MA, ITEM, directRating),
      itemMasterRow(MB, ITEM, directRating),
      itemMasterRow(MC, null, mc),
    ],
    categories,
  });
  const mcRating = { rating_score: 4.15, rating_weight_sum: 1, criteria_scores: {} };
  const itemFake = fakeSupabase(itemFakeSeed(mcRating));
  const itemRun = await runReviewValuesJob(itemFake.client);
  assert.deepEqual(itemRun.staleMasters, [], 'Item masters equal the DB function: 0 stale');
  assert.equal(itemRun.masters, 3);
  const itemOne = await runReviewValuesJob(itemFake.client, { masterId: MA });
  assert.deepEqual(itemOne.staleMasters, [], 'one Item master is read with its siblings');
  const staleFake = fakeSupabase({
    ...itemFakeSeed(mcRating),
    master_products: [
      itemMasterRow(MA, ITEM, directRating),
      // MB still holds its cluster-only rating, MC a wrong one.
      itemMasterRow(MB, ITEM, { rating_score: 3.9, rating_weight_sum: 1, criteria_scores: {} }),
      itemMasterRow(MC, null, { rating_score: 4.4, rating_weight_sum: 1, criteria_scores: {} }),
    ],
  });
  assert.deepEqual((await runReviewValuesJob(staleFake.client)).staleMasters, [MB, MC]);
  assert.deepEqual((await runReviewValuesJob(staleFake.client, { masterId: MB })).staleMasters, [
    MB,
  ]);
  // A sibling variant with no review and no listing review of its own is checked too.
  const quietSibling = fakeSupabase({
    ...itemFakeSeed(mcRating),
    products: itemListings.filter(l => l.id !== 'lb'),
    reviews: [siblingReviews[0]!, direct(64)],
    master_products: [
      itemMasterRow(MA, ITEM, { rating_score: 3.92, rating_weight_sum: 2, criteria_scores: {} }),
      itemMasterRow(MB, ITEM, { rating_score: null, rating_weight_sum: 0, criteria_scores: {} }),
    ],
  });
  // (12.6 + 5 + 2) / 5 = 3.92 for MA and MB alike: only MB's empty row is stale.
  assert.deepEqual((await runReviewValuesJob(quietSibling.client)).staleMasters, [MB]);

  // An Item reached only through listings (#2144): its reviewed listing has no
  // cluster_id, so no master of the Item is in the cluster listings; the master
  // is still checked.
  const ITEM2 = 'e0000000-0000-4000-8000-000000000002';
  const MD = 'a0000000-0000-4000-8000-0000000000d1';
  const loneSeed = (stored: object) => ({
    reviews: [review(70, 'lone', { rating_star: 5 })],
    review_points: [],
    review_values: [],
    products: [{ id: 'lone', cluster_id: null, origin: 'crawl', item_id: ITEM2 }],
    master_products: [itemMasterRow(MD, ITEM2, stored)],
    categories,
  });
  // (12.6 + 5) / 4 = 4.4
  const loneRating = { rating_score: 4.4, rating_weight_sum: 1, criteria_scores: {} };
  const loneOk = await runReviewValuesJob(fakeSupabase(loneSeed(loneRating)).client);
  assert.deepEqual(loneOk.staleMasters, []);
  assert.equal(
    loneOk.masters,
    1,
    'the master of an Item reached only through a listing is checked'
  );
  const loneBad = await runReviewValuesJob(
    fakeSupabase(loneSeed({ rating_score: null, rating_weight_sum: 0, criteria_scores: {} })).client
  );
  assert.deepEqual(loneBad.staleMasters, [MD], 'and a wrong stored rating there is reported');

  // The job against a fake client.
  const fake = fakeSupabase({
    reviews,
    review_points: points,
    review_values: [],
    products: listings,
    master_products: masters.map(m => ({
      ...m,
      rating_score: null,
      rating_weight_sum: 0,
      criteria_scores: {},
    })),
    categories,
  });
  // The masters as P2 and P6 rate them once the values are stored, except M2,
  // which another transaction held during its refresh.
  const after = expectedMasterRatings({ reviews, listings, values });
  fake.onStore = () => {
    const m1 = fake.tables.master_products!.find(r => r.id === M1)!;
    Object.assign(m1, after.get(M1));
  };

  const dry = await runReviewValuesJob(fake.client);
  assert.equal(dry.apply, false);
  assert.equal(dry.reviews, 7);
  assert.equal(dry.changed, 7);
  assert.equal(fake.stores.length, 0, 'a dry run stores nothing');
  assert.deepEqual(dry.staleMasters, [M1, M2], 'the baseline differs before any value is stored');

  const applied = await runReviewValuesJob(fake.client, { apply: true });
  assert.equal(applied.stored, 7);
  assert.equal(fake.stores.length, 1);
  assert.deepEqual(
    fake.stores[0]!.map(r => r.id),
    [1, 2, 3, 4, 5, 7, 8].map(id),
    'one batch, by master then review id'
  );
  assert.deepEqual(applied.staleMasters, [M2], 'M2 is reported after a fresh read');
  assert.equal(
    fake.tables.reviews!.find(r => r.id === id(2))!.value_tier,
    values.get(id(2))!.tier,
    'the tier is public'
  );

  const again = await runReviewValuesJob(fake.client, { apply: true });
  assert.equal(again.changed, 0, 'a second run stores nothing');
  assert.equal(fake.stores.length, 1);

  // Edited community review (#1941): runReviewValuesJob selects edited_at and echoes it.
  const editedReviewTs = '2026-11-29T04:15:00.000Z';
  const editedReviews = [
    review(101, 'l1', {
      origin: 'community',
      rating_exact: 4.5,
      criteria_ratings: allRated,
      verdict: 'Pin ổn định sau bản cập nhật mới, dùng cả ngày thoải mái.',
      edited_at: editedReviewTs,
    }),
  ];
  const editedFake = fakeSupabase({
    reviews: editedReviews,
    review_points: [],
    review_values: [],
    products: listings,
    master_products: masters.map(m => ({
      ...m,
      rating_score: null,
      rating_weight_sum: 0,
      criteria_scores: {},
    })),
    categories,
  });
  const editedApplied = await runReviewValuesJob(editedFake.client, { apply: true, masterId: M1 });
  assert.equal(editedApplied.stored, 1);
  assert.equal(editedFake.stores[0]?.[0]?.edited_at, editedReviewTs);

  // One master only.
  const one = fakeSupabase({
    reviews,
    review_points: points,
    review_values: [],
    products: listings,
    master_products: masters.map(m => ({
      ...m,
      rating_score: null,
      rating_weight_sum: 0,
      criteria_scores: {},
    })),
    categories,
  });
  const single = await runReviewValuesJob(one.client, { apply: true, masterId: M2 });
  assert.equal(single.reviews, 2);
  assert.deepEqual(
    one.stores[0]!.map(r => r.id),
    [7, 8].map(id)
  );
  await assert.rejects(runReviewValuesJob(one.client, { masterId: 'not-a-uuid' }), /UUID/);
  await assert.rejects(runReviewValuesJob(one.client, { masterId: '' }), /UUID/);

  // CLI flag parsing: supports --master <uuid> and --master=<uuid>, fails closed on invalid/unknown (#1665).
  assert.deepEqual(parseReviewValuesArgs([]), { apply: false, masterId: null });
  assert.deepEqual(parseReviewValuesArgs(['--apply', `--master=${M2.toUpperCase()}`]), {
    apply: true,
    masterId: M2,
  });
  assert.deepEqual(parseReviewValuesArgs(['--master', M1]), { apply: false, masterId: M1 });
  for (const badArgv of [
    ['--master'],
    ['--master='],
    ['--master', '--apply'],
    ['--master=not-a-uuid'],
    ['--master', M1, '--master', M2],
    ['--apply', '--apply'],
    ['--unknown-flag'],
  ]) {
    assert.throws(
      () => parseReviewValuesArgs(badArgv),
      /UUID|repeated|Unknown CLI argument/,
      `expected fail-closed throw for ${JSON.stringify(badArgv)}`
    );
  }

  // A big master: 2500 reviews with 2 lines each, read past PostgREST's 1000-row pages,
  // both for the whole table and for one master.
  const crowd = Array.from({ length: 2500 }, (_, i) =>
    review(1000 + i, 'l2', { comment: 'Pin trâu, màn hình đẹp, chụp ảnh nét.' })
  );
  const crowdLines = crowd.flatMap(r => [
    {
      id: `${r.id}-a`,
      review_id: r.id,
      kind: 'pro',
      body: 'Pin dùng cả ngày',
      criterion_key: null,
      method: 'writer',
    },
    {
      id: `${r.id}-b`,
      review_id: r.id,
      kind: 'con',
      body: 'Sạc hơi chậm',
      criterion_key: null,
      method: 'writer',
    },
  ]);
  for (const masterId of [null, M2]) {
    const bigFake = fakeSupabase({
      reviews: crowd,
      review_points: crowdLines,
      review_values: [],
      products: listings,
      master_products: masters.map(m => ({
        ...m,
        rating_score: null,
        rating_weight_sum: 0,
        criteria_scores: {},
      })),
      categories,
    });
    const big = await runReviewValuesJob(bigFake.client, { apply: true, masterId });
    assert.equal(big.reviews, 2500, `every review read (${masterId ?? 'all'})`);
    assert.equal(bigFake.tables.review_values!.length, 2500);
    assert.deepEqual(
      bigFake.stores.map(b => b.length),
      [500, 500, 500, 500, 500]
    );
    assert.ok(
      bigFake.stores.every(b => b.every(r => r.breakdown.gaps.includes('criteria'))),
      'the lines were read: no review misses its pros and cons'
    );
    assert.ok(
      bigFake.stores.flat().every(r => !r.breakdown.gaps.includes('pros_cons')),
      'every review has its lines'
    );
  }

  // Criteria versioning (#2105): reviewValueInput and runReviewValuesJob honor
  // criteria_version for pre-v7/v8 categories alongside v7/v8 reviews.
  const TVS_CAT = 'c0000000-0000-4000-8000-000000000011';
  const MON_CAT = 'c0000000-0000-4000-8000-000000000012';
  const CARD_CAT = 'c0000000-0000-4000-8000-000000000013';
  const REST_CAT = 'c0000000-0000-4000-8000-000000000014';
  const versionCats = [
    { id: TVS_CAT, slug: 'tvs' },
    { id: MON_CAT, slug: 'monitors' },
    { id: CARD_CAT, slug: 'credit-cards' },
    { id: REST_CAT, slug: 'restaurants' },
  ];
  const versionMasters = [
    { id: 'a0000000-0000-4000-8000-000000000011', category_id: TVS_CAT },
    { id: 'a0000000-0000-4000-8000-000000000012', category_id: MON_CAT },
    { id: 'a0000000-0000-4000-8000-000000000013', category_id: CARD_CAT },
    { id: 'a0000000-0000-4000-8000-000000000014', category_id: REST_CAT },
  ];
  const versionListings: ValueListingRow[] = [
    { id: 'l-tv', cluster_id: versionMasters[0]!.id, origin: 'crawl' },
    { id: 'l-mon', cluster_id: versionMasters[1]!.id, origin: 'crawl' },
    { id: 'l-card', cluster_id: versionMasters[2]!.id, origin: 'crawl' },
    { id: 'l-rest', cluster_id: versionMasters[3]!.id, origin: 'crawl' },
  ];
  const ratingsFor = (slug: string, version?: number | null) =>
    Object.fromEntries(getRatingCriteria(slug, version).map(c => [c.key, 4]));
  const versionReviews: ValueReviewRow[] = [
    review(901, 'l-tv', {
      origin: 'community',
      criteria_version: 2,
      criteria_ratings: ratingsFor('tvs', 2),
      verdict: 'Màn hình đẹp, âm thanh rõ, đáng tiền.',
      images: ['https://cf.shopee.vn/file/tv2.jpg'],
    }),
    review(902, 'l-mon', {
      origin: 'community',
      criteria_version: 6,
      criteria_ratings: ratingsFor('monitors', 6),
      verdict: 'Hiển thị sắc nét, tần số quét mượt.',
      images: ['https://cf.shopee.vn/file/mon6.jpg'],
    }),
    review(903, 'l-card', {
      origin: 'community',
      criteria_version: 5,
      criteria_ratings: ratingsFor('credit-cards', 5),
      verdict: 'App ngân hàng mượt, duyệt thẻ nhanh, hoàn tiền siêu thị tốt.',
      images: ['https://cf.shopee.vn/file/card5.jpg'],
    }),
    review(904, 'l-mon', {
      origin: 'community',
      criteria_version: 7,
      criteria_ratings: ratingsFor('monitors', 7),
      verdict: 'Màn hình màu sắc chuẩn, độ sáng cao.',
      images: ['https://cf.shopee.vn/file/mon7.jpg'],
    }),
    review(905, 'l-rest', {
      origin: 'community',
      criteria_version: 3,
      criteria_ratings: ratingsFor('restaurants', 3),
      verdict: 'Món ăn ngon, giá hợp lý, không gian thiết kế sạch sẽ.',
      images: ['https://cf.shopee.vn/file/rest3.jpg'],
    }),
  ];
  const versionPoints: ValuePointRow[] = [
    line(901, 'pro', 'Màn hình sắc nét vượt trội'),
    line(901, 'con', 'Loa tích hợp hơi nhỏ'),
    line(901, 'pro', 'Độ phân giải 4K rất nét', 'display'),
    line(901, 'con', 'Hệ điều hành đôi lúc hơi chậm', 'software'),
    line(902, 'pro', 'Tấm nền hiển thị sắc nét'),
    line(902, 'con', 'Chân đế chiếm diện tích bàn'),
    line(902, 'pro', 'Tấm nền IPS góc nhìn rộng', 'display'),
    line(902, 'con', 'Phản hồi chuyển động hơi chậm', 'performance'),
    line(903, 'pro', 'Mở thẻ online rất nhanh gọn'),
    line(903, 'con', 'Phí thường niên hơi cao'),
    line(903, 'pro', 'Duyệt hồ sơ trong 24 giờ', 'speed'),
    line(903, 'con', 'Chi phí duy trì khá cao', 'price'),
    line(904, 'pro', 'Độ phủ màu sRGB rất chuẩn'),
    line(904, 'con', 'Cổng kết nối phía sau hơi ít'),
    line(904, 'pro', 'Màu sắc trung thực khi chỉnh ảnh', 'color'),
    line(904, 'con', 'Độ sáng HDR ở mức trung bình', 'brightness'),
    line(905, 'pro', 'Đồ ăn tươi ngon, lên món nhanh'),
    line(905, 'con', 'Chỗ đậu xe hơi chật vào cuối tuần'),
    line(905, 'pro', 'Món ăn nêm nếm vừa miệng', 'food_quality'),
    line(905, 'con', 'Giá cả hơi cao hơn mặt bằng chung', 'price'),
  ];
  assert.equal(reviewValueInput(versionReviews[0]!, [], 'tvs').criteriaVersion, 2);
  assert.equal(
    reviewValueInput({ ...versionReviews[0]!, criteria_version: undefined }, [], 'tvs')
      .criteriaVersion,
    null
  );
  const versionedValues = buildReviewValues({
    reviews: versionReviews,
    points: versionPoints,
    listings: versionListings,
    masters: versionMasters,
    categories: versionCats,
  });
  for (const r of versionReviews) {
    const scored = versionedValues.get(r.id)!;
    assert.equal(scored.completeness, 35, `review ${r.id} keeps full completeness`);
    assert.equal(scored.tier, 'complete', `review ${r.id} stays complete tier`);
  }
  const versionedFake = fakeSupabase({
    reviews: versionReviews,
    review_points: versionPoints,
    review_values: [],
    products: versionListings,
    master_products: versionMasters.map(m => ({
      ...m,
      rating_score: null,
      rating_weight_sum: 0,
      criteria_scores: {},
    })),
    categories: versionCats,
  });
  let selectedReviewColumns = '';
  const origFrom = versionedFake.client.from.bind(versionedFake.client);
  (versionedFake.client as unknown as { from: (t: string) => unknown }).from = (table: string) => {
    const q = origFrom(table) as { select: (cols: string) => unknown };
    const origSelect = q.select.bind(q);
    q.select = (cols: string) => {
      if (table === 'reviews' && !selectedReviewColumns) selectedReviewColumns = cols;
      return origSelect(cols);
    };
    return q;
  };
  const versionedJob = await runReviewValuesJob(versionedFake.client, { apply: true });
  assert.equal(versionedJob.stored, versionReviews.length);
  assert.match(selectedReviewColumns, /\bcriteria_version\b/);
  assert.ok(
    versionedFake.tables.review_values!.every(
      row =>
        Number(row.value_score) >= 50 &&
        (row.value_breakdown as { completeness: number }).completeness === 35
    )
  );

  console.log(
    '  ✅ inputs, changed values, batches, deadlock retry, V5 check, dry run and apply verified'
  );
}

type Row = Record<string, unknown>;

/**
 * A tiny stand-in for the Supabase query builder (select, in, gt, order and
 * limit, at most 1000 rows a read as PostgREST) and the writer RPC, which upserts rate.review_values and sets the
 * public tier as rate.store_review_values does.
 */
function fakeSupabase(seed: Record<string, readonly object[]>) {
  const tables: Record<string, Row[]> = Object.fromEntries(
    Object.entries(seed).map(([name, rows]) => [name, rows.map(r => ({ ...(r as Row) }))])
  );
  const stores: ReviewValueWrite[][] = [];
  const reads: string[] = [];
  const state: { onStore: (() => void) | null } = { onStore: null };
  const copy = (row: Row): Row => ({ ...row });
  const query = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    const builder = {
      select: () => builder,
      order: (key: string) => {
        rows.sort((a, b) => (String(a[key]) < String(b[key]) ? -1 : 1));
        return builder;
      },
      in: (column: string, values: unknown[]) => {
        rows = rows.filter(r => values.includes(r[column]));
        return builder;
      },
      is: (column: string, value: null) => {
        rows = rows.filter(r => (r[column] ?? null) === value);
        return builder;
      },
      gt: (column: string, value: string) => {
        rows = rows.filter(r => String(r[column]) > value);
        return builder;
      },
      // PostgREST returns at most 1000 rows, whatever the limit.
      limit: (n: number) => {
        reads.push(table);
        return Promise.resolve({ data: rows.slice(0, Math.min(n, 1000)).map(copy), error: null });
      },
    };
    return builder;
  };
  const client = {
    from: (table: string) => query(table),
    rpc: (name: string, args: { p_values: ReviewValueWrite[] }) => {
      assert.equal(name, 'store_review_values');
      stores.push(args.p_values);
      let changed = 0;
      for (const row of JSON.parse(JSON.stringify(args.p_values)) as ReviewValueWrite[]) {
        const target = tables.reviews!.find(r => r.id === row.id);
        // Simulate rate.store_review_values edited_at optimistic guard (#1941).
        if (target && (target.edited_at ?? null) !== (row.edited_at ?? null)) {
          continue;
        }
        const values = tables.review_values!;
        const old = values.find(v => v.review_id === row.id);
        if (old) {
          old.value_score = row.score;
          old.value_breakdown = row.breakdown;
        } else {
          values.push({
            review_id: row.id,
            value_score: row.score,
            value_breakdown: row.breakdown,
          });
        }
        changed += 1;
        if (target) target.value_tier = row.breakdown.tier;
      }
      state.onStore?.();
      return Promise.resolve({ data: changed, error: null });
    },
  };
  return {
    client: client as unknown as RateSupabaseClient,
    tables,
    stores,
    reads,
    set onStore(fn: () => void) {
      state.onStore = fn;
    },
  };
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
