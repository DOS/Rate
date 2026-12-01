import assert from 'node:assert/strict';
import {
  buildProductPoints,
  hideAiLinesFrom,
  parseProductPointsArgs,
  reviewPointWeight,
  runProductPointsJob,
  type PointReviewRow,
  type ReviewPointRow,
} from '../jobs/product-points.js';
import type { RateSupabaseClient } from '../types.js';

const NOW = new Date('2026-11-01T00:00:00Z');
const PHONES = 'c0000000-0000-4000-8000-000000000001';
const BUDS = 'c0000000-0000-4000-8000-000000000002';
const PHONE = 'a0000000-0000-4000-8000-000000000001';
const EARBUD = 'a0000000-0000-4000-8000-000000000002';
const QUIET = 'a0000000-0000-4000-8000-000000000003';

const review = (
  id: string,
  product_id: string,
  extra: Partial<PointReviewRow> = {}
): PointReviewRow => ({
  id,
  product_id,
  origin: 'crawl',
  reviewer_type: 'user',
  helpfulness_weight: 1,
  created_at: '2026-11-01T00:00:00Z',
  platform_created_at: null,
  review_flags: { include_in_rating: true, verdict: 'authentic' },
  ...extra,
});
let lineNo = 0;
const point = (
  review_id: string,
  kind: string,
  body: string,
  criterion_key: string | null = null
): ReviewPointRow => {
  lineNo += 1;
  return { id: `p${String(lineNo).padStart(3, '0')}`, review_id, kind, body, criterion_key };
};

const categories = [
  { id: PHONES, slug: 'smartphones' },
  { id: BUDS, slug: 'earbuds' },
];
const masters = [
  { id: PHONE, category_id: PHONES },
  { id: EARBUD, category_id: BUDS },
  { id: QUIET, category_id: PHONES },
];
const listings = [
  { id: 'l-phone', cluster_id: PHONE, origin: 'crawl' },
  { id: 'l-buds', cluster_id: EARBUD, origin: 'crawl' },
  { id: 'l-quiet', cluster_id: QUIET, origin: 'crawl' },
  // A fabricated listing of the phone: its reviews never count.
  { id: 'l-seed', cluster_id: PHONE, origin: 'seed' },
];
const reviews = [
  review('r1', 'l-phone'),
  review('r2', 'l-phone', { helpfulness_weight: '0.8' }),
  review('r3', 'l-phone', { helpfulness_weight: 3 }),
  // Excluded by the analyzer: its lines do not count.
  review('r4', 'l-phone', { review_flags: { include_in_rating: false, verdict: 'suspicious' } }),
  review('r5', 'l-buds'),
  review('r6', 'l-buds'),
  // An expert review Rate published, not analyzed yet.
  review('r7', 'l-buds', {
    reviewer_type: 'expert',
    helpfulness_weight: 0,
    review_flags: [{ include_in_rating: false, verdict: 'unanalyzed' }],
  }),
  // A hostile writer on the quiet master: one review, many cons.
  review('r8', 'l-quiet', { helpfulness_weight: 3 }),
  // Seed data: a seed review on a crawled listing, a crawled review on a seed listing.
  review('r9', 'l-phone', { origin: 'seed' }),
  review('r10', 'l-seed'),
];
const points = [
  point('r1', 'pro', 'Pin trâu, dùng cả ngày'),
  point('r2', 'pro', 'pin rất trâu dùng cả ngày'),
  point('r1', 'con', 'Giá hơi cao so với đối thủ'),
  point('r3', 'con', 'Máy hơi nóng khi chơi game', 'performance'),
  point('r4', 'con', 'Máy hơi nóng khi chơi game', 'performance'),
  point('r4', 'pro', 'Pin trâu dùng cả ngày luôn'),
  point('r5', 'pro', 'Chống ồn tốt khi đi tàu'),
  point('r6', 'pro', 'chống ồn rất tốt khi đi tàu'),
  point('r7', 'con', 'Mic thu tiếng gió khá nhiều', 'calls'),
  point('r8', 'con', 'Pin tụt nhanh kinh khủng'),
  point('r8', 'con', 'Màn hình ám vàng rõ'),
  // Without the origin filter these two would make the price con show.
  point('r9', 'con', 'Giá hơi cao so với đối thủ'),
  point('r10', 'con', 'giá hơi cao so với đối thủ'),
];

async function run() {
  console.log('🧪 Product points job suite (#1546)');

  // Weights: included user reviews keep theirs, excluded or pending ones are 0,
  // an expert counts at least 1 unless the analyzer excluded it.
  assert.equal(reviewPointWeight(review('a', 'l')), 1);
  assert.equal(reviewPointWeight(review('a', 'l', { helpfulness_weight: '2.5' })), 2.5);
  assert.equal(
    reviewPointWeight(
      review('a', 'l', { review_flags: { include_in_rating: false, verdict: 'unanalyzed' } })
    ),
    0
  );
  assert.equal(reviewPointWeight(review('a', 'l', { review_flags: null })), 0);
  // A NULL include counts, as in the P2 rating (COALESCE(include_in_rating, true)).
  assert.equal(
    reviewPointWeight(
      review('a', 'l', { review_flags: { include_in_rating: null, verdict: null } })
    ),
    1
  );
  assert.equal(reviewPointWeight(review('a', 'l', { helpfulness_weight: 'NaN' })), 0);
  assert.equal(reviewPointWeight(reviews[6]!), 1);
  assert.equal(
    reviewPointWeight(
      review('a', 'l', {
        reviewer_type: 'expert',
        review_flags: { include_in_rating: false, verdict: 'suspicious' },
      })
    ),
    0
  );

  const built = buildProductPoints({ points, reviews, listings, masters, categories }, NOW);
  const phone = built.get(PHONE)!;
  // Two writers (1 + 0.8) agree on the battery; review 4 is excluded, so the
  // heat con has one writer (r3) and does not show; the price con has one too.
  assert.deepEqual(
    phone.map(p => [p.criterion_key, p.kind, p.label, p.support, p.reviewer_count]),
    [['battery', 'pro', 'Pin trâu, dùng cả ngày', 1.8, 2]]
  );
  assert.equal(phone[0]!.method, 'code');
  assert.equal(phone[0]!.updated_at, NOW.toISOString());
  // Earbuds use their own criteria: "chống ồn" is ANC; the expert's mic con
  // shows on its own.
  const buds = built.get(EARBUD)!;
  assert.deepEqual(buds.map(p => [p.criterion_key, p.kind, p.has_expert]).sort(), [
    ['anc', 'pro', false],
    ['calls', 'con', true],
  ]);
  // One hostile writer shows nothing; the master is listed so old rows clear.
  assert.deepEqual(built.get(QUIET), []);

  // The job against a fake client: a dry run writes nothing; --apply inserts
  // the new rows before deleting the old 'code' rows, and clears a master whose
  // lines no longer show anything.
  const fake = fakeSupabase({
    review_points: points,
    reviews,
    products: listings,
    master_products: masters,
    categories,
    product_points: [
      { id: 'old-1', master_id: PHONE, method: 'code' },
      { id: 'old-2', master_id: QUIET, method: 'code' },
      { id: 'ai-1', master_id: PHONE, method: 'ai' },
    ],
  });
  const dry = await runProductPointsJob(fake.client, { now: NOW });
  assert.deepEqual(dry, { apply: false, masters: 3, points: 3, inserted: 0, deleted: 0 });
  assert.ok(
    fake.filters.includes('review_points:method in writer,ai'),
    "the writers' lines and AI's"
  );
  assert.equal(fake.writes.length, 0, 'a dry run writes nothing');

  const applied = await runProductPointsJob(fake.client, { apply: true, now: NOW });
  assert.deepEqual(applied, { apply: true, masters: 3, points: 3, inserted: 3, deleted: 2 });
  assert.deepEqual(
    fake.writes.map(w => `${w.op}:${w.detail}`),
    [`insert:${PHONE}x1`, 'delete:old-1', `insert:${EARBUD}x2`, 'delete:old-2']
  );
  assert.ok(!fake.writes.some(w => w.detail.includes('ai-1')), "'ai' rows stay");

  // One master only: scopes DB reads to EARBUD and leaves PHONE's code rows untouched (#1665).
  const one = fakeSupabase({
    review_points: points,
    reviews,
    products: listings,
    master_products: masters,
    categories,
    product_points: [{ id: 'phone-code-keep', master_id: PHONE, method: 'code' }],
  });
  const parsedEquals = parseProductPointsArgs(['--apply', `--master=${EARBUD.toUpperCase()}`], {});
  assert.deepEqual(parsedEquals, { apply: true, masterId: EARBUD, hideAiLines: false });
  const single = await runProductPointsJob(one.client, {
    apply: parsedEquals.apply,
    masterId: parsedEquals.masterId,
    now: NOW,
  });
  assert.equal(single.masters, 1);
  assert.deepEqual(
    one.writes.map(w => `${w.op}:${w.detail}`),
    [`insert:${EARBUD}x2`]
  );
  assert.ok(
    one.filters.includes(`products:cluster_id=${EARBUD}`),
    'single-master mode filters products by cluster_id'
  );
  assert.ok(
    one.filters.includes(`product_points:master_id=${EARBUD}`),
    'single-master mode filters product_points by master_id'
  );
  assert.ok(
    one.filters.some(f => f.startsWith('review_points:review_id in ')),
    'single-master mode scopes review_points to that master reviews'
  );

  // Invalid masterId fails closed before any DB read or write (#1665).
  for (const badMaster of ['', '   ', 'not-a-uuid', ` ${EARBUD} `]) {
    const untouched = fakeSupabase({
      review_points: points,
      reviews,
      products: listings,
      master_products: masters,
      categories,
      product_points: [],
    });
    await assert.rejects(
      runProductPointsJob(untouched.client, { apply: true, masterId: badMaster }),
      /UUID/
    );
    assert.equal(
      untouched.reads.length,
      0,
      `no DB read on invalid masterId ${JSON.stringify(badMaster)}`
    );
    assert.equal(
      untouched.writes.length,
      0,
      `no DB write on invalid masterId ${JSON.stringify(badMaster)}`
    );
  }

  // CLI argument parsing: supports --master <uuid> and --master=<uuid>, fails closed on invalid/unknown (#1665).
  assert.deepEqual(parseProductPointsArgs([], {}), {
    apply: false,
    masterId: null,
    hideAiLines: false,
  });
  assert.deepEqual(parseProductPointsArgs(['--master', PHONE, '--apply', '--hide-ai=true'], {}), {
    apply: true,
    masterId: PHONE,
    hideAiLines: true,
  });
  for (const badArgv of [
    ['--master'],
    ['--master='],
    ['--master', ''],
    ['--master', '--apply'],
    ['--master=not-a-uuid'],
    ['--master', '12345'],
    ['--master', PHONE, '--master', EARBUD],
    [`--master=${PHONE}`, `--master=${PHONE}`],
    ['--apply', '--apply'],
    ['--hide-ai', '--hide-ai=false'],
    ['--hide-ai='],
    ['--hide-ai=   '],
    ['--master-id=' + PHONE],
    ['--unknown-flag'],
    ['positional'],
  ]) {
    assert.throws(
      () => parseProductPointsArgs(badArgv, { PRODUCT_POINTS_HIDE_AI: 'true' }),
      /UUID|repeated|true or false|Unknown CLI argument/,
      `expected fail-closed throw for ${JSON.stringify(badArgv)}`
    );
  }
  assert.throws(
    () => hideAiLinesFrom(['node', 'job', '--hide-ai='], { PRODUCT_POINTS_HIDE_AI: 'true' }),
    /true or false/
  );
  assert.equal(hideAiLinesFrom(['node', 'job'], { PRODUCT_POINTS_HIDE_AI: '' }), false);

  // Lines AI extracted from marketplace reviews (DOS/Rate#1531): each review is
  // one writer at 0.5 x min(weight, 1), so three agreeing reviews show a point
  // and two do not; --hide-ai leaves them all out.
  const aiReviews = [
    review('m1', 'l-quiet', { helpfulness_weight: 3 }),
    review('m2', 'l-quiet', { helpfulness_weight: 3 }),
    review('m3', 'l-quiet'),
  ];
  const aiPoint = (review_id: string, body: string, method = 'ai'): ReviewPointRow => ({
    ...point(review_id, 'pro', body),
    method,
  });
  const aiInput = (lines: ReviewPointRow[]) => ({
    points: lines,
    reviews: aiReviews,
    listings,
    masters,
    categories,
  });
  const screen = 'Màn hình sáng rõ ngoài trời';
  const twoAi = buildProductPoints(aiInput([aiPoint('m1', screen), aiPoint('m2', screen)]), NOW);
  assert.deepEqual(twoAi.get(QUIET), [], 'two AI lines (0.5 + 0.5) do not show');
  const threeAi = buildProductPoints(
    aiInput([aiPoint('m1', screen), aiPoint('m2', screen), aiPoint('m3', screen)]),
    NOW
  );
  assert.deepEqual(
    threeAi.get(QUIET)!.map(p => [p.label, p.support, p.reviewer_count, p.has_expert]),
    [[screen, 1.5, 3, false]]
  );
  assert.deepEqual(
    buildProductPoints(
      aiInput([aiPoint('m1', screen), aiPoint('m2', screen), aiPoint('m3', screen)]),
      NOW,
      { hideAiLines: true }
    ).get(QUIET),
    undefined,
    'hidden AI lines are not read at all'
  );
  // A line of another method (a reworded label, say) is not a review line.
  assert.deepEqual(
    buildProductPoints(
      aiInput([
        aiPoint('m1', screen, 'code'),
        aiPoint('m2', screen, 'code'),
        aiPoint('m3', screen, 'code'),
      ]),
      NOW
    ).get(QUIET),
    undefined
  );
  // The switch: --hide-ai or PRODUCT_POINTS_HIDE_AI.
  assert.equal(hideAiLinesFrom(['node', 'job', '--hide-ai'], {}), true);
  assert.equal(hideAiLinesFrom(['node', 'job'], { PRODUCT_POINTS_HIDE_AI: 'true' }), true);
  assert.equal(hideAiLinesFrom(['node', 'job'], { PRODUCT_POINTS_HIDE_AI: ' 1 ' }), true);
  assert.equal(hideAiLinesFrom(['node', 'job'], { PRODUCT_POINTS_HIDE_AI: 'false' }), false);
  assert.equal(hideAiLinesFrom(['node', 'job'], {}), false);
  assert.equal(hideAiLinesFrom(['node', 'job', '--hide-ai=yes'], {}), true);
  assert.equal(hideAiLinesFrom(['node', 'job', '--hide-ai=false'], {}), false);
  assert.equal(hideAiLinesFrom(['node', 'job'], { PRODUCT_POINTS_HIDE_AI: 'on' }), true);
  // A value it does not know fails, never shows lines meant to be hidden.
  assert.throws(
    () => hideAiLinesFrom(['node', 'job'], { PRODUCT_POINTS_HIDE_AI: 'ye' }),
    /true or false/
  );
  assert.throws(() => hideAiLinesFrom(['node', 'job', '--hide-ai=maybe'], {}), /true or false/);
  // The job reads only the writers' lines when AI lines are hidden.
  const hiddenRun = fakeSupabase({
    review_points: points,
    reviews,
    products: listings,
    master_products: masters,
    categories,
    product_points: [],
  });
  await runProductPointsJob(hiddenRun.client, { now: NOW, hideAiLines: true });
  assert.ok(hiddenRun.filters.includes('review_points:method in writer'));

  // Multi-page keyset pagination (> 1000 rows) across review_points and product_points (#1665).
  const pagedReviews = Array.from({ length: 1205 }, (_, i) =>
    review(`pr-${String(i + 1).padStart(4, '0')}`, 'l-phone')
  );
  const pagedPoints: ReviewPointRow[] = pagedReviews.map((r, i) => ({
    id: `pp-${String(i + 1).padStart(4, '0')}`,
    review_id: r.id,
    criterion_key: 'battery',
    kind: 'pro',
    body: 'Pin trâu dùng cả ngày',
    method: 'writer',
  }));
  const pagedOldCodeRows = Array.from({ length: 1050 }, (_, i) => ({
    id: `old-pp-${String(i + 1).padStart(4, '0')}`,
    master_id: PHONE,
    method: 'code',
  }));
  const pagedDb = fakeSupabase({
    review_points: pagedPoints,
    reviews: pagedReviews,
    products: listings,
    master_products: masters,
    categories,
    product_points: pagedOldCodeRows,
  });
  const pagedRes = await runProductPointsJob(pagedDb.client, { apply: true, now: NOW });
  assert.equal(pagedRes.masters, 1);
  assert.equal(pagedRes.inserted, 1);
  assert.equal(
    pagedRes.deleted,
    1050,
    'all 1050 old code rows read across keyset pages and deleted'
  );
  assert.ok(
    pagedDb.filters.some(f => f.startsWith('review_points:gt(id,')),
    'review_points paginated via keyset gt(id)'
  );
  assert.ok(
    pagedDb.filters.some(f => f.startsWith('product_points:gt(id,')),
    'product_points paginated via keyset gt(id)'
  );

  // Criteria versioning (#2105): buildProductPoints and runProductPointsJob
  // forward criteria_version so retired keys (e.g. monitors v6 `display`,
  // credit-cards v5 `speed`) are preserved instead of dropped.
  const MON_CAT = 'c0000000-0000-4000-8000-000000000021';
  const CARD_CAT = 'c0000000-0000-4000-8000-000000000022';
  const MON_M = 'a0000000-0000-4000-8000-000000000021';
  const CARD_M = 'a0000000-0000-4000-8000-000000000022';
  const vReviews: PointReviewRow[] = [
    review('vr-mon-1', 'l-vmon', { criteria_version: 6 }),
    review('vr-mon-2', 'l-vmon', { criteria_version: 6 }),
    review('vr-mon-3', 'l-vmon', { criteria_version: 7 }),
    review('vr-mon-4', 'l-vmon', { criteria_version: 7 }),
    review('vr-card-1', 'l-vcard', { criteria_version: 5 }),
    review('vr-card-2', 'l-vcard', { criteria_version: 5 }),
  ];
  const vPoints: ReviewPointRow[] = [
    point('vr-mon-1', 'pro', 'Tấm nền hiển thị rất nét', 'display'),
    point('vr-mon-2', 'pro', 'Tấm nền hiển thị rất nét', 'display'),
    point('vr-mon-3', 'pro', 'Màu sắc chuẩn xác tuyệt đối', 'color'),
    point('vr-mon-4', 'pro', 'Màu sắc chuẩn xác tuyệt đối', 'color'),
    point('vr-card-1', 'pro', 'Duyệt thẻ cực nhanh chóng', 'speed'),
    point('vr-card-2', 'pro', 'Duyệt thẻ cực nhanh chóng', 'speed'),
  ];
  const vBuilt = buildProductPoints(
    {
      points: vPoints,
      reviews: vReviews,
      listings: [
        { id: 'l-vmon', cluster_id: MON_M, origin: 'crawl' },
        { id: 'l-vcard', cluster_id: CARD_M, origin: 'crawl' },
      ],
      masters: [
        { id: MON_M, category_id: MON_CAT },
        { id: CARD_M, category_id: CARD_CAT },
      ],
      categories: [
        { id: MON_CAT, slug: 'monitors' },
        { id: CARD_CAT, slug: 'credit-cards' },
      ],
    },
    NOW
  );
  assert.deepEqual((vBuilt.get(MON_M) ?? []).map(p => p.criterion_key).sort(), [
    'color',
    'display',
  ]);
  assert.deepEqual(
    (vBuilt.get(CARD_M) ?? []).map(p => p.criterion_key),
    ['speed']
  );
  const vDb = fakeSupabase({
    review_points: vPoints,
    reviews: vReviews,
    products: [
      { id: 'l-vmon', cluster_id: MON_M, origin: 'crawl' },
      { id: 'l-vcard', cluster_id: CARD_M, origin: 'crawl' },
    ],
    master_products: [
      { id: MON_M, category_id: MON_CAT },
      { id: CARD_M, category_id: CARD_CAT },
    ],
    categories: [
      { id: MON_CAT, slug: 'monitors' },
      { id: CARD_CAT, slug: 'credit-cards' },
    ],
    product_points: [],
  });
  let selectedReviewCols = '';
  const origVFrom = vDb.client.from.bind(vDb.client);
  (vDb.client as unknown as { from: (t: string) => unknown }).from = (table: string) => {
    const q = origVFrom(table) as { select: (cols: string) => unknown };
    const origSel = q.select.bind(q);
    q.select = (cols: string) => {
      if (table === 'reviews' && !selectedReviewCols) selectedReviewCols = cols;
      return origSel(cols);
    };
    return q;
  };
  const vJob = await runProductPointsJob(vDb.client, { apply: true, now: NOW });
  assert.match(selectedReviewCols, /\bcriteria_version\b/);
  assert.equal(vJob.points, 3);

  console.log('  ✅ weights, aggregation per master and category, dry run and apply verified');
  console.log('  ✅ AI lines at half weight, and the switch that hides them (#1531)');
  console.log(
    '  ✅ --master=<uuid> fail-closed parsing, single-master scoping & keyset paging (#1665)'
  );
}

type Row = Record<string, unknown>;

/**
 * A tiny stand-in for the Supabase query builder: select with keyset gt/order/limit,
 * in, eq, insert and delete().in(). Forbids OFFSET .range() and records reads & writes.
 */
function fakeSupabase(tables: Record<string, readonly object[]>) {
  const writes: { op: string; detail: string }[] = [];
  const filters: string[] = [];
  const reads: string[] = [];
  const query = (table: string) => {
    let rows = [...(tables[table] ?? [])] as Row[];
    const builder = {
      select: () => builder,
      order: (key: string) => {
        rows = [...rows].sort((a, b) => (String(a[key] ?? '') < String(b[key] ?? '') ? -1 : 1));
        return builder;
      },
      eq: (column: string, value: unknown) => {
        filters.push(`${table}:${column}=${String(value)}`);
        // Fixture rows without the column (review lines have no method) pass.
        rows = rows.filter(r => r[column] === undefined || r[column] === value);
        return builder;
      },
      in: (column: string, values: unknown[]) => {
        filters.push(`${table}:${column} in ${values.join(',')}`);
        // As eq: fixture rows without the column pass.
        rows = rows.filter(r => r[column] === undefined || values.includes(r[column]));
        return builder;
      },
      gt: (column: string, value: string) => {
        filters.push(`${table}:gt(${column},${value})`);
        rows = rows.filter(r => String(r[column] ?? '') > value);
        return builder;
      },
      limit: (n: number) => {
        reads.push(table);
        return Promise.resolve({ data: rows.slice(0, Math.min(n, 1000)), error: null });
      },
      range: () => {
        throw new Error(`Unexpected OFFSET .range() call on ${table}`);
      },
      then: (resolve: (value: { data: Row[]; error: null }) => unknown) => {
        reads.push(table);
        return Promise.resolve({ data: rows, error: null }).then(resolve);
      },
    };
    return builder;
  };
  const client = {
    from: (table: string) => ({
      ...query(table),
      insert: (payload: Row[]) => {
        writes.push({ op: 'insert', detail: `${String(payload[0]?.master_id)}x${payload.length}` });
        return Promise.resolve({ error: null });
      },
      delete: () => ({
        in: (_column: string, ids: string[]) => {
          writes.push({ op: 'delete', detail: ids.join(',') });
          return Promise.resolve({ error: null });
        },
      }),
    }),
  };
  return { client: client as unknown as RateSupabaseClient, writes, filters, reads };
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
