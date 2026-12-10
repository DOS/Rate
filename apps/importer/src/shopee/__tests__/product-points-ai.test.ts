import assert from 'node:assert/strict';
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import test from 'node:test';
import { aggregateProductPoints, type PointLine } from '@repo/shared-data/rules';
import {
  buildProductPointsAiMessages,
  formatGroundedProductVerdict,
  mergeAndSelectAiProductPoints,
  parseProductPointsAiResponse,
  resolveGroundedClusterLabel,
} from '../product-points-ai-prompt.js';

function withPrototypeKey<T>(key: string, value: unknown, fn: () => T): T {
  Object.defineProperty(Object.prototype, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  try {
    return fn();
  } finally {
    delete (Object.prototype as Record<string, unknown>)[key];
  }
}
import {
  isMasterDueForAiPoints,
  parseProductPointsAiArgs,
  runProductPointsAiJob,
  type StoredProductPointRow,
} from '../jobs/product-points-ai.js';
import type { RateSupabaseClient } from '../types.js';
import type { ReviewAiClient } from '../jobs/review-ai-points.js';

const NOW = new Date('2026-11-14T10:00:00.000Z');

test('resolveGroundedClusterLabel keeps valid grounded Vietnamese rewrite', () => {
  const label = resolveGroundedClusterLabel(
    'Pin dùng bền cả ngày, sạc nhanh 67W ổn định',
    'pin dùng cả ngày sạc nhanh 67W',
    ['pin dùng cả ngày sạc nhanh 67W', 'pin rất bền dùng cả ngày'],
    'pro'
  );
  assert.equal(label, 'Pin dùng bền cả ngày, sạc nhanh 67W ổn định');
});

test('resolveGroundedClusterLabel falls back on ungrounded words, negation flip, invented digits, evasive con, or score claim', () => {
  const rawLabel = 'máy nóng khi chơi game';
  const rawLines = ['máy nóng khi chơi game nặng', 'chơi game máy hơi nóng'];

  // Zero word overlap
  assert.equal(
    resolveGroundedClusterLabel('Giao hàng đóng gói cẩn thận', rawLabel, rawLines, 'con'),
    rawLabel
  );

  // Polarity flip: AI negates `nóng` -> `không_nóng`
  assert.equal(
    resolveGroundedClusterLabel('Máy không nóng khi chơi game', rawLabel, rawLines, 'con'),
    rawLabel
  );

  // Reverse polarity flip: raw has `không_trâu` only, AI writes `trâu`
  assert.equal(
    resolveGroundedClusterLabel(
      'Pin trâu dùng tốt',
      'pin không trâu',
      ['pin không trâu lắm', 'pin ko trâu'],
      'con'
    ),
    'pin không trâu'
  );

  // Invented digits (`45` degree not in raw lines)
  assert.equal(
    resolveGroundedClusterLabel('Máy nóng lên 45 độ khi chơi game', rawLabel, rawLines, 'con'),
    rawLabel
  );

  // Evasive con
  assert.equal(
    resolveGroundedClusterLabel('Chưa thấy điểm chê nào', rawLabel, rawLines, 'con'),
    rawLabel
  );

  // Score claim ("đạt 9/10 điểm")
  assert.equal(
    resolveGroundedClusterLabel(
      'Máy nóng khi chơi game đạt 9/10 điểm',
      rawLabel,
      ['máy nóng 9 lần 10'],
      'con'
    ),
    rawLabel
  );

  // Invented secondary claim beyond shared words
  assert.equal(
    resolveGroundedClusterLabel(
      'Pin dùng cả ngày, camera chống nước tuyệt vời',
      'pin dùng cả ngày',
      ['pin dùng cả ngày'],
      'pro'
    ),
    'pin dùng cả ngày'
  );

  // Antonym swap without explicit negation ("mát" instead of "nóng")
  assert.equal(
    resolveGroundedClusterLabel('Máy mát khi chơi game', rawLabel, rawLines, 'con'),
    rawLabel
  );
});

test('mergeAndSelectAiProductPoints deduplicates same writer across merged clusters and preserves always-one-con', () => {
  const mkLine = (
    id: string,
    writerId: string,
    kind: 'pro' | 'con',
    criterionKey: string,
    body: string,
    weight = 1
  ): PointLine => ({
    id,
    reviewId: writerId,
    writerId,
    kind,
    criterionKey,
    body,
    weight,
    isExpert: false,
    writtenAt: NOW,
    method: 'writer',
  });

  // Two distinct battery pro clusters sharing writer w1 (w1+w2 and w1+w3)
  const lines: PointLine[] = [
    mkLine('l1', 'w1', 'pro', 'battery', 'pin trâu dùng lâu', 1),
    mkLine('l2', 'w2', 'pro', 'battery', 'pin trâu dùng lâu', 1),
    mkLine('l3', 'w1', 'pro', 'battery', 'sạc nhanh tiện lợi', 2),
    mkLine('l4', 'w3', 'pro', 'battery', 'sạc nhanh tiện lợi', 1),
    // 5 more pro clusters across criteria so summary pros hit cap 5
    mkLine('p1a', 'w1', 'pro', 'display', 'màn hình sáng rõ', 1),
    mkLine('p1b', 'w2', 'pro', 'display', 'màn hình sáng rõ', 1),
    mkLine('p2a', 'w1', 'pro', 'camera', 'chụp ảnh sắc nét', 1),
    mkLine('p2b', 'w2', 'pro', 'camera', 'chụp ảnh sắc nét', 1),
    mkLine('p3a', 'w1', 'pro', 'performance', 'chơi game mượt mà', 1),
    mkLine('p3b', 'w2', 'pro', 'performance', 'chơi game mượt mà', 1),
    mkLine('p4a', 'w1', 'pro', 'design', 'thiết kế gọn nhẹ', 1),
    mkLine('p4b', 'w2', 'pro', 'design', 'thiết kế gọn nhẹ', 1),
    mkLine('p5a', 'w1', 'pro', 'sound', 'loa nghe rõ ràng', 1),
    mkLine('p5b', 'w2', 'pro', 'sound', 'loa nghe rõ ràng', 1),
    // 1 passing con cluster
    mkLine('c1', 'w4', 'con', 'thermals', 'máy nóng khi quay video', 1),
    mkLine('c2', 'w5', 'con', 'thermals', 'máy nóng khi quay video', 1),
  ];

  const base = aggregateProductPoints('smartphones', lines, NOW);
  const batteryPros = base.clusters.filter(c => c.criterionKey === 'battery' && c.kind === 'pro');
  const conCluster = base.clusters.find(c => c.kind === 'con')!;
  assert.equal(batteryPros.length, 2);

  // Attempt merging battery pros + illegally grouping the con cluster into the same group
  const merged = mergeAndSelectAiProductPoints(
    base.clusters,
    lines,
    [
      {
        clusterKeys: [batteryPros[0]!.key, batteryPros[1]!.key, conCluster.key],
        sentence: 'Pin trâu dùng lâu, sạc nhanh tiện lợi',
      },
    ],
    NOW
  );

  // w1 counted once with max(1, 2)=2; w2=1, w3=1 => reviewerCount=3, support=4
  const mergedBattery = merged.byCriterion.battery!.pros;
  assert.equal(mergedBattery.length, 1);
  assert.equal(mergedBattery[0]!.reviewerCount, 3);
  assert.equal(mergedBattery[0]!.support, 4);
  assert.equal(mergedBattery[0]!.label, 'Pin trâu dùng lâu, sạc nhanh tiện lợi');

  // Always-one-con preserved despite 6 passing pro clusters, and cross-kind merge prevented
  assert.equal(merged.summary.pros.length, 5);
  assert.equal(merged.summary.cons.length, 1);
  assert.equal(merged.summary.cons[0]!.kind, 'con');

  const verdict = formatGroundedProductVerdict({
    aiVerdict: 'Pin trâu sạc nhanh nhưng máy nóng khi quay video',
    summary: merged.summary,
    reviewCount: base.reviewCount,
    updatedAt: NOW,
  });
  assert.ok(verdict);
  assert.match(verdict, /14\/11\/2026/);
  assert.ok(verdict.endsWith(`Tóm tắt từ ${base.reviewCount} review`));

  // Conflicting numeric claims ("1 ngày" vs "2 ngày") must NOT merge into 4 writers
  const numLines: PointLine[] = [
    mkLine('n1', 'u1', 'pro', 'battery', 'pin dùng được 1 ngày', 1),
    mkLine('n2', 'u2', 'pro', 'battery', 'pin dùng được 1 ngày', 1),
    mkLine('n3', 'u3', 'pro', 'battery', 'pin dùng được 2 ngày', 1),
    mkLine('n4', 'u4', 'pro', 'battery', 'pin dùng được 2 ngày', 1),
  ];
  const numBase = aggregateProductPoints('smartphones', numLines, NOW);
  const numClusters = numBase.clusters.filter(c => c.visible);
  assert.equal(numClusters.length, 2);
  const numMerged = mergeAndSelectAiProductPoints(
    numBase.clusters,
    numLines,
    [
      {
        clusterKeys: [numClusters[0]!.key, numClusters[1]!.key],
        sentence: 'Pin dùng được 2 ngày',
      },
    ],
    NOW
  );
  assert.equal(numMerged.byCriterion.battery!.pros.length, 2);
  assert.equal(numMerged.byCriterion.battery!.pros[0]!.reviewerCount, 2);
  assert.equal(numMerged.byCriterion.battery!.pros[1]!.reviewerCount, 2);
});

test('runProductPointsAiJob dry-run writes nothing, --apply writes ai rows, skips unchanged, and clears stale ai rows', async () => {
  const M_DUE = '11111111-1111-4111-8111-111111111111';
  const M_SKIP = '22222222-2222-4222-8222-222222222222';
  const M_STALE = '33333333-3333-4333-8333-333333333333';

  const productPoints: StoredProductPointRow[] = [
    {
      id: 'code-1',
      master_id: M_DUE,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'pin trâu dùng lâu',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-11-10T00:00:00Z',
      last_seen: '2026-11-12T00:00:00Z',
      method: 'code',
      updated_at: '2026-11-14T09:00:00Z',
    },
    {
      id: 'ai-old-due',
      master_id: M_DUE,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'Pin cũ',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-11-10T00:00:00Z',
      last_seen: '2026-11-12T00:00:00Z',
      method: 'ai',
      updated_at: '2026-11-13T09:00:00Z',
    },
    {
      id: 'code-skip',
      master_id: M_SKIP,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'pin ổn',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-11-10T00:00:00Z',
      last_seen: '2026-11-12T00:00:00Z',
      method: 'code',
      updated_at: '2026-11-12T09:00:00Z',
    },
    {
      id: 'ai-skip',
      master_id: M_SKIP,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'Pin ổn định',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-11-10T00:00:00Z',
      last_seen: '2026-11-12T00:00:00Z',
      method: 'ai',
      updated_at: '2026-11-13T09:00:00Z',
    },
    {
      id: 'ai-stale',
      master_id: M_STALE,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'Pin từng tốt',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-11-01T00:00:00Z',
      last_seen: '2026-11-02T00:00:00Z',
      method: 'ai',
      updated_at: '2026-11-03T09:00:00Z',
    },
  ];

  const inserts: unknown[][] = [];
  const deletes: string[][] = [];
  const tables: Record<string, unknown[]> = {
    product_points: productPoints,
    master_products: [{ id: M_DUE, category_id: 'cat-1' }],
    categories: [{ id: 'cat-1', slug: 'smartphones' }],
    products: [{ id: 'prod-1', cluster_id: M_DUE, origin: 'crawl' }],
    reviews: [
      {
        id: 'rev-1',
        product_id: 'prod-1',
        origin: 'crawl',
        reviewer_type: 'buyer',
        helpfulness_weight: 1,
        created_at: '2026-11-11T00:00:00Z',
        platform_created_at: '2026-11-11T00:00:00Z',
        review_flags: { include_in_rating: true, verdict: 'clean' },
      },
      {
        id: 'rev-2',
        product_id: 'prod-1',
        origin: 'crawl',
        reviewer_type: 'buyer',
        helpfulness_weight: 1,
        created_at: '2026-11-12T00:00:00Z',
        platform_created_at: '2026-11-12T00:00:00Z',
        review_flags: { include_in_rating: true, verdict: 'clean' },
      },
    ],
    review_points: [
      {
        id: 'rp-1',
        review_id: 'rev-1',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'pin trâu dùng lâu',
        method: 'writer',
      },
      {
        id: 'rp-2',
        review_id: 'rev-2',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'pin trâu dùng lâu',
        method: 'writer',
      },
    ],
  };

  const fakeSupabase = {
    from(table: string) {
      let rows = [...(tables[table] ?? [])] as Record<string, unknown>[];
      const builder = {
        select: () => builder,
        in: (col: string, vals: readonly unknown[]) => {
          rows = rows.filter(r => vals.includes(r[col]));
          return builder;
        },
        eq: (col: string, val: unknown) => {
          rows = rows.filter(r => r[col] === val);
          return builder;
        },
        gt: (col: string, val: string) => {
          rows = rows.filter(r => String(r[col] ?? '') > val);
          return builder;
        },
        order: (col: string) => {
          rows = [...rows].sort((a, b) => {
            const av = String(a[col] ?? '');
            const bv = String(b[col] ?? '');
            return av < bv ? -1 : av > bv ? 1 : 0;
          });
          return builder;
        },
        limit: (n: number) =>
          Promise.resolve({ data: rows.slice(0, Math.min(n, 1000)), error: null }),
        range: () => {
          throw new Error(`Unexpected OFFSET .range() call on ${table}`);
        },
        insert: (payload: Record<string, unknown>[]) => {
          inserts.push(payload);
          const created = payload.map((item, idx) => ({
            ...item,
            id: `99999999-9999-4999-8999-${String(idx + 1).padStart(12, '0')}`,
          }));
          if (table === 'product_points') {
            productPoints.push(...(created as unknown as StoredProductPointRow[]));
          }
          return {
            select: () => Promise.resolve({ data: created.map(c => ({ id: c.id })), error: null }),
            then: (onFulfilled: (v: { error: null }) => unknown) =>
              Promise.resolve({ error: null }).then(onFulfilled),
          };
        },
        delete: () => ({
          in: (_col: string, vals: string[]) => {
            deletes.push(vals);
            if (table === 'product_points') {
              for (let idx = productPoints.length - 1; idx >= 0; idx -= 1) {
                if (vals.includes(productPoints[idx]!.id)) productPoints.splice(idx, 1);
              }
            }
            return Promise.resolve({ error: null });
          },
        }),
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;

  assert.equal(isMasterDueForAiPoints([productPoints[2]!], [productPoints[3]!], false), false);
  assert.equal(isMasterDueForAiPoints([productPoints[2]!], [productPoints[3]!], true), true);

  // 1) Dry run writes nothing and needs no AI client
  const dry = await runProductPointsAiJob(fakeSupabase, { apply: false, now: NOW });
  assert.equal(dry.dueMasters, 1);
  assert.equal(dry.skippedUnchanged, 1);
  assert.equal(dry.staleClearedMasters, 1);
  assert.equal(dry.inserted, 0);
  assert.equal(dry.deleted, 0);
  assert.equal(inserts.length, 0);
  assert.equal(deletes.length, 0);

  // 2) Apply writes `method = 'ai'`, sweeps concurrent + old AI + stale AI rows, leaves `code` untouched
  const fakeAi: ReviewAiClient = {
    async createBatch() {
      // Simulate an overlapping run inserting another `ai` row while the batch was in flight
      productPoints.push({
        id: 'ai-concurrent-mid-batch',
        master_id: M_DUE,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'Pin song song',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-11-10T00:00:00Z',
        last_seen: '2026-11-12T00:00:00Z',
        method: 'ai',
        updated_at: '2026-11-14T09:30:00Z',
      });
      return { id: 'batch-1' };
    },
    async batchStatus() {
      return 'ended';
    },
    async *results() {
      yield {
        custom_id: M_DUE,
        result: {
          type: 'succeeded',
          message: {
            stop_reason: 'end_turn',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  groups: [
                    { cluster_keys: ['battery:pro:rp-1'], sentence: 'Pin trâu dùng bền lâu' },
                  ],
                  verdict: 'Pin trâu dùng bền lâu',
                }),
              },
            ],
            usage: {},
          },
        },
      };
    },
    async cancelBatch() {},
  };

  const applied = await runProductPointsAiJob(fakeSupabase, {
    apply: true,
    now: NOW,
    aiClient: fakeAi,
  });
  assert.equal(applied.inserted, 1);
  assert.equal(applied.deleted, 3); // ai-stale + ai-old-due + ai-concurrent-mid-batch
  assert.deepEqual(deletes.flat().sort(), ['ai-concurrent-mid-batch', 'ai-old-due', 'ai-stale']);
  const written = inserts[0]![0] as { method: string; label: string };
  assert.equal(written.method, 'ai');
  assert.equal(written.label, 'Pin trâu dùng bền lâu');
  assert.match(applied.verdicts[M_DUE]!, /Tóm tắt từ 2 review$/);

  // 3) Errored/truncated AI batch item leaves existing AI rows intact so master stays due
  inserts.length = 0;
  deletes.length = 0;
  productPoints[0]!.updated_at = '2026-11-14T11:00:00Z';
  productPoints.push({
    id: 'ai-stale-2',
    master_id: M_STALE,
    criterion_key: 'battery',
    kind: 'pro',
    label: 'Pin cũ 2',
    support: 2,
    reviewer_count: 2,
    has_expert: false,
    first_seen: '2026-11-01T00:00:00Z',
    last_seen: '2026-11-02T00:00:00Z',
    method: 'ai',
    updated_at: '2026-11-03T09:00:00Z',
  });
  const erroredAi: ReviewAiClient = {
    async createBatch() {
      return { id: 'batch-err' };
    },
    async batchStatus() {
      return 'ended';
    },
    async *results() {
      yield { custom_id: M_DUE, result: { type: 'errored' } };
    },
    async cancelBatch() {},
  };
  const deferred = await runProductPointsAiJob(fakeSupabase, {
    apply: true,
    now: NOW,
    aiClient: erroredAi,
  });
  assert.equal(deferred.inserted, 0);
  assert.deepEqual(deletes.flat(), ['ai-stale-2']);

  const msgs = buildProductPointsAiMessages('smartphones', [], new Map());
  assert.ok(!msgs[1].content.includes('[object Object]'));
});

test('formatGroundedProductVerdict runs in linear O(n) time on 20,000 repeated dots', () => {
  const manyDots = '.'.repeat(20_000);
  const pathologicalCluster = {
    key: 'battery:pro:1',
    criterionKey: 'battery',
    kind: 'pro' as const,
    label: `Pin bền${manyDots} ổn`,
    support: 2,
    reviewerCount: 2,
    aiReviewerCount: 0,
    hasExpert: false,
    firstSeen: NOW,
    lastSeen: NOW,
    lineIds: ['1', '2'],
    visible: true,
  };
  const verdictFor = (dots: string) =>
    formatGroundedProductVerdict({
      aiVerdict: `Pin bền${dots} Tóm tắt từ 2 review...`,
      summary: { pros: [{ ...pathologicalCluster, label: `Pin bền${dots} ổn` }], cons: [] },
      reviewCount: 2,
      updatedAt: NOW,
    });
  assert.ok(verdictFor(manyDots));
  // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
  assertLinearTime(
    'formatGroundedProductVerdict on repeated dots',
    count => {
      const dots = '.'.repeat(count);
      return () => verdictFor(dots);
    },
    20_000,
    REDOS_LINEAR_OPTIONS
  );

  // Falls back when AI returns more than 2 sentences
  const proCluster = { ...pathologicalCluster, label: 'Pin dùng lâu sạc nhanh' };
  const conCluster = {
    ...pathologicalCluster,
    key: 'thermals:con:2',
    criterionKey: 'thermals',
    kind: 'con' as const,
    label: 'Máy nóng',
  };
  const tooManySentences = formatGroundedProductVerdict({
    aiVerdict: 'Pin dùng lâu. Sạc nhanh. Máy nóng.',
    summary: { pros: [proCluster], cons: [conCluster] },
    reviewCount: 4,
    updatedAt: NOW,
  });
  assert.equal(
    tooManySentences,
    'Điểm cộng: Pin dùng lâu sạc nhanh. Điểm trừ: Máy nóng. Cập nhật 14/11/2026 - Tóm tắt từ 4 review'
  );
});

test('parseProductPointsAiArgs & runProductPointsAiJob fail closed on --master=, scope single-master DB reads, and keyset-page (#1665)', async () => {
  const M_ONE = '11111111-1111-4111-8111-111111111111';
  const M_OTHER = '22222222-2222-4222-8222-222222222222';

  assert.deepEqual(parseProductPointsAiArgs([], {}), {
    apply: false,
    force: false,
    masterId: null,
    hideAiLines: false,
    waitMinutes: 30,
  });
  assert.deepEqual(
    parseProductPointsAiArgs(
      ['--apply', '--force', `--master=${M_ONE.toUpperCase()}`, '--wait-minutes=15', '--hide-ai'],
      {}
    ),
    {
      apply: true,
      force: true,
      masterId: M_ONE,
      hideAiLines: true,
      waitMinutes: 15,
    }
  );
  assert.deepEqual(parseProductPointsAiArgs(['--master', M_ONE, '--wait-minutes', '45'], {}), {
    apply: false,
    force: false,
    masterId: M_ONE,
    hideAiLines: false,
    waitMinutes: 45,
  });

  for (const badArgv of [
    ['--master'],
    ['--master='],
    ['--master', '--apply'],
    ['--master=not-a-uuid'],
    ['--master', M_ONE, '--master', M_OTHER],
    ['--wait-minutes'],
    ['--wait-minutes='],
    ['--wait-minutes=0'],
    ['--wait-minutes=abc'],
    ['--wait-minutes', '--apply'],
    ['--force', '--force'],
    ['--hide-ai='],
    ['--hide-ai=   '],
    ['--unknown-flag'],
  ]) {
    assert.throws(
      () => parseProductPointsAiArgs(badArgv, { PRODUCT_POINTS_HIDE_AI: 'true' }),
      /UUID|wait-minutes|repeated|true or false|Unknown CLI argument/,
      `expected fail-closed throw for ${JSON.stringify(badArgv)}`
    );
  }

  // Multi-page product_points (> 1000 rows) + single-master query scoping
  const storedPoints: StoredProductPointRow[] = [
    ...Array.from({ length: 1100 }, (_, i) => ({
      id: `pp-${String(i + 1).padStart(5, '0')}`,
      master_id: M_OTHER,
      criterion_key: 'battery',
      kind: 'pro' as const,
      label: 'Pin khác',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-11-10T00:00:00Z',
      last_seen: '2026-11-12T00:00:00Z',
      method: 'ai' as const,
      updated_at: '2026-11-13T09:00:00Z',
    })),
    {
      id: 'pp-99999',
      master_id: M_ONE,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'Pin mục tiêu cũ',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-11-10T00:00:00Z',
      last_seen: '2026-11-12T00:00:00Z',
      method: 'ai',
      updated_at: '2026-11-13T09:00:00Z',
    },
  ];

  const filters: string[] = [];
  const reads: string[] = [];
  const deletes: string[][] = [];
  const fakeClient = {
    from(table: string) {
      let rows = [...(table === 'product_points' ? storedPoints : [])] as unknown as Record<
        string,
        unknown
      >[];
      const builder = {
        select: () => builder,
        eq: (col: string, val: unknown) => {
          filters.push(`${table}:${col}=${String(val)}`);
          rows = rows.filter(r => r[col] === val);
          return builder;
        },
        in: (col: string, vals: readonly unknown[]) => {
          rows = rows.filter(r => vals.includes(r[col]));
          return builder;
        },
        gt: (col: string, val: string) => {
          filters.push(`${table}:gt(${col},${val})`);
          rows = rows.filter(r => String(r[col] ?? '') > val);
          return builder;
        },
        order: (col: string) => {
          rows = [...rows].sort((a, b) => (String(a[col] ?? '') < String(b[col] ?? '') ? -1 : 1));
          return builder;
        },
        limit: (n: number) => {
          reads.push(table);
          return Promise.resolve({ data: rows.slice(0, Math.min(n, 1000)), error: null });
        },
        delete: () => ({
          in: (_col: string, vals: string[]) => {
            deletes.push(vals);
            return Promise.resolve({ error: null });
          },
        }),
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;

  // Invalid masterId fails closed before any DB query
  await assert.rejects(runProductPointsAiJob(fakeClient, { apply: true, masterId: '' }), /UUID/);
  assert.equal(reads.length, 0, 'invalid masterId must fail before any DB read');

  // Single-master mode scopes product_points read to master_id=M_ONE (leaves M_OTHER's 1100 stale AI rows untouched!)
  const scopedRes = await runProductPointsAiJob(fakeClient, {
    apply: true,
    masterId: M_ONE,
    now: NOW,
  });
  assert.ok(filters.includes(`product_points:master_id=${M_ONE}`));
  assert.equal(scopedRes.staleClearedMasters, 1);
  assert.deepEqual(deletes, [['pp-99999']]);

  // Full-catalog mode paginates past 1000 rows via keyset gt(id)
  filters.length = 0;
  deletes.length = 0;
  const fullDry = await runProductPointsAiJob(fakeClient, { apply: false, now: NOW });
  assert.equal(fullDry.staleClearedMasters, 2, 'both M_OTHER (page 1+2) and M_ONE (page 2) read');
  assert.ok(filters.some(f => f.startsWith('product_points:gt(id,')));
});

test('runProductPointsAiJob selects criteria_version and preserves pre-v7/v8 criterion keys (#2105)', async () => {
  const M_MON = '44444444-4444-4444-8444-444444444444';
  const tables: Record<string, unknown[]> = {
    product_points: [
      {
        id: 'code-mon-1',
        master_id: M_MON,
        criterion_key: 'display',
        kind: 'pro',
        label: 'tấm nền hiển thị sắc nét',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-11-10T00:00:00Z',
        last_seen: '2026-11-12T00:00:00Z',
        method: 'code',
        updated_at: '2026-11-14T09:00:00Z',
      },
    ],
    master_products: [{ id: M_MON, category_id: 'cat-mon' }],
    categories: [{ id: 'cat-mon', slug: 'monitors' }],
    products: [{ id: 'prod-mon', cluster_id: M_MON, origin: 'crawl' }],
    reviews: [
      {
        id: 'rev-mon-1',
        product_id: 'prod-mon',
        origin: 'crawl',
        reviewer_type: 'buyer',
        helpfulness_weight: 1,
        criteria_version: 6,
        created_at: '2026-11-11T00:00:00Z',
        platform_created_at: '2026-11-11T00:00:00Z',
        review_flags: { include_in_rating: true, verdict: 'authentic' },
      },
      {
        id: 'rev-mon-2',
        product_id: 'prod-mon',
        origin: 'crawl',
        reviewer_type: 'buyer',
        helpfulness_weight: 1,
        criteria_version: 6,
        created_at: '2026-11-12T00:00:00Z',
        platform_created_at: '2026-11-12T00:00:00Z',
        review_flags: { include_in_rating: true, verdict: 'authentic' },
      },
    ],
    review_points: [
      {
        id: 'rp-mon-1',
        review_id: 'rev-mon-1',
        criterion_key: 'display',
        kind: 'pro',
        body: 'tấm nền hiển thị sắc nét',
        method: 'writer',
      },
      {
        id: 'rp-mon-2',
        review_id: 'rev-mon-2',
        criterion_key: 'display',
        kind: 'pro',
        body: 'tấm nền hiển thị sắc nét',
        method: 'writer',
      },
    ],
  };

  let selectedReviewCols = '';
  const fakeDb = {
    from(table: string) {
      let rows = [...(tables[table] ?? [])] as Record<string, unknown>[];
      const builder = {
        select: (cols: string) => {
          if (table === 'reviews') selectedReviewCols = cols;
          return builder;
        },
        in: (col: string, vals: readonly unknown[]) => {
          rows = rows.filter(r => vals.includes(r[col]));
          return builder;
        },
        eq: (col: string, val: unknown) => {
          rows = rows.filter(r => r[col] === val);
          return builder;
        },
        gt: (col: string, val: string) => {
          rows = rows.filter(r => String(r[col] ?? '') > val);
          return builder;
        },
        order: (col: string) => {
          rows = [...rows].sort((a, b) => (String(a[col] ?? '') < String(b[col] ?? '') ? -1 : 1));
          return builder;
        },
        limit: (n: number) =>
          Promise.resolve({ data: rows.slice(0, Math.min(n, 1000)), error: null }),
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;

  let capturedPrompt = '';
  const dry = await runProductPointsAiJob(fakeDb, { apply: false, now: NOW });
  assert.match(selectedReviewCols, /\bcriteria_version\b/);
  assert.equal(dry.dueMasters, 1);

  const fakeAi: ReviewAiClient = {
    async createBatch(reqs) {
      capturedPrompt = reqs[0]!.body.messages[1]!.content;
      return { id: 'b-mon' };
    },
    async batchStatus() {
      return 'ended';
    },
    async *results() {
      const parsed = JSON.parse(capturedPrompt) as { clusters: Array<{ key: string }> };
      yield {
        custom_id: M_MON,
        result: {
          type: 'succeeded',
          message: {
            stop_reason: 'end_turn',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  groups: [
                    {
                      cluster_keys: [parsed.clusters[0]!.key],
                      sentence: 'Tấm nền hiển thị sắc nét',
                    },
                  ],
                  verdict: 'Tấm nền hiển thị sắc nét.',
                }),
              },
            ],
            usage: {},
          },
        },
      };
    },
    async cancelBatch() {},
  };
  await runProductPointsAiJob(fakeDb, {
    apply: false,
    now: NOW,
    aiClient: fakeAi,
    pollWait: async () => undefined,
  });
  const payload = JSON.parse(capturedPrompt) as {
    clusters: Array<{ criterion: string }>;
  };
  assert.equal(payload.clusters[0]?.criterion, 'display');
});

test('parseProductPointsAiResponse ignores inherited prototype keys and non-record group entries', () => {
  const valid = parseProductPointsAiResponse(
    JSON.stringify({
      groups: [
        { cluster_keys: ['k1', 42, 'k2'], sentence: 'Pin ben ca ngay' },
        ['nested-array-entry'],
        null,
        'scalar-entry',
        { cluster_keys: 'not-an-array', sentence: 123 },
      ],
      verdict: 'Pin dung on dinh.',
    })
  );
  assert.deepEqual(valid, {
    rewrites: [
      { clusterKeys: ['k1', 'k2'], sentence: 'Pin ben ca ngay' },
      { clusterKeys: [], sentence: null },
    ],
    verdict: 'Pin dung on dinh.',
  });

  const protoGroups = withPrototypeKey(
    'groups',
    [{ cluster_keys: ['spoofed'], sentence: 'Spoofed group' }],
    () => parseProductPointsAiResponse(JSON.stringify({ verdict: 'Own verdict' }))
  );
  assert.deepEqual(protoGroups, { rewrites: [], verdict: 'Own verdict' });

  const protoVerdict = withPrototypeKey('verdict', 'Spoofed verdict', () =>
    parseProductPointsAiResponse(JSON.stringify({ groups: [] }))
  );
  assert.deepEqual(protoVerdict, { rewrites: [], verdict: null });

  const protoGroupFields = withPrototypeKey('cluster_keys', ['spoofed_key'], () =>
    withPrototypeKey('sentence', 'Spoofed sentence', () =>
      parseProductPointsAiResponse(JSON.stringify({ groups: [{}] }))
    )
  );
  assert.deepEqual(protoGroupFields, {
    rewrites: [{ clusterKeys: [], sentence: null }],
    verdict: null,
  });

  assert.throws(
    () => parseProductPointsAiResponse(JSON.stringify(['array-root'])),
    /expected a JSON object/
  );
});
